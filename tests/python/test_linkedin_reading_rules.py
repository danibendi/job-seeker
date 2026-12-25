"""Rules of one LinkedIn reading that no single part enforces alone.

When the reading's time starts and ends, how much of it the early look may
use, which reading follows a first pass with a gap that stays, what a reading
says is left, the last question to the reader before the browser closes, and
what every record says about the browser. Everything is synthetic: an injected
app, scripted browsers, and clocks that tests move by hand.
"""
from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timezone
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from scripts.compass_worker import client as client_module
from scripts.compass_worker import linkedin as linkedin_module
from scripts.compass_worker.browser import (
    BrowserDeadline, BrowserError, CloudBrowser, CloudLifecycleUncertain, ConnectionRefused, LinkedInBrowser,
)
from scripts.compass_worker.client import ApiError, TaskClaim, without_reading_record
from scripts.compass_worker.linkedin import SearchRoutingAdapter
from scripts.compass_worker.linkedin_pace import SittingAllowance, fitting_trouble, run_record
from scripts.compass_worker.runner import AdapterResult, WorkerRunner
from tests.python.test_browser_lifecycle import provider
from tests.python.test_linkedin_collector import (
    AUTHENTICATED, FIRST_PASS_LOOKBACK_SECONDS, Control, ScriptedBrowser, SyntheticScanBackend, Ticker, claim,
    detail, search_page,
)
from tests.python.test_linkedin_sitting import CHECK, OK, UNCONFIRMED, Sitting, SlowBrowser, UnclosedBrowser, ids

CLOSING = linkedin_module.CLOSING_SECONDS
RESULT_PAGE = linkedin_module.RESULT_PAGE_SECONDS
GAP = linkedin_module.MAX_GAP_SECONDS
# The reader's answer to the last question, as the real one gives it.
LATE_REFUSAL = {"refused": True, "auth": {"authenticated": False, "challenge": False, "identities": [],
                                          "linkedin": True, "pathname": "/jobs/search/"},
                "items": [], "exhausted": False, "fullyLoaded": False, "stopReason": "refused"}
LATE_REFUSAL_RESPONSE = {"status": None, "commitMs": None, "complete": None, "refused": 1, "serverErrors": 0}
LATE_CHECK = {"signInStop": True, "auth": {"authenticated": False, "challenge": True, "identities": [], "linkedin": True,
                                           "pathname": "/checkpoint/challenge/"},
              "items": [], "exhausted": False, "fullyLoaded": False, "stopReason": "authentication_required"}
NOTHING_SEEN = {"status": None, "commitMs": None, "complete": None, "refused": 0, "serverErrors": 0}


def iso(moment: float) -> str:
    return datetime.fromtimestamp(moment, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def received(task_claim: TaskClaim, at: float) -> TaskClaim:
    return replace(task_claim, received_at=at)


class Asked:
    """A reader that can be asked the worker's last question before the browser closes."""

    late = None
    late_response = NOTHING_SEEN
    answer = "clear"
    ask_fails = False

    def acknowledge(self):
        self.asked = getattr(self, "asked", 0) + 1
        # The question comes while the browser is still open.
        self.asked_before_closing = not self.exited
        if self.ask_fails:
            raise RuntimeError("Synthetic failure while asking")
        self.final_check = "trouble" if self.late else self.answer
        if self.late:
            self.last_response = self.late_response
            return self.late
        return None


class AskedBrowser(Asked, ScriptedBrowser):
    pass


class AskedSlowBrowser(Asked, SlowBrowser):
    pass


class TimedBrowser(SlowBrowser):
    """A slow browser that notes when each command ended, and which search it was."""

    def __init__(self, **kwargs) -> None:
        super().__init__(**kwargs)
        self.ended: list[tuple[str, str | None, float]] = []

    def command(self, op: str, **arguments):
        track = None
        if op == "search":
            # Each search asks for its own window plus the time since the scan
            # began: a day for new roles, the first pass's length for the first pass.
            asked = int(parse_qs(urlsplit(arguments["url"]).query)["f_TPR"][0][1:])
            began = datetime(2026, 9, 13, 8, tzinfo=timezone.utc)  # The synthetic app's scan_started_at.
            window = asked - (datetime.now(timezone.utc) - began).total_seconds()
            halfway = (FIRST_PASS_LOOKBACK_SECONDS + linkedin_module.LINKEDIN_DAILY_LOOKBACK_SECONDS) / 2
            track = "backfill" if window > halfway else "fresh"
        try:
            return super().command(op, **arguments)
        finally:
            self.ended.append((op, track, self.ticker.now))


class ReadingClockTest(Sitting):
    """The reading's time starts when the worker receives the task and ends when the app said."""

    def one_page(self, ticker, **kwargs):
        new = ids(100005000, 2)
        return SlowBrowser(searches=[search_page(new)], details={job_id: detail(job_id) for job_id in new},
                           page_seconds=[30, 30, 30], ticker=ticker, **kwargs)

    def test_time_used_before_the_reading_began_counts_against_it(self) -> None:
        ticker = Ticker()
        ticker.now = 100.0  # The worker prepared other things for 100 seconds after it received the task.
        browser = self.one_page(ticker)

        result = self.run_collector(SyntheticScanBackend(), browser, received(claim(max_seconds=300), 0.0),
                                    ticker=ticker)

        self.assertEqual(browser.told[0], 300 - 100 - CLOSING)
        self.assertGreaterEqual(result.result["pace"]["seconds"], 100)
        self.assertLessEqual(ticker.now, 300)

    def test_a_reading_whose_time_went_before_it_began_opens_no_browser(self) -> None:
        ticker = Ticker()
        ticker.now = 270.0
        backend = SyntheticScanBackend()
        browser = self.one_page(ticker)

        result = self.run_collector(backend, browser, received(claim(max_seconds=300), 0.0), ticker=ticker)

        self.assertEqual(browser.factory_calls, [])
        record = result.result["pace"]
        self.assertEqual((record["stopReason"], record["resultPages"], record["jobPages"]), ("time_allowance", 0, 0))
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (False, True))
        self.assertEqual(self.stops(backend), {"time_budget"})

    def test_a_claim_without_a_usable_time_counts_from_now(self) -> None:
        for at in (None, "soon", float("nan"), 10_000.0):
            with self.subTest(received_at=at):
                ticker = Ticker()
                ticker.now = 100.0
                browser = self.one_page(ticker)
                self.run_collector(SyntheticScanBackend(), browser, received(claim(max_seconds=300), at),
                                   ticker=ticker)
                self.assertEqual(browser.told[0], 300 - CLOSING)

    def test_the_claim_notes_when_the_worker_received_it(self) -> None:
        with patch.object(client_module.time, "monotonic", return_value=4321.5):
            task_claim = TaskClaim.from_response({"task": {"id": "task-1"}, "claim_token": "synthetic-token",
                                                  "lease_expires_at": None})
        self.assertEqual(task_claim.received_at, 4321.5)

    def test_the_time_is_kept_when_the_search_is_split_into_stages(self) -> None:
        seen = []

        class Stage:
            def run(self, stage_claim, _control):
                seen.append(stage_claim.received_at)
                return AdapterResult(status="succeeded", summary="done", cleanup_confirmed=True,
                                     checkpoint={"linkedin_collection": {"attempt": 2, "collected": True}})

        adapter = SearchRoutingAdapter("https://compass.example", Stage())
        adapter.collector = Stage()
        adapter.run(received(claim(sources=["linkedin", "public"]), 77.0), Control())
        # Once for the LinkedIn stage and once for the assistant's.
        self.assertEqual(seen, [77.0, 77.0])

    def test_the_worker_counts_from_the_claim_and_not_from_after_its_preparation(self) -> None:
        seen = {}

        class Client:
            worker_pause = None

            def claim(self):
                return TaskClaim.from_response({
                    "task": {"id": "task-1", "kind": "search", "executor": "hermes", "attemptCount": 1,
                             "payload": {"sources": ["linkedin", "watchlist"]}},
                    "claim_token": "synthetic-token", "lease_expires_at": "2099-01-01T00:00:00Z"})

            def check_watchlist(self, *_args):
                time.sleep(0.05)
                return {"remaining": 0}

            def renew(self, *_args):
                return {"lease_expires_at": "2099-01-01T00:00:00Z"}

            def complete(self, *_args):
                pass

        class Adapter:
            def run(self, task_claim, _control):
                seen["waited"] = time.monotonic() - task_claim.received_at
                return AdapterResult(status="succeeded", summary="done", cleanup_confirmed=True)

        WorkerRunner(Client(), {"hermes": Adapter()}).run_once()
        self.assertGreaterEqual(seen["waited"], 0.05)

    def test_the_moment_the_app_named_ends_the_reading_when_it_comes_first(self) -> None:
        ticker = Ticker()
        browser = self.one_page(ticker)
        wall = 1_800_000_000.0

        self.run_collector(SyntheticScanBackend(), browser,
                           claim(max_seconds=300, pace={"maxSeconds": 300, "deadlineAt": iso(wall + 120)}),
                           ticker=ticker, wall_clock=lambda: wall + ticker.now)

        self.assertAlmostEqual(browser.told[0], 120 - CLOSING, places=2)
        self.assertLessEqual(ticker.now, 120)

    def test_the_allowance_ends_the_reading_when_it_comes_first(self) -> None:
        ticker = Ticker()
        browser = self.one_page(ticker)
        wall = 1_800_000_000.0

        self.run_collector(SyntheticScanBackend(), browser,
                           claim(max_seconds=300, pace={"maxSeconds": 300, "deadlineAt": iso(wall + 900)}),
                           ticker=ticker, wall_clock=lambda: wall + ticker.now)

        self.assertEqual(browser.told[0], 300 - CLOSING)

    def test_a_moment_already_passed_opens_no_browser(self) -> None:
        for late in (1, 3600):
            with self.subTest(seconds_late=late):
                ticker = Ticker()
                backend = SyntheticScanBackend()
                browser = self.one_page(ticker)
                wall = 1_800_000_000.0

                result = self.run_collector(
                    backend, browser, claim(max_seconds=300, pace={"maxSeconds": 300, "deadlineAt": iso(wall - late)}),
                    ticker=ticker, wall_clock=lambda: wall)

                self.assertEqual(browser.factory_calls, [])
                self.assertEqual(result.status, "succeeded")
                record = result.result["pace"]
                self.assertEqual((record["stopReason"], record["resultPages"], record["jobPages"]),
                                 ("time_allowance", 0, 0))
                self.assertEqual((record["browserOpened"], record["browserClosed"]), (False, True))
                self.assertEqual(self.stops(backend), {"time_budget"})

    def test_a_moment_that_cannot_be_read_leaves_only_the_allowance(self) -> None:
        for value in (None, "soon", 1_800_000_000, "2026-13-45T00:00:00Z", "2026-12-25T10:00:00", "", "Z" * 60):
            with self.subTest(deadline=value):
                ticker = Ticker()
                browser = self.one_page(ticker)
                self.run_collector(SyntheticScanBackend(), browser,
                                   claim(max_seconds=300, pace={"maxSeconds": 300, "deadlineAt": value}),
                                   ticker=ticker, wall_clock=lambda: 1_800_000_000.0)
                self.assertEqual(browser.told[0], 300 - CLOSING)

    def test_the_moment_is_read_with_its_offset(self) -> None:
        def read(value):
            return SittingAllowance.from_task({"payload": {"linkedinPace": {"deadlineAt": value}}}).deadline_at

        self.assertEqual(read("2026-12-25T10:00:00.000Z"), read("2026-12-25T12:00:00+02:00"))
        self.assertEqual(read("2026-12-25T10:00:00Z"), datetime(2026, 12, 25, 10, tzinfo=timezone.utc).timestamp())
        self.assertIsNone(SittingAllowance.from_task({"payload": {}}).deadline_at)

    def test_no_page_is_opened_once_the_moment_has_come(self) -> None:
        ticker = Ticker()
        backend = SyntheticScanBackend()
        new = ids(100005100, 4)
        browser = SlowBrowser(searches=[search_page(new)], details={job_id: detail(job_id) for job_id in new},
                              page_seconds=[30] * 5, ticker=ticker)
        wall = [1_800_000_000.0]
        deadline = wall[0] + 200
        original = browser.command

        def command(op, **arguments):
            page = original(op, **arguments)
            if len(browser.commands) == 2:
                # The computer's clock is now past the moment the app named,
                # though the reading's own clock has used only a minute.
                wall[0] = deadline + 5
            return page

        browser.command = command
        result = self.run_collector(backend, browser,
                                    claim(max_seconds=300, pace={"maxSeconds": 300, "deadlineAt": iso(deadline)}),
                                    ticker=ticker, wall_clock=lambda: wall[0] + ticker.now)

        self.assertEqual([item[0] for item in browser.commands], ["search", "details"])
        self.assertEqual(result.result["pace"]["stopReason"], "time_allowance")
        self.assertEqual(self.stops(backend), {"time_budget"})


class EarlyLookShareTest(Sitting):
    """The early look has at most half the reading's time, and the first pass's page comes next."""

    def reading(self, seconds, page_seconds, *, pages=4, jobs=10, new_count=8):
        ticker = Ticker()
        backend = self.backend = self.started_first_pass()
        new, old = ids(100006000, new_count), ids(100006100, 2)
        browser = TimedBrowser(
            searches=[search_page(new, exhausted=False), search_page(old, exhausted=False),
                      *[search_page(ids(100006200 + index * 10, 2), exhausted=False) for index in range(6)]],
            details={job_id: detail(job_id) for job_id in [*new, *old, *ids(100006200, 70)]},
            page_seconds=page_seconds, ticker=ticker)
        result = self.run_collector(backend, browser, claim(max_pages=pages, max_details=jobs, max_seconds=seconds),
                                    ticker=ticker)
        return ticker, browser, result

    def test_a_slow_early_look_still_leaves_the_first_pass_its_page(self) -> None:
        # Five minutes; the early look's page takes 100 seconds and every later page a minute.
        ticker, browser, result = self.reading(300, [100, 60, 60, 60])

        self.assertEqual(result.result["tracks"]["backfill"]["pages"], 1)
        # The first pass's page is the second command: nothing left over was read before it.
        self.assertEqual([(op, track) for op, track, _ in browser.ended][:2], [("search", "fresh"), ("search", "backfill")])
        self.assertLessEqual(ticker.now, 300)

    def test_whenever_time_for_a_result_page_is_left_after_the_early_look_the_first_pass_opens_one(self) -> None:
        cases = [(seconds, first, later) for seconds in (120, 150, 200, 300, 420, 600, 900)
                 for first in (20, 60, 100, 140, 190, 400) for later in (20, 60, 100)]
        for seconds, first, later in cases:
            with self.subTest(seconds=seconds, first_page=first, later_pages=later):
                ticker, browser, result = self.reading(seconds, [first, *[later] * 40])

                first_pass = [index for index, (op, track, _) in enumerate(browser.ended) if track == "backfill"]
                look = browser.ended[:first_pass[0]] if first_pass else browser.ended
                # The early look's commands all end within its share: half the
                # time the reading had left when the look began, which is after
                # the wait a longer reading takes before it opens anything.
                began = self.pacers[0].start_wait or 0.0
                share_ends = began + (seconds - began) * linkedin_module.EARLY_LOOK_TIME_SHARE
                for op, _track, ended in look:
                    self.assertLessEqual(ended, share_ends + 0.001, (op, ended))
                look_ended = look[-1][2] if look else 0.0
                if seconds - look_ended > RESULT_PAGE + GAP:
                    self.assertGreaterEqual(result.result["tracks"]["backfill"]["pages"], 1)
                    # And it comes straight after the early look.
                    self.assertTrue(all(track == "fresh" or op == "details" for op, track, _ in look))
                self.assertLessEqual(ticker.now, seconds)

    def test_the_early_look_takes_no_long_break_out_of_the_first_passs_time(self) -> None:
        # A long reading, so the pacer plans long breaks. None may carry the
        # early look past its share.
        ticker, browser, result = self.reading(1200, [100] * 30, pages=10, jobs=20)
        first_pass = next(index for index, (_, track, _) in enumerate(browser.ended) if track == "backfill")
        began = self.pacers[0].start_wait or 0.0
        self.assertLessEqual(browser.ended[first_pass - 1][2], began + (1200 - began) / 2 + 0.001)
        # A long break was taken in this reading, and the first pass's page was still read whole.
        self.assertTrue(self.pacers[0].long_pauses)
        self.assertIn(("search", "backfill"), [(op, track) for op, track, _ in browser.ended])
        receipts = [arguments["track"] for name, arguments in self.backend.calls if name == "record_linkedin_scan_page"]
        self.assertIn("backfill", receipts)
        self.assertGreaterEqual(result.result["tracks"]["backfill"]["pages"], 1)

    def test_running_out_of_the_looks_share_is_not_running_out_of_time(self) -> None:
        # The early look's only page outlasts its share. The reader stopped
        # there; the reading goes on and ends because its pages are read.
        ticker = Ticker()
        backend = self.started_first_pass()
        old = ids(100006400, 1)
        browser = TimedBrowser(searches=[search_page(old)], details={old[0]: detail(old[0])},
                               page_seconds=[400, 20, 20], ticker=ticker)

        result = self.run_collector(backend, browser, claim(max_pages=4, max_details=4, max_seconds=600),
                                    ticker=ticker)

        self.assertEqual([(op, track) for op, track, _ in browser.ended],
                         [("search", "fresh"), ("search", "backfill"), ("details", None)])
        self.assertNotIn("time_budget", self.stops(backend))
        self.assertEqual(result.result["tracks"]["backfill"], {"pages": 1, "details": 1})

    def test_a_reader_that_stops_answering_during_the_early_look_ends_the_reading(self) -> None:
        class Silent(TimedBrowser):
            unanswered = False

            def command(self, op, **arguments):
                self.unanswered = True
                self.commands.append((op, arguments))
                raise BrowserDeadline()

        ticker = Ticker()
        backend = self.started_first_pass()
        browser = Silent(searches=[], page_seconds=[], ticker=ticker)
        result = self.run_collector(backend, browser, claim(max_pages=4, max_details=4, max_seconds=600),
                                    ticker=ticker)

        # Nothing more can be asked of a reader that may still be busy.
        self.assertEqual(len(browser.commands), 1)
        self.assertEqual(result.status, "failed")
        self.assertEqual(result.result["pace"]["stopReason"], "browser_unavailable")


class FirstPassWithAGapThatStaysTest(Sitting):
    """A first pass with nothing left a reading could do no longer holds up new roles."""

    def gapped(self, *, kind, reports_actionable=True):
        backend = self.started_first_pass()
        backend.reports_actionable = reports_actionable
        lane = backend.states["backfill"]["lanes"][0]
        if kind == "paging":
            # Its last lane's paging could not be verified: not read to the end, and never read again.
            lane["stop_reason"] = "pagination_unverified"
            backend.states["backfill"]["stop_reason"] = "pagination_unverified"
        else:
            # Read to the end, with a description that could not be read.
            lane["exhausted"] = True
            backend.unavailable_details.add("100007999")
            backend.unavailable_detail_tracks["100007999"] = "backfill"
        return backend

    def test_such_a_first_pass_is_followed_by_daily_reads(self) -> None:
        for kind in ("paging", "description"):
            for reports in (True, False):
                with self.subTest(gap=kind, app_says_actionable=reports):
                    backend = self.gapped(kind=kind, reports_actionable=reports)
                    self.assertFalse(backend.call("get_linkedin_scan_state", track="backfill")["settled"])
                    backend.calls.clear()
                    new = ids(100007000, 3)
                    browser = ScriptedBrowser(searches=[search_page(new)],
                                              details={job_id: detail(job_id) for job_id in new})

                    result = self.run_collector(backend, browser, claim(max_pages=1, max_details=4))

                    # With one result page there is no early look: this page
                    # is a daily read, with the whole allowance.
                    self.assertEqual(result.result["active_phase"], "daily_1d")
                    self.assertEqual(result.result["tracks"], {"fresh": {"pages": 1, "details": 3},
                                                               "backfill": {"pages": 0, "details": 0}})
                    self.assertEqual(result.result["status"], "succeeded")
                    # The gap stays on the first pass, untouched by this reading.
                    touched = [arguments for name, arguments in backend.calls
                               if name.startswith("record_") and arguments.get("track") == "backfill"]
                    self.assertEqual(touched, [])
                    self.assertFalse(backend.states["backfill"]["settled"])
                    if kind == "paging":
                        self.assertEqual(backend.states["backfill"]["lanes"][0]["stop_reason"], "pagination_unverified")

    def test_a_first_pass_with_work_left_stays_the_first_pass(self) -> None:
        for reports in (True, False):
            with self.subTest(app_says_actionable=reports):
                backend = self.started_first_pass()
                backend.reports_actionable = reports
                old = ids(100007100, 1)
                browser = ScriptedBrowser(searches=[search_page(old)], details={old[0]: detail(old[0])})
                result = self.run_collector(backend, browser, claim(max_pages=1, max_details=4))
                self.assertEqual(result.result["active_phase"], "bootstrap_30d")
                self.assertEqual(result.result["tracks"]["backfill"], {"pages": 1, "details": 1})

    def test_the_apps_own_word_decides(self) -> None:
        # The lanes look finished for good, but the app says a reading could
        # still do something (a description is waiting that this state does not list).
        backend = self.gapped(kind="paging")
        original = backend._refresh

        def refreshed(track):
            return {**original(track), **({"actionable": True} if track == "backfill" else {})}

        backend._refresh = refreshed
        result = self.run_collector(backend, ScriptedBrowser(), claim(max_pages=1, max_details=4))
        self.assertEqual(result.result["active_phase"], "bootstrap_30d")
        self.assertNotIn("fresh", backend.states)

    def test_an_older_app_that_refuses_the_daily_read_keeps_the_first_pass(self) -> None:
        backend = self.gapped(kind="paging", reports_actionable=False)
        original = backend.call

        def call(name, **arguments):
            if name == "get_linkedin_scan_state" and arguments.get("track") == "fresh":
                raise ApiError("Task MCP tool get_linkedin_scan_state failed")
            return original(name, **arguments)

        backend.call = call
        browser = ScriptedBrowser()
        result = self.run_collector(backend, browser, claim(max_pages=1, max_details=4))
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.result["active_phase"], "bootstrap_30d")
        self.assertEqual(browser.commands, [])

    def test_an_app_that_cannot_be_reached_is_not_taken_for_an_older_one(self) -> None:
        backend = self.gapped(kind="paging")
        original = backend.call

        def call(name, **arguments):
            if name == "get_linkedin_scan_state" and arguments.get("track") == "fresh":
                raise ApiError("Task MCP returned HTTP 503", status=503, retryable=True)
            return original(name, **arguments)

        backend.call = call
        result = self.run_collector(backend, ScriptedBrowser(), claim(max_pages=1, max_details=4))
        self.assertEqual(result.status, "failed")
        self.assertTrue(result.retryable)


class WhatIsLeftTest(Sitting):
    """What a reading says is left takes every track it read, not only the phase it is in."""

    def finishing_first_pass(self, *, jobs, new_count):
        backend = self.started_first_pass()
        new = ids(100008000, new_count)
        # The early look's search has more pages; the first pass's last page has no role left to read.
        browser = ScriptedBrowser(searches=[search_page(new, exhausted=False), search_page([], exhausted=True)],
                                  details={job_id: detail(job_id) for job_id in new})
        result = self.run_collector(backend, browser, claim(max_pages=2, max_details=jobs))
        return backend, browser, result

    def test_a_finished_first_pass_does_not_hide_an_unfinished_early_look(self) -> None:
        backend, _browser, result = self.finishing_first_pass(jobs=2, new_count=4)

        # The first pass itself is read to its end, and the reading keeps its name.
        self.assertTrue(backend.states["backfill"]["complete"])
        self.assertEqual(result.result["active_phase"], "bootstrap_30d")
        self.assertTrue(result.result["phase_complete"])
        # Two of the early look's roles are unread and its search has pages
        # to go: the reading is not complete and says so everywhere.
        self.assertEqual(result.result["status"], "partial")
        self.assertTrue(result.result["resume_required"])
        self.assertFalse(result.result["provider_blocked"])
        self.assertEqual(result.result["pace"]["left"], {"jobPages": 2, "searches": 1})
        self.assertEqual(result.result["pace"]["stopReason"], "job_allowance")
        self.assertIn("scan incomplete", result.summary)
        kept = result.checkpoint["linkedin_collection"]
        self.assertEqual((kept["phaseComplete"], kept["resumeRequired"]), (True, True))

    def test_an_early_look_that_only_has_pages_to_go_is_still_unfinished(self) -> None:
        backend, _browser, result = self.finishing_first_pass(jobs=4, new_count=2)

        self.assertTrue(backend.states["backfill"]["complete"])
        self.assertEqual(result.result["status"], "partial")
        self.assertTrue(result.result["resume_required"])
        self.assertEqual(result.result["pace"]["left"], {"jobPages": 0, "searches": 1})
        # It stopped because the early look had used its half of the result pages.
        self.assertEqual(result.result["pace"]["stopReason"], "page_allowance")

    def test_a_reading_that_read_everything_in_both_is_complete(self) -> None:
        backend = self.started_first_pass()
        new = ids(100008100, 2)
        browser = ScriptedBrowser(searches=[search_page(new, exhausted=True), search_page([], exhausted=True)],
                                  details={job_id: detail(job_id) for job_id in new})
        result = self.run_collector(backend, browser, claim(max_pages=2, max_details=4))
        self.assertEqual(result.result["status"], "succeeded")
        self.assertFalse(result.result["resume_required"])
        self.assertEqual(result.result["pace"]["left"], {"jobPages": 0, "searches": 0})
        self.assertEqual(result.result["pace"]["stopReason"], "finished")

    def test_a_track_this_reading_did_not_read_is_not_counted(self) -> None:
        # A daily read: the first pass's own gaps are not this reading's.
        backend = SyntheticScanBackend()
        new = ids(100008200, 1)
        browser = ScriptedBrowser(searches=[search_page(new)], details={new[0]: detail(new[0])})
        result = self.run_collector(backend, browser)
        self.assertEqual(result.result["status"], "succeeded")
        self.assertEqual(result.result["pace"]["left"], {"jobPages": 0, "searches": 0})


class LastQuestionTest(Sitting):
    """Before the browser closes, in every ending, the reader is asked what it saw after its last answer."""

    def stop_calls(self, backend):
        return [arguments for name, arguments in backend.calls if name == "record_linkedin_scan_stop"]

    def page(self, browser_class=AskedBrowser, *, more_pages=False, **kwargs):
        new = ids(100009000, 2)
        return browser_class(searches=[search_page(new, exhausted=not more_pages)],
                             details={job_id: detail(job_id) for job_id in new}, **kwargs)

    def endings(self):
        """Each way a reading can end, as (name, browser, claim arguments, ticker)."""
        ticker = Ticker()
        refused = self.page(responses=[{**OK, "status": 429}])
        check = AskedBrowser(searches=[search_page(ids(100009100, 1), auth=CHECK)])
        failing = self.page()
        failing.searches = []  # The next search fails inside the scripted browser.
        failing.command = lambda op, **arguments: (_ for _ in ()).throw(BrowserError("Synthetic browser failure"))
        slow = AskedSlowBrowser(searches=[search_page(ids(100009200, 3))],
                                details={job_id: detail(job_id) for job_id in ids(100009200, 3)},
                                page_seconds=[60, 60, 900], ticker=ticker)
        return [
            ("finished", self.page(), {}, None, "finished"),
            ("page allowance used up", self.page(more_pages=True), {"max_pages": 1}, None, "page_allowance"),
            ("job allowance used up", self.page(), {"max_details": 1}, None, "job_allowance"),
            ("deadline", slow, {"max_seconds": 300}, ticker, "time_allowance"),
            ("a refusal", refused, {}, None, "source_backoff"),
            ("a check", check, {}, None, "authentication_required"),
            ("a browser failure", failing, {}, None, "browser_unavailable"),
        ]

    def test_the_reader_is_asked_once_in_every_ending_while_the_browser_is_open(self) -> None:
        for name, browser, arguments, ticker, stop in self.endings():
            with self.subTest(ending=name):
                result = self.run_collector(SyntheticScanBackend(), browser, claim(**arguments),
                                            **({"ticker": ticker} if ticker else {}))
                self.assertEqual(browser.asked, 1)
                self.assertTrue(browser.asked_before_closing)
                self.assertTrue(browser.exited)
                record = result.result["pace"]
                self.assertEqual(record["stopReason"], stop)
                self.assertEqual(record["finalCheck"], "clear")

    def test_a_refusal_after_the_last_page_is_told_at_once_and_counted(self) -> None:
        for name, browser, arguments, ticker, _stop in self.endings()[:4]:
            with self.subTest(ending=name):
                backend = SyntheticScanBackend()
                browser.late, browser.late_response = LATE_REFUSAL, LATE_REFUSAL_RESPONSE
                open_when_told = []
                original = backend.call

                def call(tool, **sent):
                    if tool == "record_linkedin_scan_stop" and sent["reason"] == "source_backoff":
                        open_when_told.append(not browser.exited)
                    return original(tool, **sent)

                backend.call = call
                result = self.run_collector(backend, browser, claim(**arguments),
                                            **({"ticker": ticker} if ticker else {}))

                told = [stop for stop in self.stop_calls(backend) if stop["reason"] == "source_backoff"]
                self.assertEqual([(stop["track"], stop["trouble"]) for stop in told], [("fresh", "refused")])
                # Told while the browser was still open, so nothing that goes wrong while it closes can lose it.
                self.assertEqual(open_when_told, [True])
                record = result.result["pace"]
                self.assertEqual((record["stopReason"], record["trouble"]), ("source_backoff", "refused"))
                self.assertEqual(record["responses"]["refused"], 1)
                self.assertEqual(record["finalCheck"], "trouble")
                self.assertEqual(result.result["block_reason"], "source_backoff")
                self.assertTrue(result.result["provider_blocked"])
                self.assertFalse(result.result["resume_required"])
                self.assertTrue(result.result["gap_recorded"])
                # Not a sign-out: nothing waits for the owner.
                self.assertEqual(result.status, "succeeded")
                self.assertIn("refused", result.summary)

    def test_a_check_after_the_last_page_needs_the_owner(self) -> None:
        for name, browser, arguments, ticker, _stop in self.endings()[:4]:
            with self.subTest(ending=name):
                backend = SyntheticScanBackend()
                browser.late = LATE_CHECK
                result = self.run_collector(backend, browser, claim(**arguments),
                                            **({"ticker": ticker} if ticker else {}))

                # A check is told for the track being read first, then for the other one the app keeps.
                told = [stop for stop in self.stop_calls(backend) if stop["reason"] == "authentication_required"]
                self.assertEqual([(stop["track"], stop["trouble"]) for stop in told],
                                 [("fresh", "challenge"), ("backfill", "challenge")])
                record = result.result["pace"]
                self.assertEqual((record["stopReason"], record["trouble"]), ("authentication_required", "challenge"))
                self.assertEqual(record["finalCheck"], "trouble")
                self.assertEqual(result.status, "waiting_for_user")
                self.assertEqual(result.result["block_reason"], "authentication_required")
                kept = result.checkpoint["linkedin_collection_result"]["pace"]
                self.assertEqual((kept["stopReason"], kept["trouble"]), ("authentication_required", "challenge"))

    def test_trouble_seen_while_reading_stays_the_first(self) -> None:
        backend = SyntheticScanBackend()
        browser = self.page(responses=[{**OK, "status": 429}])
        # The reader then reports a check as well. The refusal was first.
        browser.late = LATE_CHECK
        result = self.run_collector(backend, browser)

        self.assertEqual([(stop["reason"], stop.get("trouble")) for stop in self.stop_calls(backend)],
                         [("source_backoff", "refused")])
        record = result.result["pace"]
        self.assertEqual((record["stopReason"], record["trouble"]), ("source_backoff", "refused"))
        # Counted once: the last answer repeats what the page's own answer said.
        self.assertEqual(record["responses"]["refused"], 1)
        self.assertEqual(record["finalCheck"], "trouble")

    def test_trouble_at_the_end_that_names_nothing_is_taken_for_a_check(self) -> None:
        backend = SyntheticScanBackend()
        browser = self.page()
        browser.late = {"signInStop": True, "auth": {"authenticated": True, "challenge": False,
                                                    "identities": [AUTHENTICATED["identities"][0]]}}
        result = self.run_collector(backend, browser)
        record = result.result["pace"]
        self.assertEqual((record["stopReason"], record["trouble"]), ("authentication_required", "challenge"))
        self.assertEqual(result.status, "waiting_for_user")

    def test_a_reader_with_nothing_to_add_is_named_as_such(self) -> None:
        for answer in ("reader_gone", "unanswered"):
            with self.subTest(answer=answer):
                browser = self.page()
                browser.answer = answer
                result = self.run_collector(SyntheticScanBackend(), browser)
                # Nothing is guessed: the reading ends as it would have, and the record says nobody answered.
                self.assertEqual(result.result["pace"]["stopReason"], "finished")
                self.assertIsNone(result.result["pace"]["trouble"])
                self.assertEqual(result.result["pace"]["finalCheck"], answer)

    def test_a_question_that_fails_does_not_stop_the_browser_from_closing(self) -> None:
        browser = self.page()
        browser.ask_fails = True
        result = self.run_collector(SyntheticScanBackend(), browser)
        self.assertTrue(browser.exited)
        self.assertEqual(result.result["pace"]["finalCheck"], "unanswered")
        self.assertEqual(result.status, "succeeded")

    def test_late_trouble_followed_by_a_browser_that_does_not_close_stays_the_trouble(self) -> None:
        class Unclosed(Asked, UnclosedBrowser):
            pass

        backend = SyntheticScanBackend()
        new = ids(100009300, 1)
        browser = Unclosed(CloudLifecycleUncertain(UNCONFIRMED, "browser-synthetic-9"),
                           searches=[search_page(new)], details={new[0]: detail(new[0])})
        browser.late, browser.late_response = LATE_REFUSAL, LATE_REFUSAL_RESPONSE
        result = self.run_collector(backend, browser)

        record = result.result["pace"]
        self.assertEqual((record["stopReason"], record["trouble"]), ("source_backoff", "refused"))
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, False))
        self.assertEqual(result.status, "waiting_for_user")
        self.assertFalse(result.cleanup_confirmed)
        self.assertEqual(result.result["browser_id"], "browser-synthetic-9")

    def test_a_worker_told_to_stop_still_reports_trouble_while_it_holds_the_task(self) -> None:
        for holds in (True, False):
            with self.subTest(still_holds_the_task=holds):
                control = Control()
                control.authority_valid = holds
                backend = SyntheticScanBackend()
                browser = AskedBrowser(searches=[search_page(ids(100009400, 1), auth=CHECK)])
                original = browser.command

                def command(op, **arguments):
                    # The worker is told to stop while the page that shows the check is being read.
                    control.cancelled = True
                    return original(op, **arguments)

                browser.command = command
                result = self.run_collector(backend, browser, control=control)

                told = [(stop["track"], stop["reason"], stop.get("trouble")) for stop in self.stop_calls(backend)]
                self.assertEqual(told, [("fresh", "authentication_required", "challenge"),
                                        ("backfill", "authentication_required", "challenge")] if holds else [])
                self.assertEqual(result.result["pace"]["trouble"], "challenge")
                self.assertEqual(result.result["gap_recorded"], holds)


class BrowserInTheRecordTest(Sitting):
    """Every record says whether a browser was started and whether its stop was confirmed."""

    def flags(self, result):
        record = result.result["pace"]
        return record["browserOpened"], record["browserClosed"]

    def page(self, browser_class=ScriptedBrowser, *arguments, **kwargs):
        new = ids(100010000, 1)
        return browser_class(*arguments, searches=[search_page(new)], details={new[0]: detail(new[0])}, **kwargs)

    def test_a_reading_that_started_no_browser_says_so(self) -> None:
        cases = {"no time": claim(max_seconds=40), "nothing allowed": claim(max_pages=0, max_details=0)}
        for name, task_claim in cases.items():
            with self.subTest(case=name):
                browser = self.page()
                result = self.run_collector(SyntheticScanBackend(), browser, task_claim)
                self.assertEqual(browser.factory_calls, [])
                self.assertEqual(self.flags(result), (False, True))
                self.assertEqual(result.result["pace"]["finalCheck"], "not_needed")

    def test_a_browser_that_started_and_closed(self) -> None:
        result = self.run_collector(SyntheticScanBackend(), self.page())
        self.assertEqual(self.flags(result), (True, True))
        self.assertTrue(result.cleanup_confirmed)

    def test_a_hosted_browser_whose_stop_was_not_confirmed_after_an_ordinary_reading(self) -> None:
        browser = self.page(UnclosedBrowser, CloudLifecycleUncertain(UNCONFIRMED, "browser-synthetic-3"))
        result = self.run_collector(SyntheticScanBackend(), browser)
        self.assertEqual(self.flags(result), (True, False))
        self.assertFalse(result.cleanup_confirmed)
        self.assertEqual(result.status, "waiting_for_user")
        self.assertEqual(result.result["pace"]["resultPages"], 1)
        kept = result.checkpoint["linkedin_collection_result"]["pace"]
        self.assertEqual((kept["browserOpened"], kept["browserClosed"]), (True, False))

    def test_a_browser_that_did_not_close_after_trouble(self) -> None:
        browser = UnclosedBrowser(BrowserError("Synthetic browser did not close"),
                                  searches=[search_page(ids(100010100, 1), auth=CHECK)])
        result = self.run_collector(SyntheticScanBackend(), browser)
        self.assertEqual(self.flags(result), (True, False))
        self.assertEqual(result.result["pace"]["trouble"], "challenge")

    def test_a_local_tab_that_was_not_confirmed_closed(self) -> None:
        class TabLeftOpen(ScriptedBrowser):
            opened, closed = True, False

        result = self.run_collector(SyntheticScanBackend(), self.page(TabLeftOpen))
        self.assertEqual(self.flags(result), (True, False))
        # The reading itself is kept; the worker does not call its cleanup confirmed.
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.result["pace"]["stopReason"], "finished")
        self.assertFalse(result.cleanup_confirmed)

    def test_a_refused_connection_before_any_browser(self) -> None:
        class NeverStarted(ScriptedBrowser):
            opened, closed = False, True

            def __enter__(self):
                raise ConnectionRefused("LinkedIn was not opened: no country is set.", setting=True)

        result = self.run_collector(SyntheticScanBackend(), self.page(NeverStarted))
        self.assertEqual(self.flags(result), (False, True))

    def test_a_refused_connection_with_the_browser_left_running(self) -> None:
        class StartedThenRefused(ScriptedBrowser):
            opened, closed = True, False

            def __enter__(self):
                raise ConnectionRefused("LinkedIn was not opened: the connection was in another country.")

        result = self.run_collector(SyntheticScanBackend(), self.page(StartedThenRefused))
        self.assertEqual(self.flags(result), (True, False))
        self.assertFalse(result.cleanup_confirmed)

    def test_a_lost_lease_and_a_deadline(self) -> None:
        control = Control()
        browser = self.page()
        original = browser.command

        def command(op, **arguments):
            control.cancelled = True
            return original(op, **arguments)

        browser.command = command
        lost = self.run_collector(SyntheticScanBackend(), browser, control=control)
        self.assertEqual(self.flags(lost), (True, True))

        ticker = Ticker()
        slow = SlowBrowser(searches=[search_page(ids(100010200, 1))], page_seconds=[900], ticker=ticker)
        late = self.run_collector(SyntheticScanBackend(), slow, claim(max_seconds=300), ticker=ticker)
        self.assertEqual(late.result["pace"]["stopReason"], "time_allowance")
        self.assertEqual(self.flags(late), (True, True))

    def test_an_error_nobody_expected_still_sends_the_record(self) -> None:
        backend = SyntheticScanBackend()
        browser = self.page()
        original = backend.call

        def call(name, **arguments):
            if name == "lookup_linkedin_jobs":
                return {"jobs": "not a list of jobs"}  # An answer this code cannot use.
            return original(name, **arguments)

        backend.call = call
        with self.assertLogs("compass_worker", level="ERROR") as logged:
            result = self.run_collector(backend, browser)

        self.assertEqual(result.status, "failed")
        self.assertTrue(browser.exited)
        record = result.checkpoint["linkedin_collection_result"]["pace"]
        self.assertEqual((record["resultPages"], record["browserOpened"], record["browserClosed"]), (1, True, True))
        # Only the kind of error is named, in the summary and in the log.
        self.assertRegex(result.summary, r"^Worker adapter failed \(\w+\)$")
        self.assertNotIn("not a list", " ".join(logged.output))


class RealBrowserFlagsTest(unittest.TestCase):
    """The worker's own browser object keeps these two facts, for a hosted browser, without any reader."""

    def hosted(self, **kwargs):
        return LinkedInBrowser(cloud=CloudBrowser("synthetic-key", "profile-123", country="zz", **kwargs))

    def test_nothing_was_started_before_the_country_is_set(self) -> None:
        with provider("normal") as events:
            browser = LinkedInBrowser(cloud=CloudBrowser("synthetic-key", "profile-123", country=None))
            with self.assertRaises(ConnectionRefused):
                browser.__enter__()
        self.assertEqual(events, [])
        self.assertEqual((browser.opened, browser.closed), (False, True))

    def test_a_browser_refused_for_its_connection_was_started_and_then_stopped(self) -> None:
        with provider("normal", proxy={"mode": "direct", "country": "zz", "exitIp": "203.0.113.9"}) as events:
            browser = self.hosted()
            with self.assertRaises(ConnectionRefused):
                browser.__enter__()
        self.assertEqual(events, ["allocated", "stop_requested"])
        self.assertEqual((browser.opened, browser.closed), (True, True))

    def test_a_refused_browser_whose_stop_was_not_confirmed(self) -> None:
        with provider("stop_pending", proxy={"mode": "direct", "country": "zz", "exitIp": "203.0.113.9"}):
            browser = self.hosted()
            with self.assertRaises(CloudLifecycleUncertain):
                browser.__enter__()
        self.assertEqual((browser.opened, browser.closed), (True, False))

    def test_an_allocation_that_may_have_started_a_browser_is_never_called_closed(self) -> None:
        for mode in ("missing_id", "lost_response"):
            with self.subTest(mode=mode), provider(mode):
                browser = self.hosted()
                with self.assertRaises(CloudLifecycleUncertain):
                    browser.__enter__()
                self.assertEqual((browser.opened, browser.closed), (True, False))

    def test_a_browser_never_asked_for(self) -> None:
        browser = self.hosted()
        self.assertEqual((browser.opened, browser.closed), (False, True))


class TroubleThatFitsTest(Sitting):
    """A stop names a kind of trouble only as a word, and only one that fits it."""

    def test_only_fitting_pairs(self) -> None:
        sign_in, back_off = ("challenge", "different_account", "signed_out"), ("refused", "slow", "errors")
        for kind in sign_in:
            self.assertEqual(fitting_trouble("authentication_required", kind), kind)
            self.assertEqual(fitting_trouble("source_backoff", kind), "refused")
        for kind in back_off:
            self.assertEqual(fitting_trouble("source_backoff", kind), kind)
            self.assertEqual(fitting_trouble("authentication_required", kind), "challenge")
        for odd in (None, ["refused"], {"kind": "refused"}, 429, True, "", "REFUSED", "captcha"):
            self.assertEqual(fitting_trouble("source_backoff", odd), "refused")
            self.assertEqual(fitting_trouble("authentication_required", odd), "challenge")
        for stop in ("finished", "time_allowance", "page_allowance", "job_allowance", "browser_unavailable",
                     "connection_refused", "configuration_required", "cancelled", "app_api_error", None, ["x"]):
            for kind in (*sign_in, *back_off, ["refused"], None):
                self.assertIsNone(fitting_trouble(stop, kind))

    def test_the_record_never_holds_another_pair_or_type(self) -> None:
        def record(stop, trouble):
            return run_record(allowance=SittingAllowance(), counters={}, jobs_from_list=0, jobs_by_address=0,
                              seconds=0, pacer=None, guard=None, browser=None, stop_reason=stop, trouble=trouble)

        self.assertIsNone(record("finished", ["refused"])["trouble"])
        self.assertIsNone(record("time_allowance", "refused")["trouble"])
        self.assertEqual(record("source_backoff", ["refused"])["trouble"], "refused")
        self.assertEqual(record("source_backoff", "challenge")["trouble"], "refused")
        self.assertEqual(record("authentication_required", "slow")["trouble"], "challenge")
        self.assertEqual(record("authentication_required", "different_account")["trouble"], "different_account")

    def test_every_stop_call_of_a_troubled_reading_fits(self) -> None:
        allowed = {"authentication_required": {"challenge", "different_account", "signed_out"},
                   "source_backoff": {"refused", "slow", "errors"}}
        pages = {
            "check": (CHECK, None),
            "signed out": ({"authenticated": False, "challenge": True, "identities": [], "pathname": "/login"}, None),
            "other account": ({"authenticated": True, "challenge": False, "identities": ["Different Person"]}, None),
            "refused": (AUTHENTICATED, {**OK, "status": 999}),
        }
        for name, (auth, response) in pages.items():
            with self.subTest(page=name):
                backend = SyntheticScanBackend()
                browser = ScriptedBrowser(searches=[search_page(ids(100011000, 1), auth=auth)],
                                          responses=[response] if response else ())
                result = self.run_collector(backend, browser)
                calls = [arguments for tool, arguments in backend.calls if tool == "record_linkedin_scan_stop"]
                self.assertTrue(calls)
                for arguments in calls:
                    if arguments["reason"] in allowed:
                        self.assertIs(type(arguments["trouble"]), str)
                        self.assertIn(arguments["trouble"], allowed[arguments["reason"]])
                    else:
                        self.assertNotIn("trouble", arguments)
                record = result.result["pace"]
                self.assertIn(record["trouble"], allowed[record["stopReason"]])


class EarlierReadingNotRepeatedTest(unittest.TestCase):
    """A task taken up again never sends back the reading record of the attempt before."""

    # As the app stores a reading: the reduced record, stamped with its attempt.
    STORED = {"schemaVersion": 1, "attempt": 1, "resultPages": 1, "jobPages": 0, "seconds": 42,
              "stopReason": "browser_unavailable", "trouble": None}

    def previous(self):
        return {"linkedin_collection": {"attempt": 1, "collected": False, "counters": {"pages": 1}, "pace": dict(self.STORED)},
                "linkedin_collection_result": {"collection": {"pages": 1}, "browser_usage": {"status": "stopped"},
                                               "pace": dict(self.STORED)},
                "pace": dict(self.STORED), "hermes": {"card_id": "t_synthetic"}}

    def test_the_record_is_dropped_and_nothing_else(self) -> None:
        before = self.previous()
        kept = without_reading_record(before)
        self.assertEqual(kept, {"linkedin_collection": {"attempt": 1, "collected": False, "counters": {"pages": 1}},
                                "linkedin_collection_result": {"collection": {"pages": 1},
                                                               "browser_usage": {"status": "stopped"}},
                                "hermes": {"card_id": "t_synthetic"}})
        # The checkpoint it was given is left as it was.
        self.assertEqual(before, self.previous())
        for odd in (None, [], "checkpoint", 3):
            self.assertEqual(without_reading_record(odd), {})
        self.assertEqual(without_reading_record({"linkedin_collection": "text", "pace": 1}),
                         {"linkedin_collection": "text"})

    def test_a_claim_arrives_without_it(self) -> None:
        task_claim = TaskClaim.from_response({
            "task": {"id": "task-1", "attemptCount": 2, "checkpoint": self.previous()},
            "claim_token": "synthetic-token", "lease_expires_at": None})
        self.assertNotIn("pace", str(task_claim.task["checkpoint"]))
        self.assertEqual(task_claim.task["checkpoint"]["hermes"], {"card_id": "t_synthetic"})

    def test_the_runners_shutdown_checkpoint_does_not_carry_it_on(self) -> None:
        # A claim that reached the runner with the record still in it (built
        # here without the client, which drops it too): the checkpoint the
        # runner writes when the worker is stopped keeps the rest and not the record.
        sent = []
        held = replace(claim(attempt=2), lease_expires_at="2099-01-01T00:00:00Z")
        held.task["checkpoint"] = self.previous()

        class Client:
            worker_pause = None

            def claim(self):
                return held

            def renew(self, *_args):
                return {"status": "running", "lease_expires_at": "2099-01-01T00:00:00Z"}

            def fail(self, *_args, **arguments):
                sent.append(arguments)

        class StoppedBeforeItRead:
            def run(self, *_args):
                worker.request_stop(15)
                return AdapterResult(status="failed", summary="stopped", cleanup_confirmed=True)

        worker = WorkerRunner(Client(), {"hermes": StoppedBeforeItRead()})
        self.assertEqual(worker.run(once=True), 0)
        self.assertEqual(worker.shutdown_diagnostics()["outcome"], "interruption_finalized")
        checkpoint = sent[0]["checkpoint"]
        self.assertNotIn("'pace'", str(checkpoint))
        self.assertNotIn("42", str(checkpoint))
        self.assertEqual(checkpoint["hermes"], {"card_id": "t_synthetic"})
        self.assertEqual(checkpoint["linkedin_collection"], {"attempt": 1, "collected": False, "counters": {"pages": 1}})
        self.assertEqual(checkpoint["worker_shutdown"], {"signal_number": 15, "cleanup_confirmed": True})
        # The claim itself is left as it was handed over.
        self.assertEqual(held.task["checkpoint"], self.previous())

    def test_the_search_stages_do_not_carry_it_on(self) -> None:
        reported = []

        class Stage:
            def __init__(self, result):
                self.result = result

            def run(self, stage_claim, _control):
                reported.append(stage_claim.task.get("checkpoint"))
                return self.result

        control = Control()
        # This attempt's LinkedIn stage read nothing and made no record of its own.
        collection = AdapterResult(status="succeeded", summary="nothing read", cleanup_confirmed=True,
                                   result={"collection": {"pages": 0}})
        adapter = SearchRoutingAdapter("https://compass.example", Stage(
            AdapterResult(status="succeeded", summary="public done", cleanup_confirmed=True)))
        adapter.collector = Stage(collection)
        task_claim = claim(sources=["linkedin", "public"])
        task_claim.task["checkpoint"] = self.previous()

        result = adapter.run(task_claim, control)

        for sent in (control.progress[0]["checkpoint"], reported[-1], result.checkpoint):
            self.assertNotIn("'pace'", str(sent))
            self.assertNotIn("42", str(sent))


if __name__ == "__main__":
    unittest.main()
