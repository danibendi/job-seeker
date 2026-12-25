"""One paced LinkedIn sitting: what it reads first, where it stops, what it records.

Everything is synthetic: an injected app, a scripted browser, a clock and waits
that tests move by hand. No network, no account and no page content.
"""
from __future__ import annotations

import json
from urllib.parse import parse_qs, urlsplit
import unittest

from scripts.compass_worker import linkedin as linkedin_module
from scripts.compass_worker.browser import BrowserError, ConnectionRefused
from scripts.compass_worker.client import ApiError
from tests.python.test_linkedin_collector import (
    AUTHENTICATED, EXPECTED_NAME, CollectorHarness, Control, ScriptedBrowser,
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

        result = self.run_collector(backend, browser, claim(max_pages=4, max_details=4))

        searches = [command for command in browser.commands if command[0] == "search"]
        # The first page is the daily look, the second the first pass: the same
        # search, one asking for a day's postings and the other for thirty days'.
        self.assertAlmostEqual(
            lookback(searches[1]) - lookback(searches[0]),
            linkedin_module.LINKEDIN_BOOTSTRAP_LOOKBACK_SECONDS - linkedin_module.LINKEDIN_DAILY_LOOKBACK_SECONDS,
            delta=5)
        receipts = [arguments["track"] for name, arguments in backend.calls if name == "record_linkedin_scan_page"]
        self.assertEqual(receipts, ["fresh", "backfill"])
        self.assertEqual(result.result["tracks"], {"fresh": {"pages": 1, "details": 2},
                                                   "backfill": {"pages": 1, "details": 2}})
        # The early look has half the job pages (2 of 4). The new role it left
        # is read next, before any older one, then the first pass goes on.
        reads = [arguments["jobId"] for op, arguments in browser.commands if op == "details"]
        self.assertEqual(reads, [new[0], new[1], new[2], old[0]])
        self.assertEqual([command[0] for command in browser.commands],
                         ["search", "details", "details", "details", "search", "details"])
        # The sitting still belongs to the first pass, which is not finished.
        self.assertEqual(result.result["active_phase"], "bootstrap_30d")
        self.assertEqual(result.result["pace"]["stopReason"], "job_allowance")
        self.assertEqual(result.result["pace"]["left"], {"jobPages": 2, "searches": 1})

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
            "connection", "browser", "startSeconds"})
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


if __name__ == "__main__":
    unittest.main()
