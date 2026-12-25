"""Deterministic, resumable LinkedIn collection before the assistant's public search.

Completeness means the declared, visible search lanes were exhausted. LinkedIn's
index, ranking, delayed postings and result cap prevent a global completeness
claim. Full evidence is read only for IDs the app says need it.

One run is one sitting: a small, paced read of one person's own account (see
``linkedin_pace``). It looks for new roles first, reads what earlier sittings
left over, newest first, and only then goes on with the first pass, which gets
at least one result page in every sitting. It stops at once when LinkedIn asks
for a check, signs the account out, refuses a page or answers slowly, and it
never tries another way to the same page. The app is told about such trouble
the moment it is seen, and nothing that goes wrong afterwards replaces it. The
sitting's time is a deadline: no command is waited for past it.
"""
from __future__ import annotations

from datetime import datetime, timezone
from contextlib import contextmanager
import hashlib
import json
import math
import os
import sys
import time
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from .browser import BrowserDeadline, BrowserError, CloudLifecycleUncertain, ConnectionRefused, configured_browser
from .client import ApiError, TaskClaim
from .mcp import TaskMcp
from .linkedin_pace import (
    MAX_GAP_SECONDS, Pacer, ResponseGuard, SittingAllowance, SourceBackoff, refused_outright, run_record,
    trouble_from_auth,
)
from .linkedin_signin import LinkedInSignin, browser_stopped
from .runner import AdapterResult

LINKEDIN_BOOTSTRAP_LOOKBACK_SECONDS = 30 * 24 * 60 * 60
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
# Every browser command ends this long before the sitting's time is up, so the
# browser is normally closed by then.
CLOSING_SECONDS = 10


class AuthenticationRequired(BrowserError):
    def __init__(self, message, evidence):
        super().__init__(message)
        self.evidence = evidence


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
    pathname = auth.get("pathname")
    if isinstance(pathname, str) and pathname.startswith("/") and len(pathname) <= 500:
        evidence["pathname"] = pathname
    title = auth.get("title")
    if isinstance(title, str) and title.strip() and len(title) <= 500:
        evidence["title"] = " ".join(title.split())
    if operation in {"search", "detail"}:
        evidence["operation"] = operation
    if track in {"fresh", "backfill"}:
        evidence["track"] = track
    if isinstance(lane_key, str) and lane_key.startswith("lane-") and len(lane_key) <= 160:
        evidence["laneKey"] = lane_key
    if isinstance(job_id, str) and job_id.isdigit() and 6 <= len(job_id) <= 40:
        evidence["jobId"] = job_id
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
        raise AuthenticationRequired(
            "LinkedIn signed you out or asked for a check. Searches skip LinkedIn until you sign in again in Settings → Search.",
            evidence,
        )
    identities = {
        " ".join(value.casefold().split())
        for value in auth.get("identities", [])
        if isinstance(value, str) and value.strip()
    }
    if identities != {" ".join(expected.casefold().split())}:
        raise AuthenticationRequired(
            "LinkedIn shows a different account from the one connected in Settings",
            evidence,
        )


class LinkedInCollector:
    def __init__(self, app_url: str, *, browser_factory=configured_browser, mcp_factory=TaskMcp,
                 pacer_factory=Pacer, clock=time.monotonic):
        self.app_url = app_url
        self.browser_factory, self.mcp_factory = browser_factory, mcp_factory
        # Tests pass a pacer that never waits and a clock they control.
        self.pacer_factory, self.clock = pacer_factory, clock

    def run(self, claim, control):
        started = self.clock()
        mcp = self.mcp_factory(self.app_url, claim)
        allowance = SittingAllowance.from_task(claim.task)
        sitting = {"allowance": allowance, "pacer": None, "guard": None, "from_list": 0, "by_address": 0,
                   "stop": None, "trouble": None, "left": None}
        counters = {"pages": 0, "page_receipts": 0, "observed": 0, "known": 0,
                    "details": 0, "detail_acknowledgements": 0,
                    "terminal_gap_receipts": 0, "model_calls": 0}
        track_counts = {track: {"pages": 0, "details": 0} for track in ("fresh", "backfill")}
        states, stops, browser = {}, [], None
        cleanup_confirmed = True
        # The first trouble this sitting saw: a check, a sign-out, another
        # account, a refusal, or slow or failing answers. It is kept whatever
        # happens afterwards.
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

        def refresh(track):
            states[track] = mcp.call("get_linkedin_scan_state", track=track, **plan)
            return states[track]

        def record_stop(track, reason, lane_key=None, pending_detail_job_ids=None,
                        detail_job_id=None, trouble=None, **evidence):
            arguments = {"track": track, "plan_hash": states[track]["plan_hash"], "reason": reason}
            if trouble:
                # What kind of trouble it was. An earlier app ignores this.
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
            stops.append({"track": track, "reason": reason, **({"lane": lane_key} if lane_key else {}), **evidence})

        def record_trouble():
            """Tells the app about the trouble for each track it has not been told for. True once it knows."""
            if not first_trouble or not states or control.cancelled:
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

        def note_trouble(error):
            """Keeps the first trouble seen and tells the app at once, before the browser is closed."""
            if first_trouble:
                return
            if isinstance(error, AuthenticationRequired):
                reason, kind = "authentication_required", trouble_from_auth(error.evidence)
                evidence = {key: value for key, value in error.evidence.items() if key != "track"}
                # The track being read first, then any other this sitting has open.
                tracks = [active_track, *(track for track in states if track != active_track)]
            else:
                reason, kind = "source_backoff", error.kind
                evidence, tracks = {"detail": kind}, [active_track]
            first_trouble.update(reason=reason, kind=kind, message=str(error), evidence=evidence,
                                 track=active_track, untold=tracks)
            sitting["stop"], sitting["trouble"] = reason, kind
            record_trouble()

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
                        trouble=first_trouble.get("kind") or sitting["trouble"], left=sitting["left"]),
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
                    [{"reason": "cloud_lifecycle_uncertain", "browserId": cleanup_error.browser_id}])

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
            # Every policy begins with one complete first pass (30 days unless
            # the installation sets fewer). A task that starts with an
            # incomplete first pass stays in that phase even if it finishes
            # during this attempt. Only a following task is a daily read. A
            # first pass now takes several sittings, so once it has started,
            # each sitting first takes an early look for new roles.
            refresh("backfill")
            if states["backfill"].get("settled") is True:
                refresh("fresh")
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
            # Time kept back for the first pass's own result page until it has
            # opened one in this sitting, so the early look and the roles left
            # over cannot use the whole sitting.
            held_seconds = 0

            def seconds_left():
                """Until the sitting's deadline: its allowance, counted from when the worker began."""
                return max_seconds - (self.clock() - started)

            def active(reserve=15):
                if control.cancelled:
                    raise BrowserError("Compass lease lost")
                return seconds_left() > reserve

            def room(reserve):
                """Whether a page that needs this long may still be started.

                The wait before the page counts too, and so does the time kept
                back for the first pass.
                """
                nonlocal out_of_time
                if active(reserve + held_seconds + (MAX_GAP_SECONDS if pages_opened else 0)):
                    return True
                out_of_time = True
                return False

            def open_page(op, **arguments):
                """One page of the sitting, after the wait a person leaves before the next page."""
                nonlocal pages_opened
                if pages_opened:
                    sitting["pacer"].between_pages(control, seconds_left())
                pages_opened += 1
                spare = seconds_left() - held_seconds
                if op == "details" and spare < READ_BUDGET_BELOW_SECONDS:
                    arguments["readBudgetMs"] = int(max(3.2, spare - JOB_PAGE_SECONDS) * 1000)
                return browser.command(op, **arguments)

            def checked(page, **where):
                """Stops the sitting on sign-in trouble, a refusal, or slow or failing answers.

                The app is told the moment the trouble is seen, while the
                browser is still open, so nothing that goes wrong while it
                closes can lose it.
                """
                response = getattr(browser, "last_response", None)
                auth = page.get("auth", {})
                if refused_outright(response, auth):
                    sitting["guard"].observe(response)
                    refusal = SourceBackoff("refused")
                    note_trouble(refusal)
                    raise refusal
                try:
                    assert_account(auth, expected, **where)
                except AuthenticationRequired as error:
                    note_trouble(error)
                    raise
                reason = sitting["guard"].observe(response)
                if reason:
                    backing_off = SourceBackoff(reason)
                    note_trouble(backing_off)
                    raise backing_off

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
                                jobId=job_id, detail="detail_identity_mismatch")
                    return False
                if not detail.get("title") or not detail.get("company") or not detail.get("description") or len(detail["description"]) > 100_000:
                    record_stop(track, "detail_unavailable", detail_job_id=job_id,
                                jobId=job_id, detail="detail_evidence_unavailable")
                    return False
                item = compact({**detail, "jobId": job_id})
                if "company" not in item:
                    record_stop(track, "detail_unavailable", detail_job_id=job_id,
                                jobId=job_id, detail="company_identity_unavailable")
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
                        and lane.get("stop_reason") not in {"source_cap", "pagination_unverified"}]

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
                opened_here = 0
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
                        if not shared and opened_here and job_limit > 0 and counters["details"] >= job_limit:
                            return
                        state = states[track]
                        lane = next(lane for lane in state["lanes"] if lane["lane_key"] == lane_key)
                        if (lane["exhausted"] or lane_key in stopped_lanes[track]
                                or lane.get("stop_reason") in {"source_cap", "pagination_unverified"}):
                            continue
                        if lane["next_page"] > LINKEDIN_PROVIDER_MAX_PAGES_PER_LANE:
                            record_stop(track, "source_cap", lane_key)
                            stopped_lanes[track].add(lane_key)
                            continue
                        if not room(RESULT_PAGE_SECONDS):
                            return
                        counters["pages"] += 1
                        track_counts[track]["pages"] += 1
                        opened_here += 1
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
                                        detail=page.get("stopReason") or "page_not_fully_loaded",
                                        verification=page.get("verification"), footer=page.get("footer"))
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
                # ends early enough to close the browser by then.
                browser.time_left = lambda: seconds_left() - CLOSING_SECONDS

                @contextmanager
                def owned_browser():
                    nonlocal cleanup_confirmed, cleanup_error
                    browser.__enter__()
                    try:
                        yield browser
                    finally:
                        try:
                            browser.__exit__(*sys.exc_info())
                            cleanup_confirmed = True
                        except Exception as error:
                            if not first_trouble:
                                raise
                            # The sitting already ended on trouble, and that
                            # stays its result. The browser that did not
                            # confirm it closed is reported beside it.
                            cleanup_error = error

                try:
                    with owned_browser():
                        # New roles come first, but never at the first pass's
                        # cost. While the first pass is unfinished and this
                        # sitting may open job pages, an early look takes at
                        # most half the result pages and half the job pages,
                        # rounded down: a sitting of one result page has no
                        # early look. Then the roles earlier sittings left
                        # unread, newest first, and then the first pass, which
                        # opens at least one result page in every sitting.
                        early_pages, early_jobs = max_pages // 2, max_details // 2
                        if active_track == "backfill" and max_pages > 0:
                            held_seconds = RESULT_PAGE_SECONDS + MAX_GAP_SECONDS
                        if first_pass_started and early_pages > 0 and max_details > 0:
                            try:
                                refresh("fresh")
                            except ApiError as error:
                                if error.retryable:
                                    raise
                                # An app that still wants the first pass finished first.
                                states.pop("fresh", None)
                            else:
                                scan_pages("fresh", page_limit=early_pages, job_limit=early_jobs, shared=True)
                                # What the early look left unread now belongs to the queue.
                                refresh("backfill")
                        if active_track == "fresh":
                            scan_pages("fresh", page_limit=max_pages, job_limit=max_details, shared=True)
                        drain_details(active_track, limit=max_details, include_backlog=True)
                        if active_track == "backfill":
                            # The first pass's turn: the time kept for it is its own now.
                            held_seconds = 0
                            scan_pages("backfill", page_limit=max_pages, job_limit=max_details, shared=False)
                            drain_details("backfill", limit=max_details, include_backlog=True)
                except SourceBackoff as error:
                    backoff = error
                except BrowserDeadline:
                    # Time ran out before or while a page was opened or read.
                    # Nothing failed: the sitting keeps what it read.
                    out_of_time = True
                    cleanup_confirmed = cleanup_confirmed or browser_stopped(browser)

            refresh(active_track)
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
            complete = state["complete"]
            unfinished_lanes = [lane for lane in state["lanes"] if not lane["exhausted"]]
            pending_work = bool(state.get("pending_detail_count") or state.get("backlog_pending_detail_count"))
            terminal_lane_reasons = {"source_cap", "pagination_unverified"}
            lanes_blocked = bool(unfinished_lanes) and all(
                lane.get("stop_reason") in terminal_lane_reasons for lane in unfinished_lanes
            )
            resumable_lanes = any(
                lane.get("stop_reason") not in terminal_lane_reasons for lane in unfinished_lanes
            )
            actual_progress = bool(counters["page_receipts"] or counters["detail_acknowledgements"]
                                   or counters["terminal_gap_receipts"])
            # After a refusal or slow answers nothing is resumed by this task: the app decides when.
            resume_required = not backoff and not complete and actual_progress and (pending_work or resumable_lanes)
            provider_blocked = bool(backoff) or (not complete and lanes_blocked and not pending_work)
            sitting["left"] = {
                "jobPages": int(state.get("pending_detail_count") or 0) + int(state.get("backlog_pending_detail_count") or 0),
                "searches": sum(lane.get("stop_reason") not in terminal_lane_reasons for lane in unfinished_lanes),
            }
            if not sitting["stop"]:
                reasons = {stop["reason"] for stop in stops}
                unread = pending_work or resumable_lanes
                if "time_budget" in reasons:
                    sitting["stop"] = "time_allowance"
                elif "page_budget" in reasons:
                    sitting["stop"] = "page_allowance"
                elif "detail_budget" in reasons or (unread and counters["details"] >= max_details):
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
                          "phaseComplete": complete, "phaseSettled": state.get("settled") is True,
                          "resumeRequired": resume_required,
                          "counters": counters, "tracks": track_counts, "stops": stops}}
            if not control.report_progress(checkpoint=checkpoint, message=summary):
                raise BrowserError("Compass could not persist collection progress")
            browser_id, uncertain_stops = unconfirmed_stop()
            result = result_data(status="succeeded" if complete else "partial", gap_recorded=told,
                    phase_complete=complete, resume_required=resume_required,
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
                                     [{"reason": "cloud_lifecycle_uncertain", "browserId": error.browser_id}]),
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
                                 cleanup_confirmed=browser_stopped(browser),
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
        return TaskClaim(
            task,
            claim.claim_token,
            claim.lease_expires_at,
            claim.heartbeat_interval_seconds,
        )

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
            **task.get("checkpoint", {}),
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

        signed_out = self._stopped_for_sign_in(collection, control)
        # Watchlist screening reads no result pages, so only time can rule it out;
        # page and detail allowances gate public discovery alone.
        if remaining["maxDurationSeconds"] < self._MIN_PUBLIC_SECONDS or (
            "watchlist" not in sources
            and (remaining["maxPages"] < 1 or remaining["maxDetailFetches"] < 1)
        ):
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

        staged_claim = TaskClaim(
            task,
            claim.claim_token,
            claim.lease_expires_at,
            claim.heartbeat_interval_seconds,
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
