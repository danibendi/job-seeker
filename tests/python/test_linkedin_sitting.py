"""One paced LinkedIn sitting: what it reads first, where it stops, what it records.

Everything is synthetic: an injected app, a scripted browser, a clock and waits
that tests move by hand. No network, no account and no page content.
"""
from __future__ import annotations

import itertools
import json
from urllib.parse import parse_qs, urlsplit
import unittest
from unittest.mock import MagicMock, patch

from scripts.compass_worker import browser as browser_module
from scripts.compass_worker import linkedin as linkedin_module
from scripts.compass_worker.browser import (
    BrowserDeadline, BrowserError, CloudLifecycleUncertain, ConnectionRefused, LinkedInBrowser,
)
from scripts.compass_worker.client import ApiError
from tests.python.test_linkedin_collector import (
    AUTHENTICATED, EXPECTED_NAME, FIRST_PASS_LOOKBACK_SECONDS, CollectorHarness, Control, ScriptedBrowser,
    SyntheticScanBackend, Ticker, claim, detail, search_page,
)

OK = {"status": 200, "commitMs": 400, "complete": True, "refused": 0, "serverErrors": 0}


def ids(first: int, count: int) -> list[str]:
    return [str(first + index) for index in range(count)]


def lookback(command) -> int:
    return int(parse_qs(urlsplit(command[1]["url"]).query)["f_TPR"][0][1:])


class Sitting(CollectorHarness, unittest.TestCase):
    def started_first_pass(self, *, pages_done=2):
        """An app whose first pass has already read some pages in an earlier sitting."""
        backend = SyntheticScanBackend()
        backend.backfill_exhausted = False
        plan = linkedin_module.lane_plan(backend.call("get_task_context")["effectivePolicy"], "p" * 64)
        backend.call("get_linkedin_scan_state", track="backfill", **plan)
        backend.states["backfill"]["lanes"][0]["next_page"] = pages_done + 1
        backend.calls.clear()
        return backend

    def stops(self, backend):
        """Why the app was told reading stopped. A stop that ends the sitting is recorded once per track."""
        return {arguments["reason"] for name, arguments in backend.calls if name == "record_linkedin_scan_stop"}

    def last_stop(self, backend):
        return [arguments["reason"] for name, arguments in backend.calls if name == "record_linkedin_scan_stop"][-1]


class ReadingOrderTest(Sitting):
    def test_a_started_first_pass_begins_each_sitting_with_a_look_for_new_roles(self) -> None:
        backend = self.started_first_pass()
        new, old = ids(100000300, 3), ids(100000200, 3)
        browser = ScriptedBrowser(
            searches=[search_page(new), search_page(old, exhausted=False)],
            details={job_id: detail(job_id) for job_id in [*new, *old]})

        # Eight minutes: long enough for the early look to come first. (A
        # shorter reading opens the first pass's page first; see below.)
        result = self.run_collector(backend, browser, claim(max_pages=4, max_details=4, max_seconds=480))

        searches = [command for command in browser.commands if command[0] == "search"]
        # The first page is the daily look, the second the first pass: the same
        # search, one asking for a day's postings and the other for the first
        # pass's own length (fourteen days in this synthetic app).
        self.assertAlmostEqual(
            lookback(searches[1]) - lookback(searches[0]),
            FIRST_PASS_LOOKBACK_SECONDS - linkedin_module.LINKEDIN_DAILY_LOOKBACK_SECONDS,
            delta=5)
        receipts = [arguments["track"] for name, arguments in backend.calls if name == "record_linkedin_scan_page"]
        self.assertEqual(receipts, ["fresh", "backfill"])
        self.assertEqual(result.result["tracks"], {"fresh": {"pages": 1, "details": 2},
                                                   "backfill": {"pages": 1, "details": 2}})
        # The early look has half the job pages (2 of 4). Then the first pass
        # opens its result page, before anything left over is read. The new
        # role the early look left is read next, before any older one, and
        # then the newest role of the first pass's page.
        reads = [arguments["jobId"] for op, arguments in browser.commands if op == "details"]
        self.assertEqual(reads, [new[0], new[1], new[2], old[2]])
        self.assertEqual([command[0] for command in browser.commands],
                         ["search", "details", "details", "search", "details", "details"])
        # The sitting still belongs to the first pass, which is not finished.
        self.assertEqual(result.result["active_phase"], "bootstrap_30d")
        self.assertEqual(result.result["pace"]["stopReason"], "job_allowance")
        self.assertEqual(result.result["pace"]["left"], {"jobPages": 2, "searches": 1})

    def test_a_short_sitting_opens_the_first_pass_page_before_the_look_for_new_roles(self) -> None:
        # Five minutes may not hold the look, what the worker tells the app
        # after it, and the first pass's page. The first pass's page is opened
        # first; the look still gets its half of the job pages afterwards.
        backend = self.started_first_pass()
        new, old = ids(100000300, 3), ids(100000200, 3)
        browser = ScriptedBrowser(
            searches=[search_page(old, exhausted=False), search_page(new)],
            details={job_id: detail(job_id) for job_id in [*new, *old]})

        result = self.run_collector(backend, browser, claim(max_pages=4, max_details=4, max_seconds=300))

        searches = [command for command in browser.commands if command[0] == "search"]
        self.assertAlmostEqual(
            lookback(searches[0]) - lookback(searches[1]),
            FIRST_PASS_LOOKBACK_SECONDS - linkedin_module.LINKEDIN_DAILY_LOOKBACK_SECONDS,
            delta=5)
        receipts = [arguments["track"] for name, arguments in backend.calls if name == "record_linkedin_scan_page"]
        self.assertEqual(receipts, ["backfill", "fresh"])
        self.assertEqual(result.result["tracks"], {"fresh": {"pages": 1, "details": 2},
                                                   "backfill": {"pages": 1, "details": 2}})
        # No role of the first pass's page is read before the look: the two
        # result pages come first, then the look's half of the job pages (the
        # newest roles, from the list on screen), then what is left, newest first.
        self.assertEqual([command[0] for command in browser.commands],
                         ["search", "search", "details", "details", "details", "details"])
        reads = [arguments["jobId"] for op, arguments in browser.commands if op == "details"]
        self.assertEqual(reads, [new[0], new[1], new[2], old[2]])
        self.assertEqual(result.result["active_phase"], "bootstrap_30d")
        self.assertEqual(result.result["pace"]["stopReason"], "job_allowance")
        self.assertEqual(result.result["pace"]["left"], {"jobPages": 2, "searches": 1})

    def test_trouble_in_the_early_look_is_recorded_against_new_roles(self) -> None:
        # The first pass is the sitting's own track, but the refusal came on
        # the look for new roles: that is the track it stops.
        backend = self.started_first_pass()
        new, old = ids(100000300, 3), ids(100000200, 3)
        browser = ScriptedBrowser(
            searches=[search_page(new), search_page(old, exhausted=False)],
            details={job_id: detail(job_id) for job_id in [*new, *old]},
            responses=[{**OK, "status": 429}])

        result = self.run_collector(backend, browser, claim(max_pages=4, max_details=4, max_seconds=480))

        self.assertEqual(result.result["block_reason"], "source_backoff")
        self.assertEqual([command[0] for command in browser.commands], ["search"])
        self.assertEqual([(call["track"], call["reason"]) for name, call in backend.calls if name == "record_linkedin_scan_stop"],
                         [("fresh", "source_backoff")])
        # The sitting still belongs to the first pass.
        self.assertEqual(result.result["active_phase"], "bootstrap_30d")

    def test_the_very_first_sitting_takes_no_early_look(self) -> None:
        backend = SyntheticScanBackend()
        backend.backfill_exhausted = False
        old = ids(100000400, 2)
        browser = ScriptedBrowser(searches=[search_page(old)], details={job_id: detail(job_id) for job_id in old})

        result = self.run_collector(backend, browser, claim(max_pages=4, max_details=4))

        self.assertNotIn("fresh", backend.states)
        self.assertEqual(result.result["tracks"]["fresh"], {"pages": 0, "details": 0})
        self.assertEqual(result.result["tracks"]["backfill"], {"pages": 1, "details": 2})

    def test_a_listing_only_budget_takes_no_early_look(self) -> None:
        backend = self.started_first_pass()
        browser = ScriptedBrowser(searches=[search_page(ids(100000410, 2))])

        self.run_collector(backend, browser, claim(max_pages=1, max_details=0))

        self.assertNotIn("fresh", backend.states)

    def test_an_app_that_wants_the_first_pass_finished_first_is_respected(self) -> None:
        backend = self.started_first_pass()
        original = backend.call

        def call(name, **arguments):
            if name == "get_linkedin_scan_state" and arguments.get("track") == "fresh":
                raise ApiError("Task MCP tool get_linkedin_scan_state failed")
            return original(name, **arguments)

        backend.call = call
        old = ids(100000420, 1)
        browser = ScriptedBrowser(searches=[search_page(old)], details={old[0]: detail(old[0])})

        result = self.run_collector(backend, browser, claim(max_pages=4, max_details=4))

        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.result["tracks"]["fresh"], {"pages": 0, "details": 0})
        self.assertEqual(result.result["tracks"]["backfill"], {"pages": 1, "details": 1})

    def test_an_app_that_cannot_be_reached_is_not_mistaken_for_an_older_app(self) -> None:
        backend = self.started_first_pass()
        original = backend.call

        def call(name, **arguments):
            if name == "get_linkedin_scan_state" and arguments.get("track") == "fresh":
                raise ApiError("Task MCP returned HTTP 503", status=503, retryable=True)
            return original(name, **arguments)

        backend.call = call
        browser = ScriptedBrowser()

        result = self.run_collector(backend, browser, claim(max_pages=4, max_details=4))

        self.assertEqual(result.status, "failed")
        self.assertTrue(result.retryable)
        self.assertEqual(browser.commands, [])
        self.assertTrue(browser.exited)

    def test_the_first_pass_opens_no_further_result_page_once_the_job_pages_are_used(self) -> None:
        backend = SyntheticScanBackend()
        backend.backfill_exhausted = False
        first, second = ids(100000500, 3), ids(100000510, 3)
        browser = ScriptedBrowser(
            searches=[search_page(first, exhausted=False), search_page(second, exhausted=False)],
            details={job_id: detail(job_id) for job_id in [*first, *second]})

        result = self.run_collector(backend, browser, claim(max_pages=5, max_details=3))

        self.assertEqual([command[0] for command in browser.commands], ["search", "details", "details", "details"])
        self.assertEqual(len(browser.searches), 1)
        self.assertEqual(result.result["pace"]["stopReason"], "job_allowance")
        self.assertEqual(result.result["pace"]["left"], {"jobPages": 0, "searches": 1})
        self.assertTrue(result.result["resume_required"])

    def test_a_page_of_new_roles_is_read_from_its_list_top_down(self) -> None:
        backend = SyntheticScanBackend()
        new = ids(100000600, 3)
        opened = {job_id: {**detail(job_id), "fromList": "opened"} for job_id in new[:2]}
        opened[new[2]] = {**detail(new[2]), "fromList": "not_in_list"}
        browser = ScriptedBrowser(searches=[search_page(new)], details=opened)

        result = self.run_collector(backend, browser)

        self.assertEqual([arguments.get("jobId") for op, arguments in browser.commands if op == "details"], new)
        self.assertEqual(result.result["pace"]["jobsFromList"], 2)
        self.assertEqual(result.result["pace"]["jobsByAddress"], 1)


class AllowanceTest(Sitting):
    def test_job_pages_never_exceed_the_sitting_allowance_or_the_worker_limit(self) -> None:
        for pace, budget, expected in ((None, 30, 20), ({"maxJobPages": 30}, 30, 30), ({"maxJobPages": 900}, 900, 30),
                                       ({"maxJobPages": 5}, 30, 5), ({"maxJobPages": 30}, 7, 7)):
            with self.subTest(pace=pace, budget=budget):
                backend = SyntheticScanBackend()
                new = ids(100000700, 40)
                backend.older_pending = list(new)
                browser = ScriptedBrowser(searches=[search_page([])],
                                          details={job_id: detail(job_id) for job_id in new})

                result = self.run_collector(backend, browser, claim(max_details=budget, pace=pace))

                self.assertEqual(result.result["collection"]["details"], expected)
                self.assertEqual(result.result["pace"]["jobPages"], expected)
                self.assertEqual(result.result["pace"]["allowance"]["jobPages"], expected)
                self.assertEqual(result.result["pace"]["left"]["jobPages"], 40 - expected)

    def test_time_never_exceeds_the_sitting_allowance_or_the_worker_limit(self) -> None:
        for pace, budget, expected in ((None, 9000, 1800), ({"maxSeconds": 2700}, 9000, 2700),
                                       ({"maxSeconds": 99999}, 9000, 2700), ({"maxSeconds": 900}, 9000, 900),
                                       ({"maxSeconds": 2700}, 600, 600)):
            with self.subTest(pace=pace, budget=budget):
                browser = ScriptedBrowser(searches=[search_page([])])
                result = self.run_collector(SyntheticScanBackend(), browser, claim(max_seconds=budget, pace=pace))
                self.assertEqual(result.result["pace"]["allowance"]["seconds"], expected)
                # The hosted browser is asked for the sitting plus a few minutes, an hour at most.
                self.assertEqual(browser.factory_calls[0]["minutes"], min(60, -(-expected // 60) + 4))

    def test_no_page_is_started_without_the_time_to_read_it(self) -> None:
        ticker = Ticker()
        backend = SyntheticScanBackend()
        backend.backfill_exhausted = False
        browser = ScriptedBrowser(
            searches=[search_page(ids(100000800 + index, 1), exhausted=False) for index in range(9)],
            seconds_per_page=60, ticker=ticker)

        result = self.run_collector(backend, browser, claim(max_pages=9, max_details=0, max_seconds=300), ticker=ticker)

        # Four pages of a minute each and the waits between them leave under
        # 75 seconds of the five minutes: the fifth page is not started.
        self.assertEqual(result.result["collection"]["pages"], 4)
        self.assertLess(ticker.now, 300)
        self.assertIn("time_budget", self.stops(backend))
        self.assertEqual(result.result["pace"]["stopReason"], "time_allowance")
        self.assertEqual(result.result["pace"]["gaps"]["count"], 3)
        self.assertTrue(result.result["resume_required"])

    def test_a_job_page_near_the_end_is_told_how_long_it_may_be_read(self) -> None:
        ticker = Ticker()
        backend = SyntheticScanBackend()
        new = ids(100000900, 6)
        browser = ScriptedBrowser(searches=[search_page(new)], details={job_id: detail(job_id) for job_id in new},
                                  seconds_per_page=50, ticker=ticker)

        result = self.run_collector(backend, browser, claim(max_seconds=300), ticker=ticker)

        details = [arguments for op, arguments in browser.commands if op == "details"]
        self.assertNotIn("readBudgetMs", details[0])
        limited = [arguments["readBudgetMs"] for arguments in details if "readBudgetMs" in arguments]
        self.assertTrue(limited)
        self.assertTrue(all(3_200 <= value <= 155_000 for value in limited))
        self.assertEqual(limited, sorted(limited, reverse=True))
        # Never a job page with under 45 seconds left.
        self.assertLess(len(details), len(new))
        self.assertLessEqual(ticker.now, 300)
        self.assertEqual(result.result["pace"]["stopReason"], "time_allowance")

    def test_the_sitting_rests_between_pages_and_the_rests_are_uneven(self) -> None:
        ticker = Ticker()
        backend = SyntheticScanBackend()
        new = ids(100001000, 8)
        browser = ScriptedBrowser(searches=[search_page(new)], details={job_id: detail(job_id) for job_id in new},
                                  ticker=ticker)

        result = self.run_collector(backend, browser, claim(max_seconds=1800), ticker=ticker)

        pacer = self.pacers[0]
        # One rest before every page after the first.
        self.assertEqual(len(pacer.gaps) + len(pacer.long_pauses), len(browser.commands) - 1)
        self.assertGreater(len(set(pacer.gaps)), len(pacer.gaps) // 2)
        self.assertTrue(all(0.6 <= gap <= 9.0 for gap in pacer.gaps))
        # The sitting waited before it opened anything, and that wait is on the record too.
        self.assertTrue(0 <= pacer.start_wait <= 45)
        self.assertEqual(result.result["pace"]["startWaitSeconds"], pacer.start_wait)
        self.assertAlmostEqual(ticker.now, pacer.start_wait + sum(pacer.gaps) + sum(pacer.long_pauses), delta=1.0)
        self.assertEqual(result.result["pace"]["gaps"]["count"], len(pacer.gaps))
        self.assertEqual(result.result["pace"]["seconds"], round(ticker.now))


class TroubleTest(Sitting):
    def one_page(self, *, auth=AUTHENTICATED, response=None, more=()):
        backend = SyntheticScanBackend()
        new = ids(100001100, 2)
        browser = ScriptedBrowser(searches=[search_page(new, auth=auth, exhausted=False), *more],
                                  details={job_id: detail(job_id) for job_id in new},
                                  responses=[response] if response else ())
        return backend, browser, self.run_collector(backend, browser)

    def assert_stopped_at_once(self, backend, browser, *, commands=1):
        self.assertEqual(len(browser.commands), commands)
        self.assertTrue(browser.exited)
        if commands == 1:
            self.assertEqual(backend.ingested_batches, [])
            self.assertFalse(any(name == "record_linkedin_scan_page" for name, _ in backend.calls))

    def test_a_check_stops_the_sitting_at_once_and_waits_for_the_owner(self) -> None:
        checks = {
            "check page": {"authenticated": False, "challenge": True, "identities": [],
                           "pathname": "/checkpoint/challenge/", "title": "Security Verification | LinkedIn"},
            "captcha on a job page": {"authenticated": False, "challenge": True, "identities": [],
                                      "pathname": "/jobs/search/", "title": "Jobs | LinkedIn"},
            "notice over a signed-in page": {"authenticated": False, "challenge": True, "identities": [EXPECTED_NAME],
                                             "pathname": "/jobs/search/"},
        }
        for label, auth in checks.items():
            with self.subTest(label=label):
                backend, browser, result = self.one_page(auth=auth, more=[search_page([])])
                self.assertEqual(result.status, "waiting_for_user")
                self.assertFalse(result.retryable)
                self.assert_stopped_at_once(backend, browser)
                self.assertEqual(result.result["block_reason"], "authentication_required")
                self.assertEqual(result.result["pace"]["stopReason"], "authentication_required")
                self.assertEqual(result.result["pace"]["trouble"], "challenge")
                self.assertFalse(result.result["resume_required"])
                self.assertEqual(self.stops(backend), {"authentication_required"})

    def test_a_check_wins_over_a_refusal_on_the_same_page(self) -> None:
        auth = {"authenticated": False, "challenge": True, "identities": [], "pathname": "/checkpoint/lg/login-submit"}
        backend, browser, result = self.one_page(auth=auth, response={**OK, "status": 999})
        self.assertEqual(result.status, "waiting_for_user")
        self.assertEqual(result.result["pace"]["trouble"], "challenge")
        self.assert_stopped_at_once(backend, browser)

    def test_a_sign_out_or_a_page_in_another_language_is_a_safe_stop_never_a_retry(self) -> None:
        cases = {
            # The reader knows LinkedIn's English labels only. A page in another
            # language shows none of them, so it reads as signed out.
            "no signed-in labels": {"authenticated": False, "challenge": False, "identities": [],
                                    "pathname": "/jobs/search/"},
            "sign-in page": {"authenticated": False, "challenge": True, "identities": [], "pathname": "/login"},
            "sign-in wall": {"authenticated": False, "challenge": True, "identities": [], "pathname": "/authwall"},
        }
        for label, auth in cases.items():
            with self.subTest(label=label):
                backend, browser, result = self.one_page(auth=auth, more=[search_page([])])
                self.assertEqual(result.status, "waiting_for_user")
                self.assertFalse(result.retryable)
                self.assert_stopped_at_once(backend, browser)
                self.assertEqual(result.result["pace"]["trouble"], "signed_out")
                self.assertFalse(result.result["resume_required"])

    def test_another_account_stops_the_sitting(self) -> None:
        auth = {"authenticated": True, "challenge": False, "identities": ["Different Person"]}
        backend, browser, result = self.one_page(auth=auth)
        self.assertEqual(result.status, "waiting_for_user")
        self.assertEqual(result.result["pace"]["trouble"], "different_account")
        self.assert_stopped_at_once(backend, browser)
        self.assertNotIn("Different Person", json.dumps(result.result))

    def test_a_refused_page_ends_the_sitting_without_asking_for_a_new_sign_in(self) -> None:
        bare = {"authenticated": False, "challenge": False, "identities": [], "pathname": "/jobs/search/"}
        for status in (403, 429, 999):
            for label, auth in (("bare refusal", bare), ("signed-in page", AUTHENTICATED)):
                with self.subTest(status=status, label=label):
                    backend, browser, result = self.one_page(auth=auth, response={**OK, "status": status},
                                                             more=[search_page([])])
                    # Not a sign-out: nothing is asked of the owner, and nothing is retried.
                    self.assertEqual(result.status, "succeeded")
                    self.assertEqual(result.result["status"], "partial")
                    self.assertEqual(result.result["block_reason"], "source_backoff")
                    self.assertFalse(result.result["resume_required"])
                    self.assertTrue(result.result["provider_blocked"])
                    self.assert_stopped_at_once(backend, browser)
                    self.assertEqual(result.result["pace"]["stopReason"], "source_backoff")
                    self.assertEqual(result.result["pace"]["trouble"], "refused")
                    self.assertEqual(result.result["pace"]["responses"]["refused"], 1)
                    self.assertEqual(self.stops(backend), {"source_backoff"})
                    self.assertIn("refused", result.summary)

    def test_a_refused_request_inside_a_page_ends_the_sitting_too(self) -> None:
        backend, browser, result = self.one_page(response={**OK, "refused": 2}, more=[search_page([])])
        self.assertEqual(result.result["block_reason"], "source_backoff")
        self.assertEqual(result.result["pace"]["trouble"], "refused")
        self.assert_stopped_at_once(backend, browser)

    def test_the_second_slow_page_or_server_error_ends_the_sitting(self) -> None:
        slow = {**OK, "commitMs": 12_500}
        cases = {
            "slow": ([slow, OK, slow], 3),
            "unfinished": ([{**OK, "complete": False}, {**OK, "complete": False}], 2),
            "errors": ([{**OK, "serverErrors": 1}, OK, {**OK, "status": 503}], 3),
        }
        for label, (responses, commands) in cases.items():
            with self.subTest(label=label):
                backend = SyntheticScanBackend()
                new = ids(100001200, 6)
                browser = ScriptedBrowser(searches=[search_page(new)],
                                          details={job_id: detail(job_id) for job_id in new}, responses=responses)

                result = self.run_collector(backend, browser)

                self.assertEqual(result.status, "succeeded")
                self.assertEqual(len(browser.commands), commands)
                self.assertEqual(result.result["block_reason"], "source_backoff")
                self.assertEqual(result.result["pace"]["trouble"], "errors" if label == "errors" else "slow")
                self.assertFalse(result.result["resume_required"])
                # What was read before the stop is kept.
                self.assertEqual(result.result["collection"]["page_receipts"], 1)
                self.assertEqual(self.last_stop(backend), "source_backoff")

    def test_one_slow_page_alone_changes_nothing(self) -> None:
        backend = SyntheticScanBackend()
        new = ids(100001300, 3)
        browser = ScriptedBrowser(searches=[search_page(new)], details={job_id: detail(job_id) for job_id in new},
                                  responses=[{**OK, "commitMs": 20_000}, OK, OK, OK])
        result = self.run_collector(backend, browser)
        self.assertEqual(len(browser.commands), 4)
        self.assertNotIn("block_reason", result.result)
        self.assertEqual(result.result["pace"]["stopReason"], "finished")
        self.assertEqual(result.result["pace"]["responses"], {"pages": 4, "slow": 1, "refused": 0, "errors": 0})

    def test_an_app_that_does_not_know_the_back_off_reason_still_gets_the_result(self) -> None:
        backend = SyntheticScanBackend()
        original = backend.call

        def call(name, **arguments):
            if name == "record_linkedin_scan_stop" and arguments["reason"] == "source_backoff":
                raise ApiError("Task MCP tool record_linkedin_scan_stop failed")
            return original(name, **arguments)

        backend.call = call
        browser = ScriptedBrowser(searches=[search_page(ids(100001400, 1))], responses=[{**OK, "status": 429}])
        result = self.run_collector(backend, browser)
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.result["block_reason"], "source_backoff")
        self.assertIn({"track": "fresh", "reason": "source_backoff", "detail": "refused"}, result.result["stops"])

    def test_a_lost_lease_during_a_rest_stops_the_sitting(self) -> None:
        ticker = Ticker()
        control = Control()
        backend = SyntheticScanBackend()
        new = ids(100001500, 3)
        browser = ScriptedBrowser(searches=[search_page(new)], details={job_id: detail(job_id) for job_id in new},
                                  ticker=ticker)
        resting = ticker.sleep

        def sleep(seconds):
            resting(seconds)
            control.cancelled = True

        ticker.sleep = sleep
        result = self.run_collector(backend, browser, ticker=ticker, control=control)
        self.assertEqual(result.status, "failed")
        self.assertFalse(result.retryable)
        self.assertEqual(len(browser.commands), 1)
        self.assertTrue(browser.exited)


class ConnectionTest(Sitting):
    def test_a_missing_setting_waits_for_the_operator_and_opens_nothing(self) -> None:
        backend = SyntheticScanBackend()
        browser = ScriptedBrowser()

        def factory(**_kwargs):
            raise ConnectionRefused("LinkedIn was not opened: no country is set for its connection.", setting=True)

        browser.factory = factory
        result = self.run_collector(backend, browser)
        self.assertEqual(result.status, "waiting_for_user")
        self.assertFalse(result.retryable)
        self.assertTrue(result.cleanup_confirmed)
        self.assertEqual(browser.commands, [])
        self.assertEqual(result.result["block_reason"], "connection_refused")
        self.assertEqual(result.result["pace"]["stopReason"], "connection_refused")
        self.assertEqual(self.stops(backend), {"configuration_required"})
        self.assertIn("no country is set", result.summary)

    def test_a_connection_the_provider_did_not_give_ends_the_sitting_without_another_route(self) -> None:
        backend = SyntheticScanBackend()
        entered = []

        def enter():
            entered.append(True)
            raise ConnectionRefused("LinkedIn was not opened: the connection was not a home connection.")

        class Refusing(ScriptedBrowser):
            def __enter__(self):
                return enter()

        browser = Refusing()
        result = self.run_collector(backend, browser)
        self.assertEqual(entered, [True])
        self.assertEqual(len(browser.factory_calls), 1)
        self.assertEqual(browser.commands, [])
        # Not the owner's to fix and not retried: the next sitting asks again.
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.result["status"], "partial")
        self.assertFalse(result.retryable)
        self.assertTrue(result.cleanup_confirmed)
        self.assertEqual(result.result["block_reason"], "connection_refused")
        self.assertFalse(result.result["resume_required"])
        self.assertEqual(self.stops(backend), {"browser_unavailable"})

    def test_a_refused_connection_with_a_browser_left_running_is_not_called_clean(self) -> None:
        class Refusing(ScriptedBrowser):
            process = object()

            def __enter__(self):
                raise ConnectionRefused("LinkedIn was not opened: the connection was in another country.")

        result = self.run_collector(SyntheticScanBackend(), Refusing())
        self.assertFalse(result.cleanup_confirmed)


class RecordTest(Sitting):
    def test_the_record_is_numbers_only(self) -> None:
        backend = SyntheticScanBackend()
        new = ids(100001600, 3)
        browser = ScriptedBrowser(searches=[search_page(new)],
                                  details={job_id: {**detail(job_id), "fromList": "opened"} for job_id in new},
                                  responses=[OK] * 4)
        browser.pace = {"commands": 4, "waits": {"count": 30, "totalMs": 61_000, "minMs": 90, "maxMs": 9_000},
                        "wheelNotches": 80, "pointerMoves": 200, "clicks": 3}
        browser.connection = {"mode": "managed", "country": "zz", "addressTag": "0123456789ab", "addressStable": True}
        browser.environment = {"timeZone": "Etc/UTC", "languages": ["en"], "window": {"width": 1440, "height": 900}}

        result = self.run_collector(backend, browser)

        record = result.result["pace"]
        self.assertEqual(set(record), {
            "schemaVersion", "resultPages", "jobPages", "jobsFromList", "jobsByAddress", "seconds", "allowance",
            "stopReason", "trouble", "left", "responses", "startWaitSeconds", "gaps", "longPauses", "onPage",
            "connection", "browser", "startSeconds", "browserOpened", "browserClosed", "finalCheck"})
        # A browser was started and it closed. This stand-in has no reader to ask a last question of.
        self.assertIs(record["browserOpened"], True)
        self.assertIs(record["browserClosed"], True)
        self.assertEqual(record["finalCheck"], "unanswered")
        self.assertEqual((record["resultPages"], record["jobPages"], record["jobsFromList"]), (1, 3, 3))
        self.assertEqual(record["allowance"], {"resultPages": 10, "jobPages": 20, "seconds": 300})
        self.assertEqual(record["stopReason"], "finished")
        self.assertIsNone(record["trouble"])
        self.assertEqual(record["left"], {"jobPages": 0, "searches": 0})
        self.assertEqual(record["responses"], {"pages": 4, "slow": 0, "refused": 0, "errors": 0})
        self.assertEqual(record["gaps"]["count"], 3)
        self.assertEqual(record["connection"]["country"], "zz")
        self.assertEqual(record["onPage"]["clicks"], 3)
        text = json.dumps(record)
        for private in (EXPECTED_NAME, "linkedin.com", "Synthetic", *new):
            self.assertNotIn(private, text)

    def test_every_way_a_sitting_ends_is_named_in_the_record(self) -> None:
        backend = SyntheticScanBackend()
        browser = ScriptedBrowser()
        browser.command = lambda op, **arguments: (_ for _ in ()).throw(BrowserError("Synthetic navigation timeout"))
        result = self.run_collector(backend, browser)
        self.assertEqual(result.status, "failed")
        self.assertEqual(result.result["pace"]["stopReason"], "browser_unavailable")
        self.assertEqual(result.result["pace"]["resultPages"], 1)


class UnclosedBrowser(ScriptedBrowser):
    """A scripted browser that does not confirm it closed."""

    def __init__(self, error, **kwargs) -> None:
        super().__init__(**kwargs)
        self.exit_error = error

    def __exit__(self, *_args):
        self.exited = True
        raise self.exit_error


CHECK = {"authenticated": False, "challenge": True, "identities": [],
         "pathname": "/checkpoint/challenge/", "title": "Security Verification | LinkedIn"}
UNCONFIRMED = "Cloud browser stop was not confirmed; inspect it before another run"


class TroubleKeptTest(Sitting):
    """The first trouble a sitting sees is recorded at once and survives whatever follows."""

    def stop_calls(self, backend):
        return [arguments for name, arguments in backend.calls if name == "record_linkedin_scan_stop"]

    def troubled(self, browser_class=ScriptedBrowser, *, auth=AUTHENTICATED, response=None, backend=None, **kwargs):
        backend = backend or SyntheticScanBackend()
        new = ids(100002000, 2)
        browser = browser_class(searches=[search_page(new, auth=auth, exhausted=False)],
                                details={job_id: detail(job_id) for job_id in new},
                                responses=[response] if response else (), **kwargs)
        return backend, browser

    def test_the_app_is_told_while_the_browser_is_still_open(self) -> None:
        cases = {
            "challenge": (CHECK, None, "authentication_required"),
            "signed_out": ({"authenticated": False, "challenge": True, "identities": [], "pathname": "/login"}, None,
                           "authentication_required"),
            "different_account": ({"authenticated": True, "challenge": False, "identities": ["Different Person"]},
                                  None, "authentication_required"),
            "refused": (AUTHENTICATED, {**OK, "status": 429}, "source_backoff"),
            "slow": (AUTHENTICATED, {**OK, "complete": False}, "source_backoff"),
            "errors": (AUTHENTICATED, {**OK, "status": 503}, "source_backoff"),
        }
        for kind, (auth, response, reason) in cases.items():
            with self.subTest(kind=kind):
                backend, browser = self.troubled(auth=auth, response=response)
                if kind in {"slow", "errors"}:
                    # The second slow page or server error ends the sitting; the first could be chance.
                    browser.searches = [search_page([], exhausted=False), *browser.searches]
                    browser.responses = [response, response]
                    backend.roles = ["Technical Program Manager", "Program Manager"]
                closed_when_told = []
                original = backend.call

                def call(name, **arguments):
                    if name == "record_linkedin_scan_stop" and arguments["reason"] == reason:
                        closed_when_told.append(browser.exited)
                    return original(name, **arguments)

                backend.call = call
                result = self.run_collector(backend, browser)

                self.assertEqual(closed_when_told[0], False)
                told = [call for call in self.stop_calls(backend) if call["reason"] == reason]
                self.assertEqual({call["trouble"] for call in told}, {kind})
                self.assertEqual(told[0]["track"], "fresh")
                self.assertTrue(browser.exited)
                self.assertEqual(result.result["pace"]["stopReason"], reason)
                self.assertEqual(result.result["pace"]["trouble"], kind)

    def test_a_check_followed_by_a_failed_browser_shutdown_stays_a_check(self) -> None:
        failures = {"plain": BrowserError("Synthetic browser did not close"),
                    "uncertain": CloudLifecycleUncertain(UNCONFIRMED, "browser-synthetic-1")}
        for label, error in failures.items():
            with self.subTest(label=label):
                backend, browser = self.troubled(UnclosedBrowser, auth=CHECK, error=error)
                result = self.run_collector(backend, browser)

                self.assertEqual(result.status, "waiting_for_user")
                self.assertFalse(result.retryable)
                self.assertEqual(len(browser.commands), 1)
                # The check is what the app is told and what the record says, not the shutdown.
                self.assertEqual(self.stops(backend), {"authentication_required"})
                self.assertEqual(result.result["block_reason"], "authentication_required")
                self.assertEqual(result.result["pace"]["stopReason"], "authentication_required")
                self.assertEqual(result.result["pace"]["trouble"], "challenge")
                self.assertTrue(result.result["gap_recorded"])
                kept = result.checkpoint["linkedin_collection_result"]
                self.assertEqual((kept["pace"]["stopReason"], kept["pace"]["trouble"]),
                                 ("authentication_required", "challenge"))
                # The shutdown is still reported, in the fields it always used.
                self.assertFalse(result.cleanup_confirmed)
                self.assertIn(str(error), result.summary)
                self.assertIn("asked for a check", result.summary)
                stops = result.checkpoint["linkedin_collection"]["stops"]
                if label == "uncertain":
                    self.assertEqual(result.result["browser_id"], "browser-synthetic-1")
                    self.assertIn({"reason": "cloud_lifecycle_uncertain"}, stops)
                else:
                    self.assertNotIn("browser_id", result.result)
                self.assertNotIn("browser_unavailable", {stop["reason"] for stop in stops})

    def test_a_refusal_followed_by_a_failed_browser_shutdown_stays_a_refusal(self) -> None:
        failures = {"plain": BrowserError("Synthetic browser did not close"),
                    "uncertain": CloudLifecycleUncertain(UNCONFIRMED, "browser-synthetic-2")}
        for label, error in failures.items():
            with self.subTest(label=label):
                backend, browser = self.troubled(UnclosedBrowser, response={**OK, "status": 429}, error=error)
                result = self.run_collector(backend, browser)

                self.assertEqual(len(browser.commands), 1)
                self.assertEqual(self.stops(backend), {"source_backoff"})
                self.assertEqual([call["trouble"] for call in self.stop_calls(backend)], ["refused"])
                self.assertEqual(result.result["block_reason"], "source_backoff")
                self.assertEqual(result.result["pace"]["stopReason"], "source_backoff")
                self.assertEqual(result.result["pace"]["trouble"], "refused")
                self.assertEqual(result.result["pace"]["responses"]["refused"], 1)
                self.assertFalse(result.result["resume_required"])
                self.assertFalse(result.retryable)
                self.assertFalse(result.cleanup_confirmed)
                self.assertIn("refused", result.summary)
                self.assertIn(str(error), result.summary)
                if label == "uncertain":
                    # The provider's browser has to be looked at, as without trouble.
                    self.assertEqual(result.status, "waiting_for_user")
                    self.assertEqual(result.result["browser_id"], "browser-synthetic-2")
                    self.assertIn({"reason": "cloud_lifecycle_uncertain"},
                                  result.checkpoint["linkedin_collection"]["stops"])
                    kept = result.checkpoint["linkedin_collection_result"]
                    self.assertEqual((kept["block_reason"], kept["pace"]["trouble"]), ("source_backoff", "refused"))
                else:
                    self.assertEqual(result.status, "succeeded")
                    self.assertEqual(result.result["status"], "partial")

    def test_a_stop_that_could_not_be_recorded_does_not_lose_the_trouble(self) -> None:
        cases = {"challenge": (CHECK, None, "authentication_required"),
                 "refused": (AUTHENTICATED, {**OK, "status": 429}, "source_backoff")}
        for kind, (auth, response, reason) in cases.items():
            for failing in ("the trouble only", "every stop"):
                with self.subTest(kind=kind, failing=failing):
                    backend, browser = self.troubled(auth=auth, response=response)
                    attempts = []
                    original = backend.call

                    def call(name, **arguments):
                        if name == "record_linkedin_scan_stop" and (failing == "every stop" or arguments["reason"] == reason):
                            if arguments["track"] == "fresh":
                                attempts.append((arguments["reason"], arguments.get("trouble"), browser.exited))
                            raise ApiError("Task MCP returned HTTP 503", status=503, retryable=True)
                        return original(name, **arguments)

                    backend.call = call
                    result = self.run_collector(backend, browser)

                    # Tried when the trouble was seen, and once more after the browser closed.
                    self.assertEqual(attempts[:2], [(reason, kind, False), (reason, kind, True)])
                    self.assertFalse(result.retryable)
                    self.assertTrue(result.cleanup_confirmed)
                    self.assertFalse(result.result["gap_recorded"])
                    self.assertEqual(result.result["block_reason"], reason)
                    self.assertEqual(result.result["pace"]["stopReason"], reason)
                    self.assertEqual(result.result["pace"]["trouble"], kind)
                    self.assertFalse(result.result["resume_required"])
                    self.assertEqual(len(browser.commands), 1)
                    self.assertEqual(result.status, "waiting_for_user" if kind == "challenge" else "succeeded")
                    self.assertTrue(result.result["provider_blocked"])

    def test_a_lost_lease_after_trouble_keeps_the_trouble(self) -> None:
        control = Control()
        backend, browser = self.troubled(response={**OK, "status": 999})
        control.report_progress = lambda **_value: False
        result = self.run_collector(backend, browser, control=control)
        self.assertEqual(result.status, "failed")
        self.assertFalse(result.retryable)
        self.assertEqual(result.result["block_reason"], "source_backoff")
        self.assertEqual(result.result["pace"]["trouble"], "refused")
        self.assertEqual(self.stops(backend), {"source_backoff"})

    def test_whatever_fails_after_a_refusal_the_record_still_says_refusal(self) -> None:
        # After the refusal was seen and recorded, the app's next answer is
        # unusable in one of several ways. None of them becomes the reason.
        failures = {"a malformed answer": ValueError("Synthetic malformed state"),
                    "an app that cannot be reached": ApiError("Task MCP returned HTTP 503", status=503, retryable=True),
                    "a browser error": BrowserError("Synthetic browser failure")}
        for name, failure in failures.items():
            with self.subTest(after=name):
                backend, browser = self.troubled(response={**OK, "status": 429})
                original = backend.call

                def call(name, **arguments):
                    if name == "get_linkedin_scan_state" and self.stop_calls(backend):
                        raise failure
                    return original(name, **arguments)

                backend.call = call
                result = self.run_collector(backend, browser)

                self.assertEqual([(stop["reason"], stop.get("trouble")) for stop in self.stop_calls(backend)],
                                 [("source_backoff", "refused")])
                self.assertEqual(result.status, "failed")
                self.assertFalse(result.retryable)
                self.assertEqual(result.result["block_reason"], "source_backoff")
                self.assertEqual(result.result["pace"]["stopReason"], "source_backoff")
                self.assertEqual(result.result["pace"]["trouble"], "refused")
                self.assertTrue(result.result["gap_recorded"])
                self.assertEqual(len(browser.commands), 1)

    def test_a_refusal_the_browser_stopped_at_is_never_taken_for_a_sign_out(self) -> None:
        # After a refused request the browser does nothing more on the page,
        # so it may not have read who is signed in.
        unread = {"authenticated": False, "challenge": False, "identities": [], "pathname": "/jobs/search/"}
        backend, browser = self.troubled(auth=unread, response={**OK, "refused": 1})
        result = self.run_collector(backend, browser)
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.result["block_reason"], "source_backoff")
        self.assertEqual(result.result["pace"]["trouble"], "refused")
        self.assertEqual(self.stops(backend), {"source_backoff"})


class SlowBrowser(ScriptedBrowser):
    """A scripted browser whose pages take time and which keeps to the time it is given, as the real one does."""

    def __init__(self, *, page_seconds, **kwargs) -> None:
        super().__init__(**kwargs)
        self.page_seconds = list(page_seconds)
        self.time_left = None
        self.told: list[float] = []

    def command(self, op: str, **arguments):
        left = self.time_left()
        self.told.append(left)
        if left < browser_module.MIN_COMMAND_SECONDS:
            raise BrowserDeadline()
        needed = self.page_seconds.pop(0) if self.page_seconds else 0
        budget = min(left, browser_module.COMMAND_SECONDS) - browser_module.DRIVER_HEADROOM_SECONDS
        if needed > budget:
            self.commands.append((op, arguments))
            self.ticker.now += budget
            raise BrowserDeadline()
        self.ticker.now += needed
        return super().command(op, **arguments)


class DeadlineTest(Sitting):
    """The sitting's time is a deadline, not a hint."""

    def test_a_page_that_outlasts_the_sitting_is_cut_off_and_what_was_read_is_kept(self) -> None:
        ticker = Ticker()
        backend = SyntheticScanBackend()
        new = ids(100002100, 3)
        browser = SlowBrowser(searches=[search_page(new)], details={job_id: detail(job_id) for job_id in new},
                              page_seconds=[60, 60, 900], ticker=ticker)

        result = self.run_collector(backend, browser, claim(max_seconds=300), ticker=ticker)

        # The third page would have taken fifteen minutes. It ends, and the
        # browser is closed, before the five minutes are up.
        self.assertEqual([command[0] for command in browser.commands], ["search", "details", "details"])
        self.assertAlmostEqual(
            ticker.now, 300 - linkedin_module.CLOSING_SECONDS - browser_module.DRIVER_HEADROOM_SECONDS, places=3)
        self.assertTrue(browser.exited)
        self.assertTrue(result.cleanup_confirmed)
        # Running out of time is not a failure, and nothing is retried.
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.result["status"], "partial")
        self.assertEqual(result.result["pace"]["stopReason"], "time_allowance")
        self.assertIsNone(result.result["pace"]["trouble"])
        self.assertNotIn("block_reason", result.result)
        self.assertEqual(self.stops(backend), {"time_budget"})
        # What was read before the deadline is kept, and the rest is left for the next sitting.
        self.assertEqual(result.result["collection"]["page_receipts"], 1)
        self.assertEqual(result.result["collection"]["detail_acknowledgements"], 1)
        self.assertEqual(result.result["pace"]["left"]["jobPages"], 2)
        self.assertTrue(result.result["resume_required"])

    def test_every_command_is_told_the_time_left_and_none_is_told_more(self) -> None:
        ticker = Ticker()
        backend = SyntheticScanBackend()
        new = ids(100002200, 6)
        browser = SlowBrowser(searches=[search_page(new)], details={job_id: detail(job_id) for job_id in new},
                              page_seconds=[50] * 7, ticker=ticker)

        result = self.run_collector(backend, browser, claim(max_seconds=300), ticker=ticker)

        self.assertEqual(browser.told[0], 300 - linkedin_module.CLOSING_SECONDS)
        self.assertEqual(browser.told, sorted(browser.told, reverse=True))
        self.assertLessEqual(ticker.now, 300 - linkedin_module.CLOSING_SECONDS)
        # No page is started that the time left could not finish.
        self.assertTrue(all(left >= linkedin_module.JOB_PAGE_SECONDS - linkedin_module.CLOSING_SECONDS
                            for left in browser.told))
        self.assertEqual(result.result["pace"]["stopReason"], "time_allowance")

    def test_time_that_runs_out_while_the_browser_starts_ends_the_sitting_the_same_way(self) -> None:
        class NeverReady(ScriptedBrowser):
            def __enter__(self):
                raise BrowserDeadline()

        backend = SyntheticScanBackend()
        browser = NeverReady(searches=[search_page(ids(100002300, 1))])
        result = self.run_collector(backend, browser)
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(browser.commands, [])
        self.assertTrue(result.cleanup_confirmed)
        self.assertEqual(result.result["pace"]["stopReason"], "time_allowance")
        self.assertEqual(self.stops(backend), {"time_budget"})

    def test_no_browser_is_opened_without_the_time_for_a_page(self) -> None:
        backend = SyntheticScanBackend()
        browser = ScriptedBrowser(searches=[search_page(ids(100002400, 1))])
        result = self.run_collector(backend, browser, claim(max_seconds=40))
        self.assertEqual(browser.factory_calls, [])
        self.assertEqual(result.result["pace"]["stopReason"], "time_allowance")
        self.assertEqual(self.stops(backend), {"time_budget"})


class CommandDeadlineTest(unittest.TestCase):
    """The worker's side of one browser command: how long it lets the driver take, and how long it waits."""

    def browser(self, reply=None, *, left=None):
        process = MagicMock()
        process.poll.return_value = None
        process.stdout.readline.return_value = json.dumps(reply if reply is not None else {"ok": True, "result": {}}) + "\n"
        browser = LinkedInBrowser(endpoint="ws://127.0.0.1:9222")
        browser.process = process
        if left is not None:
            browser.time_left = lambda: left
        return browser, process

    def sent(self, process):
        return [json.loads(call.args[0]) for call in process.stdin.write.call_args_list]

    def test_a_reading_tells_the_driver_when_to_end_and_a_sign_in_does_not(self) -> None:
        for left, expected in ((40.0, 38_500), (4.0, 2_500), (5_000, 213_500), (None, None)):
            with self.subTest(left=left):
                browser, process = self.browser(left=left)
                with patch.object(browser_module.select, "select", return_value=([process.stdout], [], [])):
                    browser.command("search", url="https://www.linkedin.com/jobs/search/")
                request = self.sent(process)[0]
                self.assertEqual(request.get("budgetMs"), expected)
                self.assertEqual(request["op"], "search")

    def test_nothing_is_sent_once_the_time_is_up(self) -> None:
        for left in (2.9, 0, -30, float("nan"), "soon"):
            with self.subTest(left=left):
                browser, process = self.browser(left=left)
                if isinstance(left, float) and left != left:
                    browser.time_left = lambda: None
                with self.assertRaises(BrowserDeadline):
                    browser.command("details", jobId="100002500")
                self.assertEqual(self.sent(process), [])

    def test_a_driver_that_ran_out_of_time_is_not_a_browser_failure(self) -> None:
        browser, process = self.browser({"ok": False, "error": "time_budget"}, left=60.0)
        with patch.object(browser_module.select, "select", return_value=([process.stdout], [], [])):
            with self.assertRaises(BrowserDeadline):
                browser.command("search", url="https://www.linkedin.com/jobs/search/")
        self.assertIsNone(browser.browser_failure)

    def test_an_unanswered_command_is_waited_for_no_longer_than_the_time_left(self) -> None:
        for left, error in ((20.0, BrowserDeadline), (None, BrowserError)):
            with self.subTest(left=left):
                browser, process = self.browser(left=left)
                now = [1000.0]

                def quiet(*_args):
                    now[0] += 0.25
                    return ([], [], [])

                with patch.object(browser_module.select, "select", side_effect=quiet), \
                        patch.object(browser_module.time, "monotonic", side_effect=lambda: now[0]):
                    with self.assertRaises(error) as raised:
                        browser.command("search", url="https://www.linkedin.com/jobs/search/")
                self.assertIs(type(raised.exception), error)
                waited = now[0] - 1000.0
                self.assertAlmostEqual(waited, left if left is not None else browser_module.COMMAND_SECONDS, delta=0.25)
                # A late answer could be taken for the next command's, so nothing more is sent.
                with self.assertRaisesRegex(BrowserError, "unavailable"):
                    browser.command("details", jobId="100002600")
                self.assertEqual(len(self.sent(process)), 1)


class FirstPassTurnTest(Sitting):
    """The first pass gets its turn in every sitting, however small."""

    def lane(self, backend):
        return backend.states["backfill"]["lanes"][0]

    def test_a_first_pass_advances_across_sittings_of_one_result_page_each(self) -> None:
        backend = self.started_first_pass(pages_done=2)
        for sitting in range(3):
            with self.subTest(sitting=sitting):
                old = ids(100003000 + sitting * 10, 2)
                browser = ScriptedBrowser(searches=[search_page(old, exhausted=False)],
                                          details={job_id: detail(job_id) for job_id in old})

                result = self.run_collector(backend, browser, claim(max_pages=1, max_details=4))

                # One result page cannot be halved: there is no early look, and the page is the first pass's.
                self.assertNotIn("fresh", backend.states)
                self.assertEqual(result.result["tracks"], {"fresh": {"pages": 0, "details": 0},
                                                           "backfill": {"pages": 1, "details": 2}})
                self.assertEqual(self.lane(backend)["next_page"], 4 + sitting)
                self.assertEqual(result.result["pace"]["resultPages"], 1)

    def test_the_early_look_takes_at_most_half_rounded_down(self) -> None:
        # Whichever comes first: the look in a longer reading, the first pass's page in a short one.
        for seconds, (pages, jobs, early_pages, early_jobs) in itertools.product(
                (300, 480), ((3, 5, 1, 2), (2, 3, 1, 1), (5, 1, 2, 0))):
            with self.subTest(seconds=seconds, pages=pages, jobs=jobs):
                backend = self.started_first_pass()
                backend.roles = ["Technical Program Manager", "Program Manager", "Delivery Manager"]
                backend.states.clear()
                plan = linkedin_module.lane_plan(backend.call("get_task_context")["effectivePolicy"], "p" * 64)
                backend.call("get_linkedin_scan_state", track="backfill", **plan)
                backend.states["backfill"]["lanes"][0]["next_page"] = 3
                backend.calls.clear()
                batches = [ids(100003100 + index * 10, 6) for index in range(8)]
                browser = ScriptedBrowser(
                    searches=[search_page(batch, exhausted=False) for batch in batches],
                    details={job_id: detail(job_id) for batch in batches for job_id in batch})

                result = self.run_collector(backend, browser,
                                            claim(max_pages=pages, max_details=jobs, max_seconds=seconds))

                self.assertEqual(result.result["tracks"]["fresh"], {"pages": early_pages, "details": early_jobs})
                # The rest of the job pages go to what the early look left
                # unread, and the first pass still opens a result page.
                self.assertEqual(result.result["tracks"]["backfill"]["pages"], 1)
                self.assertEqual(result.result["collection"]["details"], jobs)

    def test_roles_left_over_never_hold_the_first_pass_up(self) -> None:
        for seconds, jobs in itertools.product((480, 300), (2, 1)):
            with self.subTest(seconds=seconds, jobs=jobs):
                backend = self.started_first_pass()
                # More roles left over from earlier sittings than this sitting may read.
                backend.older_pending = ids(100003300, 6)
                new, old = ids(100003400, 2), ids(100003200, 2)
                look_first = seconds == 480
                pages = [search_page(new), search_page(old, exhausted=False)]
                browser = ScriptedBrowser(
                    searches=pages if look_first else pages[::-1],
                    details={job_id: detail(job_id) for job_id in [*new, *old, *backend.older_pending]})
                before = self.lane(backend)["next_page"]

                result = self.run_collector(backend, browser, claim(max_pages=2, max_details=jobs, max_seconds=seconds))

                # The early look has half the job pages, rounded down. The
                # first pass's result page comes straight after it (in a short
                # reading, before it), before any role left over is read, so
                # the roles left over cannot use up the sitting first. The rest
                # of the job pages then go to the newest role waiting, and no
                # job page is opened above the allowance.
                early = jobs // 2
                self.assertEqual([command[0] for command in browser.commands],
                                 ["search", *["details"] * early, "search", *["details"] * (jobs - early)] if look_first
                                 else ["search", "search", *["details"] * jobs])
                reads = [arguments["jobId"] for op, arguments in browser.commands if op == "details"]
                self.assertEqual(reads, [new[0], new[1]] if jobs == 2 else [new[1]])
                receipts = [arguments["track"] for name, arguments in backend.calls if name == "record_linkedin_scan_page"]
                self.assertEqual(receipts, ["fresh", "backfill"] if look_first else ["backfill", "fresh"])
                self.assertEqual(self.lane(backend)["next_page"], before + 1)
                self.assertEqual(result.result["collection"]["details"], jobs)
                self.assertEqual(result.result["tracks"]["backfill"]["pages"], 1)
                # Its roles wait their turn with the others.
                self.assertTrue(set(old) <= set(backend.states["backfill"]["pending_detail_job_ids"]))

    def test_the_early_look_and_the_roles_left_over_leave_time_for_a_first_pass_page(self) -> None:
        # At 50 seconds a page, five minutes hold five pages and the waits
        # between them. Five minutes may not hold the early look, what the
        # worker tells the app after it, and the first pass's page, so the
        # first pass's result page is opened first. The look then has half of
        # what is left: a result page and one job page. The rest of the time
        # goes to roles left unread.
        # In eight minutes the early look comes first, with the time the first
        # pass's page and the calls before it need held back from it: a result
        # page and three job pages. The first pass's result page comes next.
        cases = {300: (["search", "search", "details", "details", "details"], 1),
                 480: (["search", *["details"] * 3, "search", *["details"] * 4], 3)}
        for seconds, (commands, early_jobs) in cases.items():
            with self.subTest(seconds=seconds):
                ticker = Ticker()
                backend = self.started_first_pass()
                new, old = ids(100003500, 8), ids(100003600, 2)
                look_first = seconds == 480
                pages = [search_page(new), search_page(old, exhausted=False)]
                browser = ScriptedBrowser(
                    searches=pages if look_first else pages[::-1],
                    details={job_id: detail(job_id) for job_id in [*new, *old]}, seconds_per_page=50, ticker=ticker)

                result = self.run_collector(backend, browser, claim(max_pages=4, max_details=10, max_seconds=seconds),
                                            ticker=ticker)

                self.assertEqual([command[0] for command in browser.commands], commands)
                self.assertEqual(result.result["tracks"]["fresh"], {"pages": 1, "details": early_jobs})
                self.assertEqual(result.result["tracks"]["backfill"]["pages"], 1)
                self.assertLess(result.result["tracks"]["fresh"]["details"], 5)
                self.assertLessEqual(ticker.now, seconds)
                self.assertEqual(result.result["pace"]["stopReason"], "time_allowance")
                receipts = [arguments["track"] for name, arguments in backend.calls if name == "record_linkedin_scan_page"]
                self.assertEqual(receipts, ["fresh", "backfill"] if look_first else ["backfill", "fresh"])


class ClickNotShownBrowser(ScriptedBrowser):
    """A browser where a click on some job titles does not show the job."""

    def __init__(self, *, not_shown, **kwargs) -> None:
        super().__init__(**kwargs)
        self.not_shown = set(not_shown)

    def command(self, op: str, **arguments):
        if op == "details" and arguments["jobId"] in self.not_shown and not arguments.get("byAddress"):
            self.commands.append((op, arguments))
            if self.ticker:
                self.ticker.now += self.seconds_per_page
            return {"auth": AUTHENTICATED, "fromList": "pane_not_ready", "leftResults": False, "unread": True}
        return super().command(op, **arguments)


class SecondOpeningTest(Sitting):
    """A job opened twice (a click that did not show it, then its address) is two job pages."""

    def openings(self, browser):
        return [(arguments["jobId"], bool(arguments.get("byAddress")))
                for op, arguments in browser.commands if op == "details"]

    def sitting(self, new, not_shown, **claim_arguments):
        backend = SyntheticScanBackend()
        opened = {job_id: {**detail(job_id), "fromList": "opened"} for job_id in new}
        for job_id in not_shown:
            opened[job_id] = detail(job_id)  # Read on its own page: not from the list.
        browser = ClickNotShownBrowser(not_shown=not_shown, searches=[search_page(new)], details=opened,
                                       **({"seconds_per_page": claim_arguments.pop("seconds_per_page"),
                                           "ticker": claim_arguments["ticker"]}
                                          if "seconds_per_page" in claim_arguments else {}))
        ticker = claim_arguments.pop("ticker", None)
        result = self.run_collector(backend, browser, claim(**claim_arguments),
                                    **({"ticker": ticker} if ticker else {}))
        return backend, browser, result

    def test_opening_the_same_job_by_its_address_counts_as_another_job_page(self) -> None:
        new = ids(100004000, 4)
        backend, browser, result = self.sitting(new, [new[1]], max_details=4, pace={"maxJobPages": 4})

        # Four job pages: the first job, the second twice, the third. The
        # fourth job waits for a later sitting.
        self.assertEqual(self.openings(browser),
                         [(new[0], False), (new[1], False), (new[1], True), (new[2], False)])
        record = result.result["pace"]
        self.assertEqual(record["jobPages"], 4)
        self.assertEqual(record["allowance"]["jobPages"], 4)
        self.assertEqual((record["jobsFromList"], record["jobsByAddress"]), (3, 1))
        self.assertEqual(result.result["collection"]["details"], 4)
        self.assertEqual(backend.completed_details, set(new[:3]))
        self.assertEqual(record["left"]["jobPages"], 1)

    def test_a_job_is_not_opened_again_once_the_job_pages_are_used_up(self) -> None:
        new = ids(100004100, 3)
        backend, browser, result = self.sitting(new, [new[1]], max_details=2, pace={"maxJobPages": 2})

        # The click on the second job was the last job page of the sitting.
        self.assertEqual(self.openings(browser), [(new[0], False), (new[1], False)])
        record = result.result["pace"]
        self.assertEqual(record["jobPages"], 2)
        self.assertEqual((record["jobsFromList"], record["jobsByAddress"]), (2, 0))
        self.assertEqual(backend.completed_details, {new[0]})
        # It was not given up on: it is still waiting to be read.
        self.assertEqual(backend.unavailable_details, set())
        self.assertEqual(record["left"]["jobPages"], 2)

    def test_a_job_is_not_opened_again_without_the_time_for_another_job_page(self) -> None:
        ticker = Ticker()
        new = ids(100004200, 4)
        # At 90 seconds a page, the search and two job pages leave under half
        # a minute of the five: not enough for another job page.
        backend, browser, result = self.sitting(new, [new[1]], max_seconds=300, seconds_per_page=90, ticker=ticker)

        self.assertEqual(self.openings(browser), [(new[0], False), (new[1], False)])
        self.assertEqual(result.result["pace"]["stopReason"], "time_allowance")
        self.assertEqual(backend.unavailable_details, set())
        self.assertLessEqual(ticker.now, 300)

    def test_a_click_that_did_not_show_the_job_twice_leaves_it_for_later(self) -> None:
        new = ids(100004300, 2)
        backend = SyntheticScanBackend()
        browser = ScriptedBrowser(searches=[search_page(new)], details={
            new[0]: {"auth": AUTHENTICATED, "fromList": "pane_not_ready", "unread": True},
            new[1]: {**detail(new[1]), "fromList": "opened"}})

        result = self.run_collector(backend, browser)

        # Both openings of the first job are counted; it is not recorded as gone.
        self.assertEqual([arguments["jobId"] for op, arguments in browser.commands if op == "details"],
                         [new[0], new[0], new[1]])
        record = result.result["pace"]
        self.assertEqual(record["jobPages"], 3)
        self.assertEqual(record["jobsFromList"] + record["jobsByAddress"], 3)
        self.assertEqual(backend.completed_details, {new[1]})
        self.assertEqual(backend.unavailable_details, set())


if __name__ == "__main__":
    unittest.main()
