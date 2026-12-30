"""Deterministic, resumable LinkedIn collection before the assistant's public search.

Completeness means the declared, visible search lanes were exhausted. LinkedIn's
index, ranking, delayed postings and result cap prevent a global completeness
claim. Full evidence is read only for IDs the app says need it.

One run is one sitting: a small, paced read of one person's own account (see
``linkedin_pace``). While the first pass is unfinished it takes an early look
for new roles, in at most half its time, then opens one result page of the
first pass, then reads what earlier sittings left over, newest first, and then
goes on with the first pass. When the time left could not hold both for
certain, the first pass's page is opened before the early look. It stops at
once when LinkedIn asks for a check, signs the account out, refuses a page or
answers slowly, and it never tries another way to the same page. The app is
told about such trouble the moment it is seen. The worst trouble a reading
meets is how it ended: a check that follows a refusal is told to the app as
well, at once, and nothing else that goes wrong afterwards replaces it. Before
the browser closes, the reader is asked once more whether it saw any such
trouble after its last answer, and its answer to closing its tab says what it
saw up to then. The sitting's time is a deadline, counted from when the worker
received the task and never later than the moment the app named: no browser
command is waited for past it. Every record says whether a browser was started
and whether its stop was confirmed.
"""
from __future__ import annotations

from datetime import datetime, timezone
from contextlib import contextmanager
import dataclasses
import hashlib
import json
import logging
import math
import os
import sys
import time
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from .browser import BrowserDeadline, BrowserError, CloudLifecycleUncertain, ConnectionRefused, configured_browser
from .client import ApiError, linkedin_stage_finished, without_reading_record
from .mcp import TaskMcp
from .linkedin_pace import (
    MAX_GAP_SECONDS, SIGN_IN_TROUBLES, Pacer, ResponseGuard, SittingAllowance, SourceBackoff, fitting_trouble,
    run_record, trouble_from_auth, trouble_rank,
)
from .linkedin_signin import LinkedInSignin, browser_stopped
from .runner import AdapterResult

LOGGER = logging.getLogger("compass_worker")

# How far back a first pass looks is the app's to decide (14 days unless the
# installation chose another length). It sends the length with each search
# lane, and the worker assumes none.
LINKEDIN_DAILY_LOOKBACK_SECONDS = 24 * 60 * 60
LINKEDIN_PROVIDER_PAGE_SIZE = 25
LINKEDIN_PROVIDER_MAX_PAGES_PER_LANE = 40
LINKEDIN_PROVIDER_VISIBLE_RESULT_CAP = (
    LINKEDIN_PROVIDER_PAGE_SIZE * LINKEDIN_PROVIDER_MAX_PAGES_PER_LANE
)
# A result page or a job page is not started with less time than this left in
# the sitting: a page is scrolled and read at a person's pace, not cut short.
RESULT_PAGE_SECONDS = 75
JOB_PAGE_SECONDS = 45
# With less than this left, a job page is told how long it may be read for.
READ_BUDGET_BELOW_SECONDS = 200
# Every browser command ends this long before the sitting's time is up. What
# follows fits in it even when the reader has stopped answering: the last
# question to the reader (6 seconds at most), closing its tab (7) and ending
# its process (4), which is browser.ENDING_SECONDS.
CLOSING_SECONDS = 20
# A search lane with one of these stops is not read again: the gap stays.
TERMINAL_LANE_STOPS = frozenset({"source_cap", "pagination_unverified"})
# The share of a reading's remaining time its early look for new roles may use.
EARLY_LOOK_TIME_SHARE = 0.5
# The early look comes before the first pass's result page only when that page
# still fits after it. What the page needs (the time to start one and the wait
# before it) is held back from the look, and so is time for the worker's own
# calls to the app in between. Recording the look's last page takes up to six
# of them (which roles are known, the roles, the page, a search that reached
# the source's limit, the progress note, and the first pass's state), and each
# is waited for as long as the worker waits for the app: 30 seconds unless the
# operator set longer. When the time left cannot hold all of that and a page
# of the look, the first pass's page is opened first and the look takes half
# of what is left afterwards.
APP_CALL_SECONDS = 30
APP_CALLS_BEFORE_FIRST_PASS = 6
FIRST_PASS_HOLD_SECONDS = RESULT_PAGE_SECONDS + MAX_GAP_SECONDS + APP_CALLS_BEFORE_FIRST_PASS * APP_CALL_SECONDS


def actionable(state) -> bool:
    """Whether a reading could still do anything for this pass.

    The app says so itself. For an app that does not yet, it is worked out the
    same way: a search lane neither read to its end nor stopped for good, or a
    description still waiting.
    """
    told = state.get("actionable") if isinstance(state, dict) else None
    if isinstance(told, bool):
        return told
    lanes = state.get("lanes") if isinstance(state, dict) else None
    if any(not lane.get("exhausted") and lane.get("stop_reason") not in TERMINAL_LANE_STOPS
           for lane in lanes or [] if isinstance(lane, dict)):
        return True
    waiting = state.get("track_backlog_pending_detail_count", state.get("backlog_pending_detail_count"))
    return bool(state.get("pending_detail_count") or waiting)


SIGNED_OUT_MESSAGE = ("LinkedIn signed you out or asked for a check. Searches skip LinkedIn until you sign in again "
                      "in Settings → Search.")
OTHER_ACCOUNT_MESSAGE = "LinkedIn shows a different account from the one connected in Settings"


class AuthenticationRequired(BrowserError):
    """A sign-in stop. ``kind`` is the trouble's word when the reader named it itself."""

    def __init__(self, message, evidence, kind=None):
        super().__init__(message)
        self.evidence = evidence
        self.kind = kind if kind in SIGN_IN_TROUBLES else None


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def measured_dollars(value):
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        parsed = float(value)
    except ValueError:
        return None
    return parsed if math.isfinite(parsed) and parsed >= 0 else None


def lane_plan(policy: dict, policy_hash: str):
    if policy.get("schema") != "compass.effective-search-policy" or policy.get("schemaVersion") != 1:
        raise ValueError("Compass returned an unsupported effective search policy")
    roles = policy.get("roles", {}).get("targets") or []
    if not roles:
        raise ValueError("Set explicit target roles in Compass before starting LinkedIn searches")
    places = []
    office = policy.get("office", {})
    if office.get("workModes"):
        for location in office.get("locations", []):
            places.append((f"{location['city']}, {location['countryCode']}",
                           ",".join("1" if mode == "onsite" else "3" for mode in office["workModes"]),
                           str(round(location.get("radiusKm", 0) / 1.609344))))
    remote = policy.get("remote", {})
    if remote.get("enabled"):
        # LinkedIn includes region-targeted remote vacancies in a matching city
        # search. Apply that configured geography
        # before description reads; worldwide eligibility is not a request to
        # search every country's remote vacancies.
        search_locations = remote.get("searchLocations", office.get("locations", []))
        if not search_locations:
            raise ValueError("Set a remote search location in Compass before starting LinkedIn searches")
        for location in search_locations:
            place = (f"{location['city']}, {location['countryCode']}", "2", None)
            if place not in places:
                places.append(place)
    if not places:
        raise ValueError("The search policy contains no enabled office or remote scope")
    lanes = []
    for role in roles:
        for place, mode, distance in places:
            query = role.strip()
            parameters = {"keywords": query, "location": place, "sortBy": "DD", "f_WT": mode}
            if distance:
                parameters["distance"] = distance
            url = "https://www.linkedin.com/jobs/search/?" + urlencode(parameters)
            key = "lane-" + hashlib.sha256(url.encode()).hexdigest()[:20]
            lanes.append({"lane_key": key, "query": query, "search_url": url})
    if len(lanes) > 64:
        raise ValueError("Search policy creates more than 64 lanes; narrow the explicit search scope")
    return {"schema_version": 2, "collector_revision": 2,
            "policy_hash": policy_hash, "lanes": lanes}


def page_url(lane, state):
    parsed = urlsplit(lane["search_url"])
    parameters = dict(parse_qsl(parsed.query))
    parameters["start"] = str((lane["next_page"] - 1) * LINKEDIN_PROVIDER_PAGE_SIZE)
    lookback = lane.get("lookback_seconds_at_start", state.get("lookback_seconds_at_start", state.get("lookback_seconds")))
    if lookback:
        started = datetime.fromisoformat(state["scan_started_at"].replace("Z", "+00:00"))
        elapsed = max(0, math.ceil((datetime.now(timezone.utc) - started).total_seconds()))
        parameters["f_TPR"] = "r" + str(lookback + elapsed)
    return urlunsplit(parsed._replace(query=urlencode(parameters)))


def sanitized_auth_evidence(auth, expected, *, operation=None, track=None,
                            lane_key=None, job_id=None):
    identities = {
        " ".join(value.casefold().split())
        for value in auth.get("identities", [])
        if isinstance(value, str) and value.strip()
    }
    normalized_expected = " ".join(expected.casefold().split())
    evidence = {
        "schemaVersion": 1,
        "authenticated": bool(auth.get("authenticated")),
        "challenge": bool(auth.get("challenge")),
        "identityCount": len(identities),
        "identityMatched": identities == {normalized_expected},
    }
    if operation in {"search", "detail"}:
        evidence["operation"] = operation
    if track in {"fresh", "backfill"}:
        evidence["track"] = track
    return evidence


def expected_account_name(task) -> str:
    """The account a search must see: the operator override, else the name saved at sign-in."""
    override = os.environ.get("COMPASS_LINKEDIN_EXPECTED_NAME", "").strip()
    if override:
        return override
    payload = task.get("payload") if isinstance(task, dict) else None
    account = payload.get("linkedinAccount") if isinstance(payload, dict) else None
    name = account.get("expectedName") if isinstance(account, dict) else None
    return " ".join(name.split()) if isinstance(name, str) else ""


def assert_account(auth, expected, **context):
    evidence = sanitized_auth_evidence(auth, expected, **context)
    if not auth.get("authenticated") or auth.get("challenge"):
        raise AuthenticationRequired(SIGNED_OUT_MESSAGE, evidence, trouble_from_auth({**auth, **evidence}))
    identities = {
        " ".join(value.casefold().split())
        for value in auth.get("identities", [])
        if isinstance(value, str) and value.strip()
    }
    if identities != {" ".join(expected.casefold().split())}:
        raise AuthenticationRequired(OTHER_ACCOUNT_MESSAGE, evidence)


class LinkedInCollector:
    def __init__(self, app_url: str, *, browser_factory=configured_browser, mcp_factory=TaskMcp,
                 pacer_factory=Pacer, clock=time.monotonic, wall_clock=time.time):
        self.app_url = app_url
        self.browser_factory, self.mcp_factory = browser_factory, mcp_factory
        # Tests pass a pacer that never waits and clocks they control. ``clock``
        # measures how long the reading has run; ``wall_clock`` is the time of
        # day, compared with the moment the app said the reading must end.
        self.pacer_factory, self.clock, self.wall_clock = pacer_factory, clock, wall_clock

    def run(self, claim, control):
        # The reading's time counts from when the worker received the task, not
        # from when this code starts: what the worker did in between (preparing
        # the Watchlist, say) has used part of it. A claim that carries no such
        # time, or one that is not in the past, counts from now.
        began = self.clock()
        received = getattr(claim, "received_at", None)
        started = (received if type(received) in (int, float) and math.isfinite(received) and received <= began
                   else began)
        mcp = self.mcp_factory(self.app_url, claim)
        allowance = SittingAllowance.from_task(claim.task)
        sitting = {"allowance": allowance, "pacer": None, "guard": None, "from_list": 0, "by_address": 0,
                   "stop": None, "trouble": None, "left": None,
                   # Whether this reading asked a browser to start, whether
                   # leaving it raised nothing, and the reader's answer to the
                   # last question before it closed.
                   "entered": False, "exit_clean": None, "final_check": None}
        counters = {"pages": 0, "page_receipts": 0, "observed": 0, "known": 0,
                    "details": 0, "detail_acknowledgements": 0,
                    "terminal_gap_receipts": 0, "model_calls": 0}
        track_counts = {track: {"pages": 0, "details": 0} for track in ("fresh", "backfill")}
        states, stops, browser = {}, [], None
        cleanup_confirmed = True
        # The worst trouble this sitting saw: a check, another account, a
        # sign-out, a refusal, or slow or failing answers, in that order. The
        # first one seen stands until a worse one is seen, which the app is
        # told about as well; ``earlier`` then names the milder one. Nothing
        # else that happens afterwards replaces it.
        first_trouble = {}
        # A browser that did not confirm it closed after trouble. It is
        # reported beside the trouble, never in its place.
        cleanup_error = None
        attempted_details = set()
        detail_lanes = {}
        stopped_lanes = {track: set() for track in ("fresh", "backfill")}
        page_attempts = {track: {} for track in ("fresh", "backfill")}
        active_track = None
        active_phase = None

        def first_pass_hold():
            """The time the early look leaves the first pass's result page, in seconds.

            What the page needs, and the longest the worker's calls to the app
            in between can take: each is waited for as long as this worker
            waits for the app, which the operator may have set above the
            usual 30 seconds.
            """
            waits = (getattr(mcp, "timeout", None), getattr(getattr(control, "client", None), "timeout_seconds", None))
            longest = max([APP_CALL_SECONDS, *(float(wait) for wait in waits
                                              if type(wait) in (int, float) and math.isfinite(wait))])
            return RESULT_PAGE_SECONDS + MAX_GAP_SECONDS + APP_CALLS_BEFORE_FIRST_PASS * longest

        def refresh(track):
            states[track] = mcp.call("get_linkedin_scan_state", track=track, **plan)
            return states[track]

        def record_stop(track, reason, lane_key=None, pending_detail_job_ids=None,
                        detail_job_id=None, trouble=None, **evidence):
            arguments = {"track": track, "plan_hash": states[track]["plan_hash"], "reason": reason}
            # What kind of trouble it was: always a word that fits the stop
            # (the app refuses any other pair), and none for any other stop.
            # An earlier app ignores this.
            trouble = fitting_trouble(reason, trouble)
            if trouble:
                arguments["trouble"] = trouble
            if lane_key:
                arguments["lane_key"] = lane_key
            if detail_job_id:
                arguments["detail_job_id"] = detail_job_id
            if pending_detail_job_ids:
                arguments["pending_detail_job_ids"] = pending_detail_job_ids
            states[track] = mcp.call("record_linkedin_scan_stop", **arguments)["state"]
            if reason in {"source_cap", "pagination_unverified", "detail_unavailable"}:
                counters["terminal_gap_receipts"] += 1
            # Lane, job and browser IDs belong to their own receipts. A stop
            # explains what happened without carrying arbitrary page content.
            stops.append({"track": track, "reason": reason, **evidence})

        def may_tell_the_app():
            """Whether this worker still holds the task.

            A worker that was told to stop still holds it until its lease is
            gone, and trouble it has seen is still its to report.
            """
            holds = getattr(control, "authority_valid", None)
            return holds if isinstance(holds, bool) else not control.cancelled

        def record_trouble():
            """Tells the app about the trouble for each track it has not been told for. True once it knows."""
            if not first_trouble or not states or not may_tell_the_app():
                return False
            reason, kind = first_trouble["reason"], first_trouble["kind"]
            for track in list(first_trouble["untold"]):
                evidence = first_trouble["evidence"] if track == first_trouble["track"] else {}
                try:
                    record_stop(track, reason, trouble=kind, **evidence)
                except ApiError as error:
                    if reason != "source_backoff" or error.retryable:
                        continue
                    # An app that does not know this reason yet still gets the result.
                    stops.append({"track": track, "reason": reason, "detail": kind})
                first_trouble["untold"].remove(track)
            return not first_trouble["untold"]

        def trouble_word(error):
            """The stop a trouble makes and its word, as the app takes them."""
            if isinstance(error, AuthenticationRequired):
                return "authentication_required", fitting_trouble(
                    "authentication_required", error.kind or trouble_from_auth(error.evidence))
            return "source_backoff", fitting_trouble("source_backoff", error.kind)

        def note_trouble(error, track=None):
            """Keeps the worst trouble seen and tells the app at once, before the browser is closed.

            The first trouble stands until a worse one is seen: a check after
            a refusal is told to the app as well, with another stop call, and
            becomes how the reading ended. A refusal has a rest of its own
            even after a sign-out or check. ``track`` is the one whose page
            showed it (the early look for new roles reads ``fresh`` while the
            first pass is the active track); without it, the active track. True
            when this trouble is now the reading's.
            """
            track = track or active_track
            reason, kind = trouble_word(error)
            if first_trouble and trouble_rank(kind) <= trouble_rank(first_trouble["kind"]):
                if kind == "refused" and kind not in (first_trouble["kind"], first_trouble["earlier"]):
                    first_trouble["earlier"] = kind
                    if may_tell_the_app():
                        try:
                            record_stop(track, reason, trouble=kind, detail=kind)
                        except ApiError:
                            pass  # The final record carries it too.
                return False
            if isinstance(error, AuthenticationRequired):
                evidence = {key: value for key, value in error.evidence.items() if key != "track"}
                # The track being read first, then any other this sitting has open.
                tracks = [track, *(other for other in states if other != track)]
            else:
                evidence, tracks = {"detail": kind}, [track]
            # The milder trouble it replaces stays on the record: a refusal if
            # the reading met one (it has a rest of its own), else the first.
            before = [word for word in (first_trouble.get("earlier"), first_trouble.get("kind")) if word]
            earlier = "refused" if "refused" in before else before[0] if before else None
            first_trouble.clear()
            first_trouble.update(reason=reason, kind=kind, message=str(error), evidence=evidence,
                                 track=track, untold=tracks, earlier=earlier)
            sitting["stop"], sitting["trouble"] = reason, kind
            record_trouble()
            return True

        def browser_opened():
            """Whether this reading started a browser: a hosted one was asked for, or the local reader was started."""
            if browser is None or not sitting["entered"]:
                return False
            told = getattr(browser, "opened", None)
            # A browser that keeps no such note was asked to start: assume it did.
            return told if isinstance(told, bool) else True

        def browser_closed():
            """Whether the browser this reading started is confirmed gone. True when it started none."""
            if not browser_opened():
                return True
            told = getattr(browser, "closed", None)
            if isinstance(told, bool):
                return told
            # A browser that keeps no such note: gone if leaving it raised nothing.
            return sitting["exit_clean"] is not False and browser_stopped(browser)

        def record_failure(reason, evidence=None):
            if first_trouble:
                # The app was told why the sitting stopped when the trouble was
                # seen. No other reason is put in its place; only a track that
                # could not be told then is told now.
                return record_trouble()
            if not states or control.cancelled:
                return False
            recorded = True
            for track in states:
                try:
                    active_evidence = {
                        key: value for key, value in (evidence or {}).items()
                        if key != "track"
                    } if track == active_track else {}
                    record_stop(track, reason, **active_evidence)
                except ApiError:
                    recorded = False
            return recorded

        def result_data(**extra):
            usage = browser.usage if browser else {}
            browser_cost = measured_dollars(usage.get("browserCost")) if isinstance(usage, dict) else None
            network_cost = measured_dollars(usage.get("proxyCost")) if isinstance(usage, dict) else None
            measured_values = [value for value in (browser_cost, network_cost) if value is not None]
            measured_cost = sum(measured_values) if measured_values else None
            return {"collection": counters, "tracks": track_counts, "stops": stops,
                    "active_phase": active_phase, "browser_usage": usage,
                    "browser_cost": {"browser_usd": browser_cost,
                                     "network_usd": network_cost,
                                     "measured_total_usd": measured_cost,
                                     "network_mb": usage.get("proxyUsedMb") if isinstance(usage, dict) else None},
                    "provider_limits": {"page_size": LINKEDIN_PROVIDER_PAGE_SIZE,
                                        "max_pages_per_lane": LINKEDIN_PROVIDER_MAX_PAGES_PER_LANE,
                                        "visible_result_cap_per_lane": LINKEDIN_PROVIDER_VISIBLE_RESULT_CAP},
                    # What this sitting did, in numbers only. The app keeps it
                    # and decides from it when LinkedIn may be read again.
                    "pace": run_record(
                        allowance=sitting["allowance"], counters=counters,
                        jobs_from_list=sitting["from_list"], jobs_by_address=sitting["by_address"],
                        seconds=self.clock() - started, pacer=sitting["pacer"], guard=sitting["guard"],
                        # Trouble, once seen, is why the sitting stopped,
                        # whatever ended the run afterwards.
                        browser=browser, stop_reason=first_trouble.get("reason") or sitting["stop"] or "finished",
                        trouble=first_trouble.get("kind") or sitting["trouble"], left=sitting["left"],
                        browser_opened=browser_opened(), browser_closed=browser_closed(),
                        final_check=sitting["final_check"], earlier_trouble=first_trouble.get("earlier")),
                    **extra}

        def cleanup_note():
            """What to say about a browser that did not confirm it closed after trouble."""
            if cleanup_error is None:
                return ""
            return str(cleanup_error) if isinstance(cleanup_error, BrowserError) else "The LinkedIn browser did not confirm it closed."

        def unconfirmed_stop():
            """The provider's browser to look at, when it did not confirm the stop after trouble."""
            if not isinstance(cleanup_error, CloudLifecycleUncertain):
                return {}, []
            return ({"browser_id": cleanup_error.browser_id},
                    [{"reason": "cloud_lifecycle_uncertain"}])

        def after_trouble(error=None):
            """The result of a sitting that ended on trouble, whatever went wrong after it.

            The trouble stays the reason: a browser that did not confirm it
            closed, a lost lease or an app that could not be reached is added
            to the message and to the cleanup fields, and nothing is retried.
            """
            recorded = record_trouble()
            browser_id, uncertain_stops = unconfirmed_stop()
            failure_result = result_data(gap_recorded=recorded, resume_required=False, provider_blocked=True,
                                         block_reason=first_trouble["reason"], **browser_id)
            later = str(error) if error is not None and str(error) != first_trouble["message"] else ""
            summary = " ".join(part for part in (first_trouble["message"], cleanup_note(), later) if part)
            waits = first_trouble["reason"] == "authentication_required" or bool(uncertain_stops)
            return AdapterResult(status="waiting_for_user" if waits else "failed", summary=summary,
                                 cleanup_confirmed=cleanup_confirmed,
                                 checkpoint=failure_checkpoint(failure_result, uncertain_stops), result=failure_result)

        def failure_checkpoint(failure_result, extra_stops=()):
            return {
                "linkedin_collection": {
                    "attempt": claim.task["attemptCount"], "collected": False,
                    "activePhase": active_phase,
                    "counters": counters, "tracks": track_counts,
                    "stops": [*stops, *extra_stops],
                },
                # The failure endpoint persists checkpoints rather than task
                # results. Retain the same measured receipt shape that the
                # mixed-source router uses so LinkedIn-only failures remain
                # fully accounted without modifying retry budgets here.
                "linkedin_collection_result": failure_result,
            }

        try:
            expected = expected_account_name(claim.task)
            if not expected:
                sitting["stop"] = "configuration_required"
                return AdapterResult(status="waiting_for_user", summary="Connect LinkedIn in Settings → Search before searches read it", cleanup_confirmed=True,
                                     result=result_data(gap_recorded=False))
            context = mcp.call("get_task_context")
            plan = lane_plan(context["effectivePolicy"], context["policyHash"])
            # Every policy begins with one first pass (the app sets how far
            # back it looks: 14 days unless the installation chose another
            # length). A task that starts with an unfinished first pass stays
            # in that phase even if it finishes during this attempt. Only a
            # following task is a daily read. A first pass takes several
            # sittings, so once it has started, each sitting first takes an
            # early look for new roles.
            #
            # A first pass is over when it is settled, and also when nothing a
            # reading could do is left of it: a lane whose paging could not be
            # verified, or a description that could not be read, is a gap that
            # stays on the first pass's record. It must not hold up new roles
            # for good, so from then on every reading is a daily read.
            refresh("backfill")
            first_pass_settled = states["backfill"].get("settled") is True
            daily = first_pass_settled or not actionable(states["backfill"])
            if daily:
                try:
                    refresh("fresh")
                except ApiError as error:
                    if error.retryable or first_pass_settled:
                        raise
                    # An app that still wants the first pass settled first:
                    # this reading stays with it.
                    states.pop("fresh", None)
                    daily = False
            if daily:
                active_track, active_phase = "fresh", "daily_1d"
            else:
                active_track, active_phase = "backfill", "bootstrap_30d"
            first_pass_started = active_track == "backfill" and any(
                lane.get("next_page", 1) > 1 or lane.get("exhausted") or lane.get("stop_reason")
                for lane in states["backfill"].get("lanes") or [])
            budgets = claim.task.get("payload", {}).get("budgets", {})
            # The task's own budgets, never above this sitting's allowance.
            max_pages, max_details, max_seconds = allowance.limit(budgets)
            sitting["allowance"] = SittingAllowance(
                result_pages=max_pages, job_pages=max_details, seconds=max_seconds,
                long_pauses=allowance.long_pauses, long_pause_seconds=allowance.long_pause_seconds)
            out_of_time = False
            pages_opened = 0
            # While the early look for new roles runs: the moment its share of
            # the reading's time ends, on the reading's own clock. The look's
            # commands and waits are bounded by it, so it cannot use the time
            # the first pass's result page needs.
            look_until = None
            # How the early look ended, when it ended on its own share.
            look = {"out_of_time": False}

            def reading_left():
                """Until the reading's deadline.

                Its allowance, counted from when the worker received the task,
                and the moment the app said it must have ended: whichever
                comes first.
                """
                left = max_seconds - (self.clock() - started)
                if allowance.deadline_at is not None:
                    left = min(left, allowance.deadline_at - self.wall_clock())
                return left

            def seconds_left():
                """Time for the work in hand: the reading's, or the early look's share of it."""
                left = reading_left()
                return left if look_until is None else min(left, look_until - self.clock())

            def active(reserve=15):
                if control.cancelled:
                    raise BrowserError("Compass lease lost")
                return seconds_left() > reserve

            def room(reserve):
                """Whether a page that needs this long may still be started.

                The wait before the page counts too. During the early look the
                question is asked of the look's share; running out of that
                ends the look, not the reading.
                """
                nonlocal out_of_time
                needed = reserve + (MAX_GAP_SECONDS if pages_opened else 0)
                if active(needed):
                    return True
                if look_until is None or reading_left() <= needed:
                    out_of_time = True
                else:
                    look["out_of_time"] = True
                return False

            def open_page(op, **arguments):
                """One page of the sitting, after the wait a person leaves before the next page."""
                nonlocal pages_opened
                if pages_opened:
                    sitting["pacer"].between_pages(control, seconds_left())
                pages_opened += 1
                spare = seconds_left()
                if op == "details" and spare < READ_BUDGET_BELOW_SECONDS:
                    arguments["readBudgetMs"] = int(max(3.2, spare - JOB_PAGE_SECONDS) * 1000)
                return browser.command(op, **arguments)

            def troubles_in(page, response, *, ending=False, **where):
                """Every trouble one answer of the reader's names, the mildest first.

                A refusal, a page the reader could not make out, or slow or
                failing answers; and a sign-in stop. The reader's own word for
                a sign-in stop (``signInStop``) always counts, whatever else
                the answer says: a check that came with a refusal, or after
                one, is both. Otherwise the page's account is compared with
                the one expected here, as a second line behind the reader's
                own comparison. After a bare refusal the reader does nothing
                more on the page, so what it could read of the account does
                not count against it.
                """
                named = page if isinstance(page, dict) else {}
                auth = named.get("auth") if isinstance(named.get("auth"), dict) else {}
                reason = sitting["guard"].observe(response, ending=ending)
                refused = reason == "refused" or named.get("refused") is True
                backoff = named.get("backoff")
                unknown = named.get("stateUnknown") is True
                found = []
                if refused:
                    found.append(SourceBackoff("refused"))
                elif unknown:
                    # The reader could not establish what the page showed, or
                    # whose session it was, and sent it nothing more.
                    found.append(SourceBackoff("errors"))
                elif backoff in ("slow", "errors"):
                    found.append(SourceBackoff(backoff))
                elif reason:
                    found.append(SourceBackoff(reason))
                if named.get("signInStop") is True:
                    evidence = sanitized_auth_evidence({**auth, "authenticated": bool(auth.get("authenticated"))},
                                                       expected, **where)
                    kind = named.get("kind") if named.get("kind") in SIGN_IN_TROUBLES else None
                    if kind is None and not (evidence["authenticated"] and not evidence["identityMatched"]):
                        # The reader stopped for the page, not for the name on it.
                        evidence = {**evidence, "authenticated": False, "challenge": True}
                    kind = kind or trouble_from_auth({**auth, **evidence})
                    found.append(AuthenticationRequired(
                        OTHER_ACCOUNT_MESSAGE if kind == "different_account"
                        else SIGNED_OUT_MESSAGE, evidence, kind))
                elif isinstance(page, dict) and not unknown and backoff not in ("slow", "errors") and (not refused or auth.get("challenge")):
                    try:
                        assert_account(auth, expected, **where)
                    except AuthenticationRequired as error:
                        found.append(error)
                return found

            def checked(page, **where):
                """Stops the sitting on sign-in trouble, a refusal, or slow or failing answers.

                The app is told the moment the trouble is seen, while the
                browser is still open, so nothing that goes wrong while it
                closes can lose it. An answer that names two troubles (a
                refusal and a check) has both told, and the worse one ends
                the sitting.
                """
                found = troubles_in(page, getattr(browser, "last_response", None), **where)
                for trouble in found:
                    note_trouble(trouble, where.get("track"))
                if found:
                    raise max(found, key=lambda trouble: trouble_rank(trouble_word(trouble)[1]))

            def ingest(items, label):
                if not items:
                    return
                observed = utc_now()
                digest = hashlib.sha256(json.dumps({"items": items, "at": observed}, sort_keys=True).encode()).hexdigest()[:24]
                run_key = f"task:{claim.id}:{label}:{digest}"
                candidate_id = claim.task.get("payload", {}).get("candidateId")
                if not isinstance(candidate_id, str) or not candidate_id.strip():
                    raise ValueError("Task payload is missing a candidateId")
                batch_items = [{**item, "candidateId": candidate_id, "source": "linkedin",
                                "collectorRunKey": run_key, "firstObservedAt": observed} for item in items]
                return mcp.call("ingest_linkedin_batch", batch={"schemaVersion": 1, "candidateId": candidate_id,
                                "runKey": run_key, "generatedAt": observed, "items": batch_items})

            def compact(row, lane=None):
                item = {"jobId": row["jobId"], "canonicalUrl": f"https://www.linkedin.com/jobs/view/{row['jobId']}/",
                        "title": row["title"][:500], "compact": {"text": row.get("text", "")},
                        "funnelState": "discovered_compact"}
                for key, maximum in (("company", 300), ("location", 1000), ("workMode", 120)):
                    if row.get(key) and len(row[key]) <= maximum:
                        item[key] = row[key]
                if lane:
                    item["lane"] = lane
                return item

            def progress():
                if not control.report_progress(checkpoint={"linkedin_collection": {
                        "attempt": claim.task["attemptCount"], "collected": False,
                        "planHash": states[active_track]["plan_hash"], "activePhase": active_phase,
                        "counters": counters, "tracks": track_counts}},
                        message=f"LinkedIn: {counters['pages']} pages, {counters['details']} detail reads"):
                    raise BrowserError("Compass could not persist collection progress")

            def read_job(track, job_id, limit):
                """Opens one job page and stores what it says. False when it was not read.

                Every opening counts as a job page. A click on the list that
                opened the job without showing it where it could be read was
                one; opening the job's own address afterwards is another, made
                only while the sitting still has a job page and the time for it.
                """
                counters["details"] += 1
                track_counts[track]["details"] += 1
                detail = open_page("details", jobId=job_id)
                checked(detail, operation="detail", track=track,
                        lane_key=detail_lanes.get(job_id), job_id=job_id)
                if detail.get("unread"):
                    sitting["from_list"] += 1
                    if counters["details"] >= limit or not room(JOB_PAGE_SECONDS):
                        # Left unread for a later sitting.
                        return False
                    counters["details"] += 1
                    track_counts[track]["details"] += 1
                    detail = open_page("details", jobId=job_id, byAddress=True)
                    checked(detail, operation="detail", track=track,
                            lane_key=detail_lanes.get(job_id), job_id=job_id)
                    if detail.get("unread"):
                        sitting["by_address"] += 1
                        return False
                sitting["from_list" if detail.get("fromList") == "opened" else "by_address"] += 1
                actual = urlsplit(detail.get("sourceUrl", ""))
                if actual.scheme != "https" or actual.hostname not in {"linkedin.com", "www.linkedin.com"} or actual.path.rstrip("/") != f"/jobs/view/{job_id}":
                    record_stop(track, "detail_unavailable", detail_job_id=job_id,
                                detail="detail_identity_mismatch")
                    return False
                if not detail.get("title") or not detail.get("company") or not detail.get("description") or len(detail["description"]) > 100_000:
                    record_stop(track, "detail_unavailable", detail_job_id=job_id,
                                detail="detail_evidence_unavailable")
                    return False
                item = compact({**detail, "jobId": job_id})
                if "company" not in item:
                    record_stop(track, "detail_unavailable", detail_job_id=job_id,
                                detail="company_identity_unavailable")
                    return False
                item.update({"funnelState": "snapshot_ready", "snapshot": {
                    "description": detail["description"], "sourceUrl": item["canonicalUrl"],
                    "workModeText": item.get("workMode"), "closed": bool(detail.get("closed"))},
                    "titleDecision": {"decision": "defer_to_evaluator", "method": "no_title_filter"},
                    "detailDecision": {"decision": "evaluate_full_evidence", "method": "dom_capture"}})
                ingest([item], track + ":detail")
                return True

            def acknowledge(track, job_id):
                # A full snapshot committed before a crash is acknowledged
                # without another browser read. Server validation covers all
                # compatible pending rows, including older fresh attempts.
                states[track] = mcp.call("record_linkedin_scan_details", track=track,
                    plan_hash=states[track]["plan_hash"], job_ids=[job_id])["state"]
                counters["detail_acknowledgements"] += 1
                progress()

            def open_lanes(track):
                return [lane["lane_key"] for lane in states[track]["lanes"]
                        if not lane["exhausted"] and lane["lane_key"] not in stopped_lanes[track]
                        and lane.get("stop_reason") not in TERMINAL_LANE_STOPS]

            def scan_pages(track, *, page_limit, job_limit, shared):
                """Opens result pages and reads each page's unread roles from its list.

                ``shared`` splits the job pages left evenly over the searches
                still to look at, so every search gets its turn; what one does
                not use passes to the next. The first pass reads a page fully
                before the next, and opens no further page once the sitting's
                job pages are used. Its first page of a sitting is opened even
                then, so roles left over from earlier can never hold it up for
                good; that page's unread roles join the ones left over.
                """
                def opened_here():
                    # Over the whole sitting: the first pass's first page may
                    # have been opened by an earlier call.
                    return track_counts[track]["pages"]
                # The server orders fresh lanes by their last actual observation.
                # Balance attempts across lanes even when this track is resumed in
                # a later phase of the same run.
                lane_keys = [lane["lane_key"] for lane in states[track]["lanes"]]
                lane_order = {lane_key: index for index, lane_key in enumerate(lane_keys)}
                while active() and counters["pages"] < page_limit:
                    advanced = False
                    ordered_keys = sorted(
                        lane_keys,
                        key=lambda lane_key: (
                            page_attempts[track].get(lane_key, 0), lane_order[lane_key]
                        ),
                    )
                    for lane_key in ordered_keys:
                        if counters["pages"] >= page_limit or not active():
                            return
                        if not shared and opened_here() and job_limit > 0 and counters["details"] >= job_limit:
                            return
                        state = states[track]
                        lane = next(lane for lane in state["lanes"] if lane["lane_key"] == lane_key)
                        if (lane["exhausted"] or lane_key in stopped_lanes[track]
                                or lane.get("stop_reason") in TERMINAL_LANE_STOPS):
                            continue
                        if lane["next_page"] > LINKEDIN_PROVIDER_MAX_PAGES_PER_LANE:
                            record_stop(track, "source_cap", lane_key)
                            stopped_lanes[track].add(lane_key)
                            continue
                        if not room(RESULT_PAGE_SECONDS):
                            return
                        counters["pages"] += 1
                        track_counts[track]["pages"] += 1
                        page_attempts[track][lane_key] = page_attempts[track].get(lane_key, 0) + 1
                        page = open_page("search", url=page_url(lane, state))
                        checked(page, operation="search", track=track, lane_key=lane_key)
                        rows = page.get("items", [])
                        ids = [row["jobId"] for row in rows]
                        if ids and set(ids) == set(lane.get("last_page_job_ids", [])):
                            record_stop(track, "pagination_unverified", lane_key, detail="repeated_page")
                            stopped_lanes[track].add(lane_key)
                            continue
                        known = mcp.call("lookup_linkedin_jobs", job_ids=ids)["jobs"] if ids else []
                        pending = [item["jobId"] for item in known if item["shouldFetch"]]
                        for pending_job_id in pending:
                            detail_lanes.setdefault(pending_job_id, lane_key)
                        counters["known"] += sum(bool(item["known"]) for item in known)
                        counters["observed"] += len(ids)
                        ingest([compact(row, lane_key) for row in rows], track + ":page")
                        source_cap = page.get("stopReason") == "source_cap"
                        if (page.get("stopReason") and not source_cap) or not page.get("fullyLoaded"):
                            record_stop(track, "pagination_unverified", lane_key,
                                        pending_detail_job_ids=pending,
                                        detail=page["stopReason"] if page.get("stopReason") in (
                                            "result_boundary_unverified", "list_not_scrollable", "pagination_unverified"
                                        ) else "page_not_fully_loaded")
                            stopped_lanes[track].add(lane_key)
                            continue
                        arguments = {"track": track, "plan_hash": state["plan_hash"], "lane_key": lane_key,
                                     "page": lane["next_page"], "page_complete": True, "job_ids": ids,
                                     "pending_detail_job_ids": pending, "exhausted": bool(page["exhausted"])}
                        if lane.get("next_cursor"):
                            arguments["source_cursor"] = lane["next_cursor"]
                        if not page["exhausted"]:
                            arguments["next_cursor"] = str(lane["next_page"] * LINKEDIN_PROVIDER_PAGE_SIZE)
                        states[track] = mcp.call("record_linkedin_scan_page", **arguments)["state"]
                        counters["page_receipts"] += 1
                        advanced = True
                        if source_cap:
                            record_stop(track, "source_cap", lane_key)
                            stopped_lanes[track].add(lane_key)
                        progress()
                        # This page's unread roles, top down, while the list is on screen.
                        share = max(0, job_limit - counters["details"])
                        if shared:
                            others = [key for key in open_lanes(track) if key != lane_key]
                            turns = 1 + min(len(others), max(0, page_limit - counters["pages"]))
                            share = math.ceil(share / turns)
                        for job_id in pending[:share]:
                            if counters["details"] >= job_limit or not room(JOB_PAGE_SECONDS):
                                break
                            attempted_details.add(job_id)
                            if read_job(track, job_id, job_limit):
                                acknowledge(track, job_id)
                    if not advanced:
                        break

            def drain_details(track, *, limit, include_backlog=False):
                """Reads what earlier pages left unread, newest first."""
                while counters["details"] < limit and active():
                    state = states[track]
                    ids = list(state.get("pending_detail_job_ids", []))
                    if include_backlog:
                        ids.extend(state.get("backlog_pending_detail_job_ids", []))
                    # LinkedIn's job numbers grow over time: the highest is the newest posting.
                    remaining = sorted((job_id for job_id in dict.fromkeys(ids) if job_id not in attempted_details),
                                       key=lambda job_id: (len(job_id), job_id), reverse=True)
                    if not remaining:
                        break
                    job_id = remaining[0]
                    known = mcp.call("lookup_linkedin_jobs", job_ids=[job_id])["jobs"][0]
                    if known["shouldFetch"] and not room(JOB_PAGE_SECONDS):
                        break
                    attempted_details.add(job_id)
                    if known["shouldFetch"] and not read_job(track, job_id, limit):
                        continue
                    acknowledge(track, job_id)

            backoff = None
            early_pages, early_jobs = max_pages // 2, max_details // 2

            def heard(page, response):
                """What an answer of the reader's at the end of the session adds.

                Its answer to the last question, and its answer to closing its
                tab. Trouble in it is treated exactly as trouble seen while
                reading: told to the app at once when it is the reading's
                first or worse than what the reading had, and counted. Server
                errors that arrived since the answer before count too.
                Returns the trouble the reading now ends on when that changed,
                else None.
                """
                found = troubles_in(page, response, ending=True)
                if not found and isinstance(page, dict):
                    # The reader reported trouble that names neither a refusal
                    # nor an account problem. It is taken for a check, which
                    # needs the owner.
                    found = [AuthenticationRequired(
                        SIGNED_OUT_MESSAGE,
                        sanitized_auth_evidence({"authenticated": False, "challenge": True}, expected))]
                if found and sitting["final_check"] == "clear":
                    # Trouble that only the counting shows (a second server
                    # error that arrived at the very end) is trouble seen at
                    # the end like any other.
                    sitting["final_check"] = "trouble"
                changed = [trouble for trouble in found if note_trouble(trouble)]
                return changed[-1] if changed else None

            def last_look():
                """Asks the reader, before the browser closes, what it saw after its last answer.

                A refusal, or a page that turned into a sign-in page or a
                check, can arrive after the last page was read. A reader that
                was gone or did not answer has nothing to add, and the record
                says so. Returns what ``heard`` makes of the answer.
                """
                ask = getattr(browser, "acknowledge", None)
                if not callable(ask):
                    return None
                try:
                    page = ask()
                except Exception:
                    sitting["final_check"] = "unanswered"
                    return None
                sitting["final_check"] = getattr(browser, "final_check", None)
                return heard(page, getattr(browser, "last_response", None))

            def closing_look():
                """What the reader saw up to the moment its tab closed, from its answer to closing.

                The reader goes on noticing trouble after the last question,
                and its answer to closing carries it: the app is told, and the
                record says how the last question stands after it.
                """
                told = getattr(browser, "final_check", None)
                if isinstance(told, str) and sitting["final_check"] is not None:
                    sitting["final_check"] = told
                return heard(getattr(browser, "closing_report", None), getattr(browser, "closing_response", None))

            # No browser is opened without the time to read at least one page.
            if (max_pages > 0 or max_details > 0) and room(JOB_PAGE_SECONDS):
                sitting["pacer"] = self.pacer_factory(sitting["allowance"])
                sitting["guard"] = ResponseGuard()
                # Before any browser exists, so the wait costs nothing and holds no session open.
                sitting["pacer"].before_first_page(control, seconds_left())
                cleanup_confirmed = False
                # Whole pages, as a person's browser loads them: media is never blocked.
                browser = self.browser_factory(control=control, minutes=min(60, math.ceil(max(1, seconds_left()) / 60) + 4),
                                               block_media=False)
                # The sitting's time is a deadline. Every command is told how
                # long is left and is never waited for longer, and the last one
                # ends early enough to close the browser by then. During the
                # early look the look's own share is the limit as well.
                browser.time_left = lambda: min(reading_left() - CLOSING_SECONDS, seconds_left())
                # The reader is told whose account to expect before it reads
                # anything, and compares the name on the page with it itself.
                browser.expected_account = expected

                @contextmanager
                def owned_browser():
                    nonlocal cleanup_confirmed, cleanup_error
                    sitting["entered"] = True
                    browser.__enter__()
                    try:
                        yield browser
                    finally:
                        failure = sys.exc_info()[1]
                        # In every ending, before the browser closes.
                        late = last_look()
                        left_open = None
                        try:
                            browser.__exit__(*sys.exc_info())
                        except Exception as error:
                            left_open = error
                        # The reader went on noticing trouble until its tab
                        # closed: what its answer to closing says is taken
                        # before anything else is decided.
                        late = closing_look() or late
                        if left_open is None:
                            sitting["exit_clean"] = True
                            cleanup_confirmed = browser_closed()
                        else:
                            sitting["exit_clean"] = False
                            if not first_trouble:
                                raise left_open
                            # The sitting ended on trouble, and that stays
                            # its result. The browser that did not confirm it
                            # closed is reported beside it.
                            cleanup_error = left_open
                        if late is not None and (failure is None or isinstance(failure, Exception)):
                            # Trouble is why the reading ended, whatever else
                            # ended it; a worse one replaces a milder one.
                            raise late

                def first_pass_page():
                    """The first pass's one result page of this sitting, before anything left over is read.

                    Its unread roles join the ones left over and are read
                    newest first with them. Opened once a sitting.
                    """
                    if track_counts["backfill"]["pages"] == 0:
                        scan_pages("backfill", page_limit=min(max_pages, counters["pages"] + 1),
                                   job_limit=counters["details"], shared=False)

                try:
                    with owned_browser():
                        # New roles come first, but never at the first pass's
                        # cost. While the first pass is unfinished and this
                        # sitting may open job pages, an early look takes at
                        # most half the result pages, half the job pages
                        # (rounded down: a sitting of one result page has no
                        # early look) and half the time the reading has left.
                        # Then the first pass opens one result page, so every
                        # sitting with the time for one moves it on. Then the
                        # roles earlier sittings and that page left unread,
                        # newest first, and then the rest of the first pass.
                        if first_pass_started and early_pages > 0 and max_details > 0:
                            try:
                                refresh("fresh")
                            except ApiError as error:
                                if error.retryable:
                                    raise
                                # An app that still wants the first pass finished first.
                                states.pop("fresh", None)
                            else:
                                # The look's share also leaves what the first
                                # pass's page needs and the time the worker's
                                # own app calls in between can take. When that
                                # leaves the look no room for a page of its
                                # own, both may not fit: the first pass's page
                                # is opened first, and the look takes half of
                                # what is left after it.
                                left = max(0.0, reading_left())
                                share = min(left * EARLY_LOOK_TIME_SHARE, left - first_pass_hold())
                                if share <= RESULT_PAGE_SECONDS:
                                    first_pass_page()
                                    share = max(0.0, reading_left()) * EARLY_LOOK_TIME_SHARE
                                look_until = self.clock() + max(0.0, share)
                                try:
                                    scan_pages("fresh", page_limit=counters["pages"] + early_pages,
                                               job_limit=counters["details"] + early_jobs, shared=True)
                                except BrowserDeadline:
                                    if getattr(browser, "unanswered", False):
                                        # The reader did not answer by the end
                                        # of the look's share, and may still be
                                        # busy: nothing more can be asked of it.
                                        if reading_left() - CLOSING_SECONDS > RESULT_PAGE_SECONDS:
                                            raise BrowserError("LinkedIn browser operation timed out") from None
                                        raise
                                    # The look's share ran out while a page was
                                    # being opened or read. The reader stopped
                                    # there; the reading goes on.
                                    look["out_of_time"] = True
                                finally:
                                    look_until = None
                                # What the early look left unread now belongs to the queue.
                                refresh("backfill")
                        if active_track == "fresh":
                            scan_pages("fresh", page_limit=max_pages, job_limit=max_details, shared=True)
                            drain_details("fresh", limit=max_details, include_backlog=True)
                        else:
                            queue = states["backfill"]
                            if queue.get("pending_detail_job_ids") or queue.get("backlog_pending_detail_job_ids"):
                                # Roles are left over. The first pass's one
                                # result page comes before them, so they can
                                # never use up the reading and hold it up; that
                                # page's own unread roles join them and are
                                # read newest first with the rest.
                                first_pass_page()
                                drain_details("backfill", limit=max_details, include_backlog=True)
                            # The first pass, page by page, each read before the next.
                            scan_pages("backfill", page_limit=max_pages, job_limit=max_details, shared=False)
                            drain_details("backfill", limit=max_details, include_backlog=True)
                except SourceBackoff as error:
                    backoff = error
                except BrowserDeadline:
                    # Time ran out before or while a page was opened or read.
                    # Nothing failed: the sitting keeps what it read.
                    out_of_time = True
                    cleanup_confirmed = cleanup_confirmed or browser_closed()

            # Every track this reading read from: the one it is in, and the
            # early look's when it opened anything there. What is left, and
            # whether the reading is complete, is said of all of them.
            read_tracks = [track for track in ("backfill", "fresh") if track in states and (
                track == active_track or track_counts[track]["pages"] or track_counts[track]["details"])]
            for track in read_tracks:
                refresh(track)
            # The app was told when the trouble was seen. It is told again only
            # if that did not get through.
            told = record_trouble() if backoff else True
            if counters["pages"] >= max_pages and not states[active_track]["collection_complete"]:
                record_stop(active_track, "page_budget")
            if out_of_time or not active():
                record_stop(active_track, "time_budget")
            if counters["details"] >= max_details and (states[active_track].get("pending_detail_count") or states[active_track].get("backlog_pending_detail_count")):
                record_stop(active_track, "detail_budget")
            state = states[active_track]
            read_states = [states[track] for track in read_tracks]
            # The phase keeps its own name and its own completeness. Whether
            # the reading as a whole is complete takes every track it read.
            phase_complete = state["complete"]
            complete = all(item["complete"] for item in read_states)
            unfinished_lanes = [lane for item in read_states for lane in item["lanes"] if not lane["exhausted"]]

            def waiting(item):
                # This track's unread descriptions and every other compatible one's.
                return int(item.get("pending_detail_count") or 0) + int(item.get("backlog_pending_detail_count") or 0)

            pending_work = any(waiting(item) for item in read_states)
            lanes_blocked = bool(unfinished_lanes) and all(
                lane.get("stop_reason") in TERMINAL_LANE_STOPS for lane in unfinished_lanes
            )
            resumable_lanes = any(
                lane.get("stop_reason") not in TERMINAL_LANE_STOPS for lane in unfinished_lanes
            )
            actual_progress = bool(counters["page_receipts"] or counters["detail_acknowledgements"]
                                   or counters["terminal_gap_receipts"])
            # After a refusal or slow answers nothing is resumed by this task: the app decides when.
            resume_required = not backoff and not complete and actual_progress and (pending_work or resumable_lanes)
            provider_blocked = bool(backoff) or (not complete and lanes_blocked and not pending_work)
            sitting["left"] = {
                # Each track counts every compatible description still waiting, its own and the others'.
                "jobPages": max((waiting(item) for item in read_states), default=0),
                # The same search in the early look and in the first pass is one search.
                "searches": len({lane["lane_key"] for lane in unfinished_lanes
                                 if lane.get("stop_reason") not in TERMINAL_LANE_STOPS}),
            }
            if not sitting["stop"]:
                reasons = {stop["reason"] for stop in stops}
                unread = pending_work or resumable_lanes
                look_state = states.get("fresh") if active_track == "backfill" and "fresh" in read_tracks else None
                look_unread = bool(look_state) and bool(waiting(look_state) or any(
                    not lane["exhausted"] and lane.get("stop_reason") not in TERMINAL_LANE_STOPS
                    for lane in look_state["lanes"]))
                if "time_budget" in reasons:
                    sitting["stop"] = "time_allowance"
                elif "page_budget" in reasons:
                    sitting["stop"] = "page_allowance"
                elif "detail_budget" in reasons or (unread and counters["details"] >= max_details):
                    sitting["stop"] = "job_allowance"
                # Only the early look has work left, and it ended on its own
                # share of the reading: its time, its result pages or its job pages.
                elif look_unread and look["out_of_time"]:
                    sitting["stop"] = "time_allowance"
                elif look_unread and track_counts["fresh"]["pages"] >= early_pages:
                    sitting["stop"] = "page_allowance"
                elif look_unread and track_counts["fresh"]["details"] >= early_jobs:
                    sitting["stop"] = "job_allowance"
                else:
                    sitting["stop"] = "finished"
            summary = (f"LinkedIn {active_phase} {'UI-reported lane traversal finished' if complete else 'scan incomplete; durable gaps retained'}: "
                       f"{counters['pages']} pages, {counters['observed']} observations, {counters['details']} detail reads. "
                       "Evaluations may still be pending.")
            if backoff:
                summary = " ".join(part for part in (str(backoff), cleanup_note(), summary) if part)
            checkpoint = {"linkedin_collection": {"attempt": claim.task["attemptCount"], "collected": True,
                          "planHash": state["plan_hash"], "activePhase": active_phase,
                          "phaseComplete": phase_complete, "phaseSettled": state.get("settled") is True,
                          "resumeRequired": resume_required,
                          "counters": counters, "tracks": track_counts, "stops": stops}}
            if not control.report_progress(checkpoint=checkpoint, message=summary):
                raise BrowserError("Compass could not persist collection progress")
            browser_id, uncertain_stops = unconfirmed_stop()
            result = result_data(status="succeeded" if complete else "partial", gap_recorded=told,
                    phase_complete=phase_complete, resume_required=resume_required,
                    phase_settled=state.get("settled") is True,
                    provider_blocked=provider_blocked, gaps=state.get("gaps", []),
                    **({"block_reason": "source_backoff"} if backoff else {}), **browser_id,
                    coverage_claim="IDs observed on fetched LinkedIn pages; live offset changes and source caps prevent exhaustive coverage guarantees")
            if uncertain_stops:
                # The provider did not confirm the browser stopped after the
                # back-off. Someone has to look at it, as without trouble, and
                # the back-off stays the reason the sitting ended.
                return AdapterResult(status="waiting_for_user", summary=summary, cleanup_confirmed=False,
                                     checkpoint=failure_checkpoint(result, uncertain_stops), result=result)
            return AdapterResult(status="succeeded", summary=summary, checkpoint=checkpoint, cleanup_confirmed=cleanup_confirmed,
                                 result=result)
        except AuthenticationRequired as error:
            note_trouble(error)
            return after_trouble(error)
        except ValueError as error:
            if first_trouble:
                return after_trouble(error)
            sitting["stop"] = "configuration_required"
            recorded = record_failure("configuration_required")
            failure_result = result_data(gap_recorded=recorded,
                resume_required=False, provider_blocked=True,
                block_reason="configuration_required")
            return AdapterResult(status="waiting_for_user", summary=str(error), cleanup_confirmed=cleanup_confirmed,
                                 checkpoint=failure_checkpoint(failure_result), result=failure_result)
        except CloudLifecycleUncertain as error:
            if first_trouble:
                cleanup_error = error
                return after_trouble()
            sitting["stop"] = "browser_unavailable"
            recorded = record_failure("browser_unavailable")
            failure_result = result_data(gap_recorded=recorded, browser_id=error.browser_id,
                resume_required=False, provider_blocked=True,
                block_reason="browser_unavailable")
            return AdapterResult(status="waiting_for_user", summary=str(error), cleanup_confirmed=False,
                                 checkpoint=failure_checkpoint(failure_result,
                                     [{"reason": "cloud_lifecycle_uncertain"}]),
                                 result=failure_result)
        except ConnectionRefused as error:
            # No LinkedIn page was opened, and no other connection was tried.
            # A missing setting waits for the operator. A connection the
            # provider did not give ends this sitting; the next one asks again.
            if first_trouble:
                return after_trouble(error)
            sitting["stop"] = "connection_refused"
            recorded = record_failure("configuration_required" if error.setting else "browser_unavailable")
            failure_result = result_data(gap_recorded=recorded,
                resume_required=False, provider_blocked=True,
                block_reason="connection_refused")
            return AdapterResult(status="waiting_for_user" if error.setting else "succeeded", summary=str(error),
                                 cleanup_confirmed=browser_closed(),
                                 checkpoint=failure_checkpoint(failure_result),
                                 result=failure_result if error.setting else {**failure_result, "status": "partial"})
        except BrowserError as error:
            if first_trouble:
                return after_trouble(error)
            sitting["stop"] = "cancelled" if control.cancelled else "browser_unavailable"
            recorded = record_failure("browser_unavailable")
            failure_result = result_data(gap_recorded=recorded,
                resume_required=False, provider_blocked=True,
                block_reason="browser_unavailable")
            return AdapterResult(status="failed", summary=str(error), retryable=not control.cancelled,
                                 cleanup_confirmed=cleanup_confirmed,
                                 checkpoint=failure_checkpoint(failure_result), result=failure_result)
        except ApiError as error:
            if first_trouble:
                return after_trouble(error)
            sitting["stop"] = "app_api_error"
            recorded = record_failure("browser_unavailable")
            failure_result = result_data(gap_recorded=recorded,
                resume_required=False, provider_blocked=False,
                block_reason="app_api_error")
            return AdapterResult(status="failed", summary=str(error), retryable=error.retryable,
                                 cleanup_confirmed=cleanup_confirmed,
                                 checkpoint=failure_checkpoint(failure_result), result=failure_result)
        except AssertionError:
            # A broken assumption in the code or in a test stand-in is never a
            # reading's result: it stays loud.
            raise
        except Exception as error:
            # Anything else that went wrong, in this code or in what the app
            # answered. The reading's record still reaches the app: what was
            # opened, whether a browser was started and whether it closed, and
            # trouble seen before stays the reason. Only the kind of error is
            # named, never its text.
            LOGGER.error("LinkedIn reading failed for task %s (%s)", claim.id, type(error).__name__)
            if first_trouble:
                return after_trouble()
            sitting["stop"] = "worker_error"
            recorded = record_failure("browser_unavailable")
            failure_result = result_data(gap_recorded=recorded,
                resume_required=False, provider_blocked=False,
                block_reason="worker_error")
            return AdapterResult(status="failed", summary=f"Worker adapter failed ({type(error).__name__})",
                                 retryable=not control.cancelled,
                                 cleanup_confirmed=cleanup_confirmed and browser_closed(),
                                 checkpoint=failure_checkpoint(failure_result), result=failure_result)


class SearchRoutingAdapter:
    """Fixed code reads LinkedIn and runs the owner's sign-in; the assistant does the rest.

    It wraps the Hermes or Codex adapter (``hermes`` keeps its historical name).
    A search reads LinkedIn first, then hands the remaining budget to the
    assistant for public sites, without LinkedIn in its sources or a browser.
    """
    _PUBLIC_RESERVE_RATIO = 0.20
    _MIN_PUBLIC_SECONDS = 60

    def __init__(self, app_url, hermes, *, clock=time.monotonic, signin=None):
        self.hermes = hermes
        self.collector = LinkedInCollector(app_url)
        self.signin = signin or LinkedInSignin(app_url)
        self._clock = clock

    @staticmethod
    def _budget(task, name, default):
        budgets = task.get("payload", {}).get("budgets", {})
        value = budgets.get(name, default) if isinstance(budgets, dict) else default
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            return default
        return value

    @staticmethod
    def _with_budgets(claim, budgets):
        task = dict(claim.task)
        payload = dict(task.get("payload", {}))
        payload["budgets"] = budgets
        task["payload"] = payload
        # Everything else about the claim stays, the time it was received included.
        return dataclasses.replace(claim, task=task)

    @staticmethod
    def _stopped_for_sign_in(collection, control) -> bool:
        """LinkedIn signed the owner out and the app has recorded it.

        The app marks the connection Signed out and asks the owner to sign in
        (Settings and Home), and later searches skip LinkedIn. Holding this
        search for the owner would only stop those later searches from running.
        """
        result = collection.result if isinstance(collection.result, dict) else {}
        return (collection.status == "waiting_for_user" and collection.cleanup_confirmed
                and not control.cancelled and result.get("block_reason") == "authentication_required"
                and result.get("gap_recorded") is True)

    @staticmethod
    def _used(collection, name):
        counters = collection.result.get("collection", {})
        value = counters.get(name, 0) if isinstance(counters, dict) else 0
        return (
            value
            if isinstance(value, int) and not isinstance(value, bool) and value > 0
            else 0
        )

    def run(self, claim, control):
        if claim.task.get("kind") == "linkedin_signin":
            return self.signin.run(claim, control)
        sources = claim.task.get("payload", {}).get("sources", [])
        if claim.task.get("kind") != "search" or "linkedin" not in sources:
            if (claim.task.get("kind") == "search" and claim.task.get("payload", {}).get("linkedinCompletedAttempt")
                    and linkedin_stage_finished(claim.task, claim.task["attemptCount"])):
                # The public stage still has only the budget left by the
                # completed collection, even when another worker takes over.
                shared = claim.task["checkpoint"].get("public_search_remaining_budget")
                left = shared.get("remaining") if isinstance(shared, dict) else None
                if isinstance(left, dict):
                    limits = {key: min(self._budget(claim.task, key, default),
                                       self._budget({"payload": {"budgets": left}}, key, 0))
                              for key, default in (("maxPages", 10), ("maxDetailFetches", 30), ("maxDurationSeconds", 1200))}
                    claim = self._with_budgets(claim, limits)
            return self.hermes.run(claim, control)
        # Watchlist roles and sites need the semantic stage just as public search does.
        if "public" not in sources and "watchlist" not in sources:
            collection = self.collector.run(claim, control)
            if self._stopped_for_sign_in(collection, control):
                return AdapterResult(status="succeeded", summary=collection.summary, cleanup_confirmed=True,
                                     result={**collection.result, "status": "partial"})
            return collection

        initial = {
            "maxPages": self._budget(claim.task, "maxPages", 10),
            "maxDetailFetches": self._budget(claim.task, "maxDetailFetches", 30),
            "maxDurationSeconds": self._budget(claim.task, "maxDurationSeconds", 1200),
        }
        page_reserve = min(
            initial["maxPages"],
            max(1, math.ceil(initial["maxPages"] * self._PUBLIC_RESERVE_RATIO)),
        )
        time_reserve = min(
            initial["maxDurationSeconds"],
            max(1, math.ceil(initial["maxDurationSeconds"] * self._PUBLIC_RESERVE_RATIO)),
        )
        linkedin_limit = {
            "maxPages": max(0, initial["maxPages"] - page_reserve),
            # Public discovery and LinkedIn collection count different work.
            # Do not turn the shared setting into an arbitrary 80% LinkedIn
            # description quota (historically 24 of 30).
            "maxDetailFetches": initial["maxDetailFetches"],
            "maxDurationSeconds": max(0, initial["maxDurationSeconds"] - time_reserve),
        }
        collection_claim = self._with_budgets(claim, linkedin_limit)
        started = self._clock()
        collection = self.collector.run(collection_claim, control)
        elapsed = max(0, math.ceil(self._clock() - started))
        partial = collection.status != "succeeded"
        if partial and not (collection.cleanup_confirmed and not control.cancelled and
                            collection.result.get("gap_recorded") is True):
            return collection
        if collection.status == "failed" and collection.retryable:
            return collection

        used = {
            "pages": self._used(collection, "pages"),
            "details": self._used(collection, "details"),
            "durationSeconds": elapsed,
        }
        remaining = {
            "maxPages": max(0, initial["maxPages"] - used["pages"]),
            "maxDetailFetches": max(0, initial["maxDetailFetches"] - used["details"]),
            "maxDurationSeconds": max(0, initial["maxDurationSeconds"] - elapsed),
        }
        budget_checkpoint = {
            "initial": initial,
            "linkedinLimit": linkedin_limit,
            "linkedinUsed": used,
            "remaining": remaining,
        }
        task = dict(claim.task)
        task["checkpoint"] = {
            # What the attempt before left, without its LinkedIn reading
            # record: only this attempt's own reading is reported for it.
            **without_reading_record(task.get("checkpoint")),
            **(collection.checkpoint or {}),
            # A later public-web failure is finalized through the worker's
            # failure endpoint, which persists checkpoints but not result data.
            # Retain the stopped browser receipt and collection outcome before
            # handing the remaining budget to Hermes.
            "linkedin_collection_result": collection.result,
            "public_search_remaining_budget": budget_checkpoint,
        }
        if partial:
            task["checkpoint"]["linkedin_collection"] = {
                "attempt": claim.task["attemptCount"], "collected": False,
                "stage_finished": True,
                "status": collection.status, "summary": collection.summary,
                "counters": collection.result.get("collection", {}),
                "stops": collection.result.get("stops", []),
            }
        payload = dict(task.get("payload", {}))
        payload["budgets"] = remaining
        # LinkedIn is done for this attempt. The assistant's stage gets only the
        # other sources, so it receives no LinkedIn instructions or browser.
        public_sources = [source for source in sources if source != "linkedin"]
        payload["sources"] = public_sources
        if isinstance(payload.get("execution"), dict):
            payload["execution"] = {**payload["execution"], "sources": public_sources}
        task["payload"] = payload

        if not control.report_progress(
            checkpoint=task["checkpoint"],
            message=(
                "LinkedIn collection stage finished; recorded the shared budget remaining "
                "for public-web search."
            ),
        ):
            return AdapterResult(
                status="failed",
                summary="Could not persist the shared budget before public-web search.",
                checkpoint=task["checkpoint"],
                result={"linkedin_collection": collection.result},
                retryable=not control.cancelled,
                cleanup_confirmed=collection.cleanup_confirmed,
            )

        staged_claim = dataclasses.replace(claim, task=task)
        signed_out = self._stopped_for_sign_in(collection, control)
        # Watchlist screening reads no result pages, so only time can rule it out;
        # page and detail allowances gate public discovery alone.
        if remaining["maxDurationSeconds"] < self._MIN_PUBLIC_SECONDS or (
            "watchlist" not in sources
            and (remaining["maxPages"] < 1 or remaining["maxDetailFetches"] < 1)
        ):
            skip_web_search = getattr(self.hermes, "skip_web_search", None)
            if skip_web_search is not None:
                skip_web_search(
                    staged_claim, control,
                    "time_limit" if remaining["maxDurationSeconds"] < self._MIN_PUBLIC_SECONDS
                    else "search_limit" if remaining["maxPages"] < 1 else "posting_limit",
                )
            return AdapterResult(
                # A sign-out alone is the owner's to fix in Settings; it does not hold the search.
                status="succeeded" if signed_out or not partial else collection.status,
                cleanup_confirmed=collection.cleanup_confirmed,
                summary=(
                    f"{collection.summary} Public-web search was skipped because the shared "
                    "remaining budget was insufficient."
                ),
                checkpoint=task["checkpoint"],
                result={
                    "status": "partial" if partial else "succeeded",
                    "linkedin_collection": collection.result,
                    "public_web": {
                        "status": "skipped",
                        "reason": "insufficient_remaining_budget",
                        "remaining_budget": remaining,
                    },
                },
            )

        semantic = self.hermes.run(staged_claim, control)
        public_result = dict(semantic.result)
        public_summary = semantic.summary
        semantic.cleanup_confirmed = collection.cleanup_confirmed and semantic.cleanup_confirmed
        semantic.result = {**semantic.result, "linkedin_collection": collection.result}
        if partial:
            semantic.result.update({"status": "partial", "linkedin_status": collection.status,
                                    "linkedin_summary": collection.summary})
        elif collection.result.get("status") == "partial":
            semantic.result["status"] = "partial"
        semantic.summary = f"{semantic.summary} {collection.summary}"
        semantic.checkpoint = {
            **(semantic.checkpoint or {}),
            **task["checkpoint"],
        }
        # A paused assistant (usage limit, expired sign-in) must keep its pause so
        # the worker stops taking work; only other public-stage problems become a gap.
        if (collection.status == "succeeded" and semantic.status != "succeeded"
                and semantic.cleanup_confirmed and semantic.pause_worker is None):
            public_status = "blocked" if semantic.status == "waiting_for_user" else "failed"
            return AdapterResult(
                status="succeeded",
                summary=f"{collection.summary} Public-web stage {public_status}: {public_summary}",
                checkpoint=semantic.checkpoint,
                cleanup_confirmed=True,
                result={
                    "status": "partial",
                    "linkedin_collection": collection.result,
                    "public_web": {
                        **public_result,
                        "status": public_status,
                        "summary": public_summary,
                        "retryable": semantic.retryable,
                    },
                },
            )
        return semantic
