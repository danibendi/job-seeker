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
import inspect
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from scripts.compass_worker import browser as browser_module
from scripts.compass_worker import client as client_module
from scripts.compass_worker import linkedin as linkedin_module
from scripts.compass_worker.browser import (
    BrowserDeadline, BrowserError, CloudBrowser, CloudLifecycleUncertain, ConnectionRefused, LinkedInBrowser,
)
from scripts.compass_worker.client import ApiError, TaskClaim, without_reading_record
from scripts.compass_worker.linkedin import SearchRoutingAdapter
from scripts.compass_worker.linkedin_pace import SittingAllowance, fitting_trouble, run_record, trouble_rank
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
    # What the reader's answer to closing its tab says it saw after the last
    # question, and how the last question stands once the browser has closed
    # (None: as the question itself left it).
    closing = None
    closing_response = NOTHING_SEEN
    closing_check = None
    final_check = None
    closing_report = None

    def acknowledge(self):
        self.asked = getattr(self, "asked", 0) + 1
        # The question comes while the browser is still open.
        self.asked_before_closing = not self.exited
        if self.ask_fails:
            raise RuntimeError("Synthetic failure while asking")
        self.final_check = "trouble" if self.late else self.answer
        # What LinkedIn's hosts answered since the reader's answer before this one.
        self.last_response = self.late_response
        return self.late

    def __exit__(self, *args):
        # As the real browser does: what the reader's answer to closing held
        # is kept for the reading before the browser's own ending is decided.
        if self.closing is not None:
            self.closing_report, self.final_check = self.closing, "trouble"
        if self.closing_check is not None:
            self.final_check = self.closing_check
        return super().__exit__(*args)


class AskedBrowser(Asked, ScriptedBrowser):
    pass


class AskedSlowBrowser(Asked, SlowBrowser):
    pass


class TimedBrowser(SlowBrowser):
    """A slow browser that notes when each command ended, and which search it was.

    ``first_searches`` holds the first page of each search by what the search
    asks for (new roles, or the first pass), so a test does not depend on
    which of the two is opened first. ``timeline`` is a list the browser adds
    each page to, for tests that note what else happened in between.
    """

    def __init__(self, *, first_searches=None, timeline=None, **kwargs) -> None:
        super().__init__(**kwargs)
        self.ended: list[tuple[str, str | None, float]] = []
        self.first_searches = dict(first_searches or {})
        self.timeline = timeline

    @staticmethod
    def track_of(op: str, arguments) -> str | None:
        if op != "search":
            return None
        # Each search asks for its own window plus the time since the scan
        # began: a day for new roles, the first pass's length for the first pass.
        asked = int(parse_qs(urlsplit(arguments["url"]).query)["f_TPR"][0][1:])
        began = datetime(2026, 9, 13, 8, tzinfo=timezone.utc)  # The synthetic app's scan_started_at.
        window = asked - (datetime.now(timezone.utc) - began).total_seconds()
        halfway = (FIRST_PASS_LOOKBACK_SECONDS + linkedin_module.LINKEDIN_DAILY_LOOKBACK_SECONDS) / 2
        return "backfill" if window > halfway else "fresh"

    def command(self, op: str, **arguments):
        track = self.track_of(op, arguments)
        page = self.first_searches.pop(track, None)
        if page is not None:
            self.searches.insert(0, page)
        if self.timeline is not None:
            self.timeline.append(("page", track))
        try:
            return super().command(op, **arguments)
        except BaseException:
            if page is not None and self.searches and self.searches[0] is page:
                # The page did not arrive: it is still that search's first.
                self.first_searches[track] = self.searches.pop(0)
            raise
        finally:
            self.ended.append((op, track, self.ticker.now))


class PagesByKind(TimedBrowser):
    """A slow browser whose pages take as long as their kind says: new roles, the first pass, or a job."""

    def __init__(self, *, fresh, backfill, job, **kwargs) -> None:
        super().__init__(page_seconds=[], **kwargs)
        self.seconds = {"fresh": fresh, "backfill": backfill, None: job}

    def command(self, op: str, **arguments):
        self.page_seconds = [self.seconds[self.track_of(op, arguments)]]
        return super().command(op, **arguments)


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
    """The early look never costs the first pass its result page.

    It has at most half the reading's time, and no more than leaves the first
    pass's page its time after the worker's own calls to the app in between.
    When that leaves the look no room for a page, the first pass's page is
    opened first.
    """

    def reading(self, seconds, page_seconds, *, pages=4, jobs=10, new_count=8):
        ticker = Ticker()
        backend = self.backend = self.started_first_pass()
        new, old = ids(100006000, new_count), ids(100006100, 2)
        # The searches are told apart by what they ask for, so each gets its
        # own page whichever is opened first.
        browser = TimedBrowser(
            searches=[*[search_page(ids(100006200 + index * 10, 2), exhausted=False) for index in range(6)]],
            first_searches={"fresh": search_page(new, exhausted=False), "backfill": search_page(old, exhausted=False)},
            details={job_id: detail(job_id) for job_id in [*new, *old, *ids(100006200, 70)]},
            page_seconds=page_seconds, ticker=ticker)
        result = self.run_collector(backend, browser, claim(max_pages=pages, max_details=jobs, max_seconds=seconds),
                                    ticker=ticker)
        return ticker, browser, result

    def test_a_slow_early_look_still_leaves_the_first_pass_its_page(self) -> None:
        # 400 seconds; the early look's page takes 100 seconds and every later page a minute.
        ticker, browser, result = self.reading(400, [100, 60, 60, 60])

        self.assertEqual(result.result["tracks"]["backfill"]["pages"], 1)
        # The first pass's page is the second command: nothing left over was read before it.
        self.assertEqual([(op, track) for op, track, _ in browser.ended][:2], [("search", "fresh"), ("search", "backfill")])
        self.assertLessEqual(ticker.now, 400)

    def test_when_both_may_not_fit_the_first_pass_page_comes_first(self) -> None:
        # Five minutes do not hold the early look, the worker's calls to the
        # app after it and the first pass's page for certain: the first pass's
        # page is opened first, and the look takes half of what is left.
        ticker, browser, result = self.reading(300, [100, 60, 60, 60])

        self.assertEqual([(op, track) for op, track, _ in browser.ended][:2], [("search", "backfill"), ("search", "fresh")])
        self.assertEqual(result.result["tracks"]["backfill"]["pages"], 1)
        self.assertEqual(result.result["tracks"]["fresh"]["pages"], 1)
        # The look's page ended within its half of the 200 seconds left after the first pass's page.
        self.assertLessEqual(browser.ended[1][2], 100 + 200 * linkedin_module.EARLY_LOOK_TIME_SHARE + 0.001)
        self.assertLessEqual(ticker.now, 300)

    def test_a_look_left_exactly_the_time_to_start_a_page_does_not_go_first(self) -> None:
        # What is held back leaves the look exactly the time a result page
        # needs to start. The wait before a page then leaves it less, so a
        # look that went first would open nothing: the first pass's page
        # comes first, and the look still gets its page after it.
        seconds = int(linkedin_module.FIRST_PASS_HOLD_SECONDS + RESULT_PAGE)
        for first in (20, 60, 100):
            with self.subTest(first_page=first):
                _ticker, browser, result = self.reading(seconds, [first, *[20] * 40])
                self.assertEqual((self.pacers[0].start_wait or 0.0), 0.0)
                self.assertEqual([(op, track) for op, track, _ in browser.ended][:2],
                                 [("search", "backfill"), ("search", "fresh")])
                self.assertEqual(result.result["tracks"]["fresh"]["pages"], 1)
                self.assertEqual(result.result["tracks"]["backfill"]["pages"], 1)

    def test_the_first_pass_page_is_opened_once_whichever_comes_first(self) -> None:
        for seconds in (300, 400):
            with self.subTest(seconds=seconds):
                _ticker, browser, result = self.reading(seconds, [20] * 40, pages=4, jobs=4)
                # One page of the first pass while roles are left over, however the reading is ordered.
                self.assertEqual(result.result["tracks"]["backfill"]["pages"], 1)
                self.assertEqual(result.result["tracks"]["fresh"]["pages"], 1)
                self.assertEqual(result.result["collection"]["details"], 4)

    def test_whenever_time_for_a_result_page_is_left_after_the_early_look_the_first_pass_opens_one(self) -> None:
        cases = [(seconds, first, later) for seconds in (120, 150, 200, 300, 338, 339, 340, 420, 600, 900)
                 for first in (20, 60, 100, 140, 190, 400) for later in (20, 60, 100)]
        regimes = set()
        for seconds, first, later in cases:
            with self.subTest(seconds=seconds, first_page=first, later_pages=later):
                ticker, browser, result = self.reading(seconds, [first, *[later] * 40])

                first_pass = [index for index, (op, track, _) in enumerate(browser.ended) if track == "backfill"]
                # The reading's time when the look was planned, which is after
                # the wait a longer reading takes before it opens anything.
                began = self.pacers[0].start_wait or 0.0
                left = seconds - began
                share = min(left * linkedin_module.EARLY_LOOK_TIME_SHARE, left - linkedin_module.FIRST_PASS_HOLD_SECONDS)
                if share > RESULT_PAGE:
                    regimes.add("the look first")
                    look = browser.ended[:first_pass[0]] if first_pass else browser.ended
                    # The early look came first, and its commands all ended within its share.
                    self.assertEqual(browser.ended[0][:2], ("search", "fresh"))
                    for op, _track, ended in look:
                        self.assertLessEqual(ended, began + share + 0.001, (op, ended))
                    # The time held back was there: the first pass opened its
                    # page, straight after the early look.
                    self.assertGreaterEqual(result.result["tracks"]["backfill"]["pages"], 1)
                    self.assertTrue(all(track == "fresh" or op == "details" for op, track, _ in look))
                elif left > RESULT_PAGE:
                    regimes.add("the first pass first")
                    # Both may not fit: the first pass's page is the first thing opened.
                    self.assertEqual(browser.ended[0][:2], ("search", "backfill"))
                    self.assertGreaterEqual(result.result["tracks"]["backfill"]["pages"], 1)
                    opened = browser.ended[0][2]
                    for op, track, ended in browser.ended[1:]:
                        if track == "fresh":
                            # The look then has half of what was left after it.
                            self.assertLessEqual(ended, opened + (seconds - opened) * linkedin_module.EARLY_LOOK_TIME_SHARE
                                                 + 0.001, (op, ended))
                self.assertLessEqual(ticker.now, seconds)
        self.assertEqual(regimes, {"the look first", "the first pass first"})

    def slowed(self, backend, control, ticker, seconds, browser):
        """Every answer of the app now takes this long on the reading's clock, once a page has been opened.

        Each call is noted in the browser's timeline, between the pages.
        """
        answer, progress = backend.call, control.report_progress

        def call(name, **arguments):
            if browser.commands:
                ticker.now += seconds
            browser.timeline.append(("app", name))
            return answer(name, **arguments)

        def report_progress(**value):
            if browser.commands:
                ticker.now += seconds
            browser.timeline.append(("app", "progress"))
            return progress(**value)

        backend.call, control.report_progress = call, report_progress

    def tight(self, *, grant, used, look_page, app_call, first_pass_page=53, job_page=45, waits=None):
        """A reading with part of its time already used, whose app takes its time over every call.

        The first pass's page takes 53 seconds by default: the longest a page
        may take and still be read whole when it starts with only the time a
        result page needs.
        """
        ticker = Ticker()
        ticker.now = float(used)
        backend, control = self.started_first_pass(), Control()
        if waits is not None:
            # As the worker's own client carries it: how long it waits for the app.
            control.client = type("Client", (), {"timeout_seconds": waits})()
        self.backend_calls, self.timeline = backend.calls, []
        new, old = ids(100006500, 4), ids(100006600, 2)
        more = [ids(100006900 + index * 10, 2) for index in range(6)]
        browser = PagesByKind(
            fresh=look_page, backfill=first_pass_page, job=job_page, ticker=ticker, timeline=self.timeline,
            first_searches={"fresh": search_page(new, exhausted=False), "backfill": search_page(old, exhausted=False)},
            searches=[search_page(batch, exhausted=False) for batch in more],
            details={job_id: detail(job_id) for job_id in [*new, *old, *(job_id for batch in more for job_id in batch)]})
        self.slowed(backend, control, ticker, app_call, browser)
        result = self.run_collector(backend, browser, received(claim(max_pages=4, max_details=10, max_seconds=grant), 0.0),
                                    ticker=ticker, control=control)
        return ticker, browser, result

    def test_the_apps_own_calls_do_not_cost_the_first_pass_its_page(self) -> None:
        # The reviewer's numbers: a grant of 300 seconds with 180 left, an
        # early-look page of 84 seconds and app calls of 4 seconds each. Then
        # the same with calls that take as long as a call to the app may.
        for app_call in (0, 4, 12, 30):
            with self.subTest(app_call_seconds=app_call):
                ticker, browser, result = self.tight(grant=300, used=120, look_page=84, app_call=app_call)

                self.assertEqual(result.result["tracks"]["backfill"]["pages"], 1)
                self.assertEqual(browser.ended[0][:2], ("search", "backfill"))
                # The first pass's page was read whole, not cut off at the reading's end.
                receipts = [arguments["track"] for name, arguments in self.backend_calls
                            if name == "record_linkedin_scan_page"]
                self.assertEqual(receipts[:1], ["backfill"])
                self.assertLessEqual(browser.ended[-1][2], 300)

    def test_time_is_held_back_for_the_first_pass_across_the_apps_calls(self) -> None:
        # Readings long enough for the look to come first. Its page ends just
        # inside its share, and every call to the app after it takes as long
        # as a call may: the first pass's page is still opened, and read whole.
        hold = linkedin_module.FIRST_PASS_HOLD_SECONDS
        for grant in (340, 400, 527, 529, 560):
            share = min(grant * linkedin_module.EARLY_LOOK_TIME_SHARE, grant - hold)
            # The longest page that still arrives whole within the look's share.
            longest = min(share, browser_module.COMMAND_SECONDS) - browser_module.DRIVER_HEADROOM_SECONDS - 0.5
            for app_call in (4, 30):
                with self.subTest(grant=grant, app_call_seconds=app_call):
                    ticker, browser, result = self.tight(grant=grant, used=0, look_page=longest, app_call=app_call)

                    searches = [(op, track) for op, track, _ in browser.ended if op == "search"]
                    self.assertEqual(searches[:2], [("search", "fresh"), ("search", "backfill")])
                    self.assertGreaterEqual(result.result["tracks"]["backfill"]["pages"], 1)
                    # Both pages arrived whole and were recorded.
                    receipts = [arguments["track"] for name, arguments in self.backend_calls
                                if name == "record_linkedin_scan_page"]
                    self.assertEqual(receipts[:2], ["fresh", "backfill"])
                    # No page was being read after the reading's time.
                    self.assertLessEqual(browser.ended[-1][2], grant)

    def test_the_time_held_back_covers_every_call_between_the_look_and_the_first_pass(self) -> None:
        # What the worker may send the app between the look's last page and
        # the first pass's page, counted on a real reading: never more calls
        # than the time held back allows for.
        ticker, browser, _result = self.tight(grant=400, used=0, look_page=100, app_call=0)
        look_page = next(index for index, entry in enumerate(self.timeline) if entry == ("page", "fresh"))
        first_pass = next(index for index, entry in enumerate(self.timeline) if entry == ("page", "backfill"))
        between = [entry for entry in self.timeline[look_page + 1:first_pass] if entry[0] == "app"]
        self.assertGreaterEqual(len(between), 4)
        self.assertLessEqual(len(between), linkedin_module.APP_CALLS_BEFORE_FIRST_PASS)
        self.assertEqual(linkedin_module.FIRST_PASS_HOLD_SECONDS,
                         RESULT_PAGE + GAP
                         + linkedin_module.APP_CALLS_BEFORE_FIRST_PASS * linkedin_module.APP_CALL_SECONDS)
        # A call to the app is not waited for longer than that, unless the operator says so.
        waits = inspect.signature(linkedin_module.TaskMcp.__init__).parameters["timeout"].default
        self.assertLessEqual(waits, linkedin_module.APP_CALL_SECONDS)
        self.assertLessEqual(inspect.signature(client_module.CompassClient.__init__).parameters["timeout_seconds"].default,
                             linkedin_module.APP_CALL_SECONDS)

    def test_a_worker_that_waits_longer_for_the_app_holds_more_time_back(self) -> None:
        # The operator let the worker wait two minutes for the app. A reading
        # that would otherwise look for new roles first now opens the first
        # pass's page first: its page would not be certain after the look.
        for waits, first in ((None, "fresh"), (30, "fresh"), (120, "backfill")):
            with self.subTest(waits=waits):
                _ticker, browser, result = self.tight(grant=500, used=0, look_page=20, app_call=0, waits=waits)
                self.assertEqual(browser.ended[0][:2], ("search", first))
                self.assertGreaterEqual(result.result["tracks"]["backfill"]["pages"], 1)
        # With two-minute calls the same reading keeps its first pass's page,
        # which the usual amount held back would not have been enough for.
        _ticker, browser, result = self.tight(grant=500, used=0, look_page=20, app_call=120, waits=120)
        self.assertEqual(browser.ended[0][:2], ("search", "backfill"))
        receipts = [arguments["track"] for name, arguments in self.backend_calls if name == "record_linkedin_scan_page"]
        self.assertEqual(receipts[:1], ["backfill"])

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
        # Eight minutes: long enough for the early look to come first.
        result = self.run_collector(backend, browser, claim(max_pages=2, max_details=jobs, max_seconds=480))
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
                self.assertEqual(record["finalCheck"], "trouble" if stop in ("source_backoff", "authentication_required") else "clear")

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

    def test_a_check_after_a_refusal_is_told_as_well_and_decides(self) -> None:
        backend = SyntheticScanBackend()
        browser = self.page(responses=[{**OK, "status": 429}])
        # The reader then reports a check as well. The check is the worse of
        # the two: the app is told about it too, and the reading ends on it.
        browser.late = LATE_CHECK
        result = self.run_collector(backend, browser)

        self.assertEqual([(stop["track"], stop["reason"], stop.get("trouble")) for stop in self.stop_calls(backend)],
                         [("fresh", "source_backoff", "refused"),
                          ("fresh", "authentication_required", "challenge"),
                          ("backfill", "authentication_required", "challenge")])
        record = result.result["pace"]
        self.assertEqual((record["stopReason"], record["trouble"], record["earlierTrouble"]),
                         ("authentication_required", "challenge", "refused"))
        # Counted once: the last answer repeats what the page's own answer said.
        self.assertEqual(record["responses"]["refused"], 1)
        self.assertEqual(record["finalCheck"], "trouble")
        # The owner is needed, as after any check.
        self.assertEqual(result.status, "waiting_for_user")
        self.assertEqual(result.result["block_reason"], "authentication_required")
        kept = result.checkpoint["linkedin_collection_result"]["pace"]
        self.assertEqual((kept["stopReason"], kept["trouble"], kept["earlierTrouble"]),
                         ("authentication_required", "challenge", "refused"))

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


SIGNED_OUT = {"authenticated": False, "challenge": False, "identities": [], "pathname": "/jobs/search/"}
OTHER_ACCOUNT = {"authenticated": True, "challenge": False, "identities": ["Different Person"]}
SLOW = {**OK, "commitMs": 12_500}
# The reader's answer when a refusal and a check came with the same page.
REFUSED_AND_CHECKED = {**LATE_CHECK, "refused": True}
LATE_SIGN_OUT = {"signInStop": True, "kind": "signed_out",
                 "auth": {"authenticated": False, "challenge": False, "identities": [], "linkedin": True,
                          "pathname": "/jobs/search/"},
                 "items": [], "exhausted": False, "fullyLoaded": False, "stopReason": "authentication_required"}
LATE_OTHER_ACCOUNT = {**LATE_SIGN_OUT, "kind": "different_account"}


class WorstTroubleTest(Sitting):
    """The worst trouble a reading meets decides how it ends, whenever each one is seen.

    Worst first: a check or another account, a sign-out, a refusal, slow or
    failing answers. The app is told at once of the first trouble and of each
    worse one after it; a milder or equal one later changes and sends nothing.
    """

    def told(self, backend):
        return [(stop["track"], stop["reason"], stop.get("trouble")) for name, stop in backend.calls
                if name == "record_linkedin_scan_stop"]

    def reading(self, *, responses=(), auth=AUTHENTICATED, late=None, late_response=NOTHING_SEEN, closing=None,
                closing_response=NOTHING_SEEN, backend=None, browser_class=AskedBrowser, **kwargs):
        backend = backend or SyntheticScanBackend()
        new = ids(100009500, 6)
        browser = browser_class(searches=[search_page(new, auth=auth)],
                                details={job_id: detail(job_id) for job_id in new}, responses=list(responses), **kwargs)
        browser.late, browser.late_response = late, late_response
        browser.closing, browser.closing_response = closing, closing_response
        return backend, browser, self.run_collector(backend, browser)

    def ending(self, result):
        record = result.result["pace"]
        return record["stopReason"], record["trouble"], record.get("earlierTrouble")

    CHECK_TOLD = [("fresh", "authentication_required", "challenge"), ("backfill", "authentication_required", "challenge")]
    REFUSAL_TOLD = [("fresh", "source_backoff", "refused")]

    def test_a_refusal_and_a_check_in_one_answer_are_both_told_and_the_check_decides(self) -> None:
        # While reading: the page's own answer names both.
        backend = SyntheticScanBackend()
        browser = AskedBrowser(searches=[{**REFUSED_AND_CHECKED}], responses=[{**OK, "status": 999}])
        result = self.run_collector(backend, browser)
        self.assertEqual(self.told(backend), [*self.REFUSAL_TOLD, *self.CHECK_TOLD])
        self.assertEqual(self.ending(result), ("authentication_required", "challenge", "refused"))
        self.assertEqual(result.status, "waiting_for_user")
        self.assertEqual(len(browser.commands), 1)
        # At the last question, and in the answer to closing the tab.
        for moment in ("late", "closing"):
            with self.subTest(moment=moment):
                backend, _browser, result = self.reading(**{moment: REFUSED_AND_CHECKED,
                                                            f"{moment}_response": LATE_REFUSAL_RESPONSE})
                self.assertEqual(self.told(backend), [*self.REFUSAL_TOLD, *self.CHECK_TOLD])
                self.assertEqual(self.ending(result), ("authentication_required", "challenge", "refused"))
                self.assertEqual(result.result["pace"]["responses"]["refused"], 1)
                self.assertEqual(result.result["pace"]["finalCheck"], "trouble")
                self.assertEqual(result.status, "waiting_for_user")

    def test_a_sign_out_or_another_account_named_with_a_refusal_is_never_dropped(self) -> None:
        # The reader's own word for a sign-in stop counts whatever the page's
        # account evidence says: a refusal in the same answer does not hide a
        # sign-out or another account, which show no check.
        stops = {"a sign-out": ({**LATE_SIGN_OUT, "refused": True}, "signed_out"),
                 "another account": ({**LATE_OTHER_ACCOUNT, "refused": True,
                                      "auth": {**OTHER_ACCOUNT, "linkedin": True}}, "different_account")}
        for name, (answer, word) in stops.items():
            told = [*self.REFUSAL_TOLD, ("fresh", "authentication_required", word),
                    ("backfill", "authentication_required", word)]
            with self.subTest(moment="while reading", stop=name):
                backend = SyntheticScanBackend()
                browser = AskedBrowser(searches=[{**answer}], responses=[{**OK, "status": 429}])
                result = self.run_collector(backend, browser)
                self.assertEqual(self.told(backend), told)
                self.assertEqual(self.ending(result), ("authentication_required", word, "refused"))
                self.assertEqual(result.status, "waiting_for_user")
                self.assertEqual(len(browser.commands), 1)
            for moment in ("late", "closing"):
                with self.subTest(moment=moment, stop=name):
                    backend, _browser, result = self.reading(**{moment: answer,
                                                                f"{moment}_response": LATE_REFUSAL_RESPONSE})
                    self.assertEqual(self.told(backend), told)
                    self.assertEqual(self.ending(result), ("authentication_required", word, "refused"))
                    self.assertEqual(result.result["pace"]["finalCheck"], "trouble")
                    self.assertEqual(result.status, "waiting_for_user")

    def test_an_ending_answer_that_names_no_trouble_the_worker_knows_is_taken_for_a_check(self) -> None:
        # The reader answers the last question, or closing, with a page only
        # when it saw trouble. One that names neither a refusal nor an account
        # problem still needs the owner: it is never read as "nothing seen".
        unnamed = {"auth": AUTHENTICATED, "items": [], "exhausted": False, "fullyLoaded": False}
        for moment in ("late", "closing"):
            with self.subTest(moment=moment):
                backend, _browser, result = self.reading(**{moment: unnamed})
                self.assertEqual(self.told(backend), self.CHECK_TOLD)
                self.assertEqual(self.ending(result), ("authentication_required", "challenge", None))
                self.assertEqual(result.result["pace"]["finalCheck"], "trouble")
                self.assertEqual(result.status, "waiting_for_user")

    def test_the_readers_own_stop_is_never_dropped_for_a_refusal_that_came_first(self) -> None:
        # A refusal while reading; the sign-in stop comes at each later moment in turn.
        stops = {"a check": (LATE_CHECK, "challenge"), "a sign-out": (LATE_SIGN_OUT, "signed_out"),
                 "another account": (LATE_OTHER_ACCOUNT, "different_account")}
        for moment in ("late", "closing"):
            for name, (answer, word) in stops.items():
                with self.subTest(moment=moment, stop=name):
                    backend, _browser, result = self.reading(responses=[{**OK, "status": 429}], **{moment: answer})
                    self.assertEqual(self.told(backend), [
                        *self.REFUSAL_TOLD, ("fresh", "authentication_required", word),
                        ("backfill", "authentication_required", word)])
                    self.assertEqual(self.ending(result), ("authentication_required", word, "refused"))
                    self.assertEqual(result.status, "waiting_for_user")
                    self.assertEqual(result.result["block_reason"], "authentication_required")
                    self.assertEqual(result.result["pace"]["finalCheck"], "trouble")

    def test_later_refusal_is_kept_and_told_once_without_softening_worse_trouble(self) -> None:
        cases = {
            "a refusal after a check": (dict(auth=CHECK, late=LATE_REFUSAL, late_response=LATE_REFUSAL_RESPONSE),
                                        [*self.CHECK_TOLD, *self.REFUSAL_TOLD], ("authentication_required", "challenge", "refused")),
            "a refusal while closing after a check": (
                dict(auth=CHECK, closing=LATE_REFUSAL, closing_response=LATE_REFUSAL_RESPONSE),
                [*self.CHECK_TOLD, *self.REFUSAL_TOLD], ("authentication_required", "challenge", "refused")),
            "a second check after a check": (dict(auth=CHECK, late=LATE_CHECK, closing=LATE_CHECK),
                                             self.CHECK_TOLD, ("authentication_required", "challenge", None)),
            "another account after a check": (dict(auth=CHECK, late=LATE_OTHER_ACCOUNT),
                                              self.CHECK_TOLD, ("authentication_required", "challenge", None)),
            "a sign-out after a check": (dict(auth=CHECK, late=LATE_SIGN_OUT),
                                         self.CHECK_TOLD, ("authentication_required", "challenge", None)),
            "a second refusal after a refusal": (
                dict(responses=[{**OK, "status": 429}], late=LATE_REFUSAL, late_response=LATE_REFUSAL_RESPONSE,
                     closing=LATE_REFUSAL, closing_response=LATE_REFUSAL_RESPONSE),
                self.REFUSAL_TOLD, ("source_backoff", "refused", None)),
            "a refusal after a sign-out": (dict(auth=SIGNED_OUT, late=LATE_REFUSAL, late_response=LATE_REFUSAL_RESPONSE),
                                           [("fresh", "authentication_required", "signed_out"),
                                            ("backfill", "authentication_required", "signed_out"), *self.REFUSAL_TOLD],
                                           ("authentication_required", "signed_out", "refused")),
        }
        for name, (arguments, told, ending) in cases.items():
            with self.subTest(case=name):
                backend, _browser, result = self.reading(**arguments)
                self.assertEqual(self.told(backend), told)
                self.assertEqual(self.ending(result), ending)
                self.assertEqual("earlierTrouble" in result.result["pace"], ending[2] is not None)

    def test_each_worse_trouble_is_told_once_as_it_is_seen(self) -> None:
        # Slow answers end the reading; then the reader reports a refusal at
        # the last question, and a check while its tab closes.
        backend, _browser, result = self.reading(
            responses=[SLOW, SLOW], late=LATE_REFUSAL, late_response=LATE_REFUSAL_RESPONSE, closing=LATE_CHECK)
        self.assertEqual(self.told(backend), [
            ("fresh", "source_backoff", "slow"), *self.REFUSAL_TOLD, *self.CHECK_TOLD])
        # The refusal is the word kept beside the check: it has a consequence of its own.
        self.assertEqual(self.ending(result), ("authentication_required", "challenge", "refused"))
        self.assertEqual(result.result["pace"]["responses"]["slow"], 2)
        self.assertEqual(result.result["pace"]["responses"]["refused"], 1)

        # Without a refusal among them the first word is kept.
        backend, _browser, result = self.reading(responses=[SLOW, SLOW], closing=LATE_SIGN_OUT)
        self.assertEqual(self.ending(result), ("authentication_required", "signed_out", "slow"))
        backend, _browser, result = self.reading(responses=[SLOW, SLOW], late=LATE_REFUSAL,
                                                 late_response=LATE_REFUSAL_RESPONSE)
        self.assertEqual(self.ending(result), ("source_backoff", "refused", "slow"))
        self.assertEqual(self.told(backend), [("fresh", "source_backoff", "slow"), *self.REFUSAL_TOLD])
        self.assertEqual(result.status, "succeeded")

    def test_a_check_after_a_sign_out_is_told_as_the_app_ranks_it(self) -> None:
        # The app takes a check for worse than a sign-out (a longer rest), so it is told.
        backend, _browser, result = self.reading(auth=SIGNED_OUT, late=LATE_CHECK)
        self.assertEqual(self.told(backend), [
            ("fresh", "authentication_required", "signed_out"), ("backfill", "authentication_required", "signed_out"),
            *self.CHECK_TOLD])
        self.assertEqual(self.ending(result), ("authentication_required", "challenge", "signed_out"))

    def test_the_final_record_carries_both_when_no_stop_call_got_through(self) -> None:
        backend = SyntheticScanBackend()
        original = backend.call

        def call(tool, **sent):
            if tool == "record_linkedin_scan_stop":
                raise ApiError("Synthetic outage", retryable=True)
            return original(tool, **sent)

        backend.call = call
        _backend, _browser, result = self.reading(backend=backend, responses=[{**OK, "status": 429}], late=LATE_CHECK)
        self.assertEqual(self.told(backend), [])
        self.assertEqual(self.ending(result), ("authentication_required", "challenge", "refused"))
        self.assertFalse(result.result["gap_recorded"])
        kept = result.checkpoint["linkedin_collection_result"]["pace"]
        self.assertEqual((kept["stopReason"], kept["trouble"], kept["earlierTrouble"]),
                         ("authentication_required", "challenge", "refused"))

    def test_the_rank_is_the_apps(self) -> None:
        ranks = {word: trouble_rank(word) for word in
                 ("challenge", "different_account", "signed_out", "refused", "slow", "errors", None, "other")}
        self.assertEqual(ranks, {"challenge": 4, "different_account": 4, "signed_out": 3, "refused": 2,
                                 "slow": 1, "errors": 1, None: 0, "other": 0})

    def test_the_earlier_word_is_one_of_the_six_and_never_the_ending_itself(self) -> None:
        def record(trouble, earlier):
            stop = "authentication_required" if trouble in ("challenge", "different_account", "signed_out") else (
                "source_backoff" if trouble else "finished")
            return run_record(allowance=SittingAllowance(), counters={}, jobs_from_list=0, jobs_by_address=0,
                              seconds=1.0, pacer=None, guard=None, browser=None, stop_reason=stop, trouble=trouble,
                              browser_opened=True, browser_closed=True, final_check="trouble",
                              earlier_trouble=earlier)

        self.assertEqual(record("challenge", "refused")["earlierTrouble"], "refused")
        self.assertEqual(record("refused", "slow")["earlierTrouble"], "slow")
        for trouble, earlier in (("challenge", "challenge"), ("challenge", None), ("challenge", "nonsense"),
                                 ("challenge", 3), ("challenge", ["refused"]), (None, None)):
            with self.subTest(trouble=trouble, earlier=earlier):
                self.assertNotIn("earlierTrouble", record(trouble, earlier))
        # A word is never dropped: the app takes the worse of the two for the ending.
        self.assertEqual(record(None, "refused")["earlierTrouble"], "refused")


class TroubleWhileClosingTest(Sitting):
    """The reader goes on noticing trouble until its tab is confirmed closed, and the record says how that ended."""

    def reading(self, **attributes):
        backend = SyntheticScanBackend()
        new = ids(100009600, 2)
        browser = AskedBrowser(searches=[search_page(new)], details={job_id: detail(job_id) for job_id in new})
        for name, value in attributes.items():
            setattr(browser, name, value)
        return backend, browser, self.run_collector(backend, browser)

    def stops(self, backend):
        return [(stop["track"], stop["reason"], stop.get("trouble")) for name, stop in backend.calls
                if name == "record_linkedin_scan_stop"]

    def test_a_refusal_first_seen_while_the_tab_closed_is_told_and_recorded(self) -> None:
        backend, browser, result = self.reading(closing=LATE_REFUSAL, closing_response=LATE_REFUSAL_RESPONSE)
        # The last question itself was answered and showed nothing.
        self.assertEqual(browser.asked, 1)
        self.assertEqual(self.stops(backend), [("fresh", "source_backoff", "refused")])
        record = result.result["pace"]
        self.assertEqual((record["stopReason"], record["trouble"]), ("source_backoff", "refused"))
        self.assertEqual(record["finalCheck"], "trouble")
        self.assertEqual(record["responses"]["refused"], 1)
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, True))
        self.assertTrue(result.result["provider_blocked"])
        self.assertEqual(result.result["block_reason"], "source_backoff")
        # What was read before it is kept.
        self.assertEqual(result.result["collection"]["details"], 2)

    def test_a_check_first_seen_while_the_tab_closed_needs_the_owner(self) -> None:
        backend, _browser, result = self.reading(closing=LATE_CHECK)
        self.assertEqual(self.stops(backend), [("fresh", "authentication_required", "challenge"),
                                               ("backfill", "authentication_required", "challenge")])
        record = result.result["pace"]
        self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                         ("authentication_required", "challenge", "trouble"))
        self.assertEqual(result.status, "waiting_for_user")

    def test_a_last_question_that_was_clear_does_not_stay_clear_when_the_closing_look_got_no_answer(self) -> None:
        for after in ("unanswered", "reader_gone"):
            with self.subTest(after=after):
                _backend, _browser, result = self.reading(closing_check=after)
                record = result.result["pace"]
                self.assertEqual(record["stopReason"], "finished")
                self.assertIsNone(record["trouble"])
                self.assertEqual(record["finalCheck"], after)

    def test_server_errors_that_arrived_at_the_very_end_are_counted(self) -> None:
        # One alone is counted and changes nothing, as during the reading.
        for moment in ("late_response", "closing_response"):
            with self.subTest(one_error=moment):
                backend, _browser, result = self.reading(**{moment: {**NOTHING_SEEN, "serverErrors": 1}})
                record = result.result["pace"]
                self.assertEqual(record["responses"]["errors"], 1)
                self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                                 ("finished", None, "clear"))
                self.assertEqual(self.stops(backend), [])
        # Two end the reading on them whenever they came: at the last
        # question, while the tab closed, or one at each.
        cases = {"while closing": dict(closing_response={**NOTHING_SEEN, "serverErrors": 2}),
                 "at the last question": dict(late_response={**NOTHING_SEEN, "serverErrors": 2}),
                 "one at each": dict(late_response={**NOTHING_SEEN, "serverErrors": 1},
                                     closing_response={**NOTHING_SEEN, "serverErrors": 1})}
        for name, attributes in cases.items():
            with self.subTest(moment=name):
                backend, _browser, result = self.reading(**attributes)
                record = result.result["pace"]
                self.assertEqual(record["responses"]["errors"], 2)
                self.assertEqual(self.stops(backend), [("fresh", "source_backoff", "errors")])
                self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                                 ("source_backoff", "errors", "trouble"))
                # Nothing is asked of the owner, and nothing is retried.
                self.assertEqual(result.status, "succeeded")
                self.assertFalse(result.result["resume_required"])

    def test_trouble_while_closing_followed_by_a_browser_that_did_not_close_stays_the_trouble(self) -> None:
        class Unclosed(Asked, UnclosedBrowser):
            pass

        backend = SyntheticScanBackend()
        new = ids(100009700, 1)
        browser = Unclosed(CloudLifecycleUncertain(UNCONFIRMED, "browser-synthetic-10"),
                           searches=[search_page(new)], details={new[0]: detail(new[0])})
        browser.closing = LATE_CHECK
        result = self.run_collector(backend, browser)

        record = result.result["pace"]
        self.assertEqual((record["stopReason"], record["trouble"]), ("authentication_required", "challenge"))
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, False))
        self.assertEqual(record["finalCheck"], "trouble")
        self.assertFalse(result.cleanup_confirmed)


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
