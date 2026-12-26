"""The rules of one LinkedIn sitting, with injected randomness and time: nothing waits."""
from __future__ import annotations

import random
import unittest

from scripts.compass_worker.browser import BrowserError, LinkedInBrowser
from scripts.compass_worker.linkedin_pace import (
    DEFAULT_JOB_PAGES, DEFAULT_RESULT_PAGES, DEFAULT_SECONDS, HARD_JOB_PAGES, HARD_RESULT_PAGES, HARD_SECONDS,
    Pacer, ResponseGuard, SittingAllowance, SourceBackoff, refused_outright, run_record, trouble_from_auth,
)


class Clock:
    def __init__(self) -> None:
        self.now = 0.0
        self.waits: list[float] = []

    def clock(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.waits.append(seconds)
        self.now += seconds


class Cancellable:
    cancelled = False


def pacer(allowance=None, *, seed=3):
    clock = Clock()
    return Pacer(allowance or SittingAllowance(), rng=random.Random(seed), sleep=clock.sleep, clock=clock.clock), clock


class SittingAllowanceTest(unittest.TestCase):
    def test_a_task_without_an_allowance_gets_the_defaults(self) -> None:
        for task in ({}, {"payload": {}}, {"payload": {"linkedinPace": "fast"}}, None):
            with self.subTest(task=task):
                allowance = SittingAllowance.from_task(task)
                self.assertEqual((allowance.result_pages, allowance.job_pages, allowance.seconds),
                                 (DEFAULT_RESULT_PAGES, DEFAULT_JOB_PAGES, DEFAULT_SECONDS))
                self.assertEqual((allowance.result_pages, allowance.job_pages, allowance.seconds), (10, 20, 1800))

    def test_whatever_the_app_sends_the_worker_limits_hold(self) -> None:
        allowance = SittingAllowance.from_task({"payload": {"linkedinPace": {
            "maxResultPages": 500, "maxJobPages": 500, "maxSeconds": 86_400,
            "longPauses": [0, 99], "longPauseSeconds": [30, 99_999]}}})
        self.assertEqual((allowance.result_pages, allowance.job_pages, allowance.seconds),
                         (HARD_RESULT_PAGES, HARD_JOB_PAGES, HARD_SECONDS))
        self.assertEqual((allowance.result_pages, allowance.job_pages, allowance.seconds), (15, 30, 2700))
        self.assertEqual(allowance.long_pauses, (0, 6))
        self.assertEqual(allowance.long_pause_seconds, (30, 600))

    def test_a_smaller_allowance_is_kept_and_nonsense_falls_back_to_the_default(self) -> None:
        half = SittingAllowance.from_task({"payload": {"linkedinPace": {
            "maxResultPages": 5, "maxJobPages": 10, "maxSeconds": 900}}})
        self.assertEqual((half.result_pages, half.job_pages, half.seconds), (5, 10, 900))
        none = SittingAllowance.from_task({"payload": {"linkedinPace": {
            "maxResultPages": 0, "maxJobPages": 0, "maxSeconds": 0}}})
        self.assertEqual((none.result_pages, none.job_pages, none.seconds), (0, 0, 0))
        odd = SittingAllowance.from_task({"payload": {"linkedinPace": {
            "maxResultPages": -1, "maxJobPages": True, "maxSeconds": "1800",
            "longPauses": [3, 1], "longPauseSeconds": [60]}}})
        self.assertEqual((odd.result_pages, odd.job_pages, odd.seconds), (10, 20, 1800))
        self.assertEqual((odd.long_pauses, odd.long_pause_seconds), ((1, 3), (60, 240)))

    def test_the_tasks_own_budgets_can_only_lower_the_allowance(self) -> None:
        allowance = SittingAllowance()
        self.assertEqual(allowance.limit({"maxPages": 32, "maxDetailFetches": 300, "maxDurationSeconds": 9000}),
                         (10, 20, 1800))
        self.assertEqual(allowance.limit({"maxPages": 4, "maxDetailFetches": 0, "maxDurationSeconds": 240}),
                         (4, 0, 240))
        self.assertEqual(allowance.limit(None), (10, 20, 1200))
        self.assertEqual(allowance.limit({"maxPages": -3, "maxDetailFetches": "many"}), (10, 20, 1200))


class PacerTest(unittest.TestCase):
    def test_the_gaps_are_short_uneven_and_bounded(self) -> None:
        subject, _clock = pacer()
        gaps = [subject.gap_seconds() for _ in range(2000)]
        self.assertTrue(all(0.6 <= gap <= 9.0 for gap in gaps))
        self.assertGreater(len({round(gap, 2) for gap in gaps}), 300)
        median = sorted(gaps)[len(gaps) // 2]
        self.assertTrue(1.6 < median < 2.9)
        # Skewed: a long gap now and then, never a fixed beat.
        self.assertGreater(sum(gap > 4.5 for gap in gaps), 40)
        self.assertGreater(sum(gap < 1.3 for gap in gaps), 100)

    def test_a_sitting_takes_its_long_breaks_and_no_more(self) -> None:
        for seed in range(25):
            with self.subTest(seed=seed):
                subject, clock = pacer(seed=seed)
                for _ in range(60):
                    subject.between_pages(None, 1800 - clock.now)
                self.assertTrue(1 <= len(subject.long_pauses) + subject.skipped_long_pauses <= 3)
                self.assertTrue(all(60 <= pause <= 240 for pause in subject.long_pauses))
                self.assertEqual(len(subject.gaps) + len(subject.long_pauses) + subject.skipped_long_pauses, 60)
                self.assertAlmostEqual(clock.now, sum(subject.gaps) + sum(subject.long_pauses), delta=1.0)

    def test_a_short_sitting_takes_no_long_break(self) -> None:
        subject, clock = pacer(SittingAllowance(seconds=540))
        for _ in range(40):
            subject.between_pages(None, 540)
        self.assertEqual(subject.long_pauses, [])
        self.assertLess(clock.now, 40 * 9.0 + 1)

    def test_a_break_that_would_use_up_the_sitting_is_not_taken(self) -> None:
        subject, clock = pacer(SittingAllowance(long_pauses=(6, 6)))
        for _ in range(80):
            subject.between_pages(None, 150)
        self.assertEqual(subject.long_pauses, [])
        self.assertEqual(subject.skipped_long_pauses, 6)
        self.assertEqual(subject.record()["longPauses"], {"count": 0, "totalSeconds": 0, "skipped": 6})

    def test_no_wait_is_started_that_the_sitting_has_no_time_for(self) -> None:
        subject, clock = pacer(SittingAllowance(seconds=300))
        subject.between_pages(None, 3)
        self.assertEqual((subject.gaps, clock.waits), ([], []))

    def test_a_lost_lease_ends_a_wait_within_a_second(self) -> None:
        control = Cancellable()
        subject, clock = pacer(SittingAllowance(long_pauses=(1, 1), long_pause_seconds=(200, 200)))
        original = clock.sleep

        def sleep(seconds):
            original(seconds)
            if clock.now >= 3:
                control.cancelled = True

        subject.sleep = sleep
        with self.assertRaisesRegex(BrowserError, "lease lost"):
            for _ in range(40):
                subject.between_pages(control, 1800)
        self.assertTrue(all(wait <= 1.0 for wait in clock.waits))

    def test_a_sitting_waits_a_little_before_it_opens_anything(self) -> None:
        waits = []
        for seed in range(40):
            subject, clock = pacer(seed=seed)
            subject.before_first_page(None, 1800)
            self.assertEqual(subject.start_wait, subject.record()["startWaitSeconds"])
            self.assertTrue(0 <= subject.start_wait <= 45)
            self.assertAlmostEqual(clock.now, subject.start_wait, delta=1.0)
            waits.append(subject.start_wait)
        # A different wait from one sitting to the next, across the whole range.
        self.assertGreater(len(set(waits)), 30)
        self.assertLess(min(waits), 10)
        self.assertGreater(max(waits), 35)

    def test_the_wait_before_the_first_page_leaves_the_later_gaps_alone(self) -> None:
        waited, _ = pacer(seed=5)
        direct, _ = pacer(seed=5)
        waited.before_first_page(None, 1800)
        for subject in (waited, direct):
            for _ in range(30):
                subject.between_pages(None, 1800)
        self.assertEqual((waited.gaps, waited.long_pauses), (direct.gaps, direct.long_pauses))

    def test_a_short_sitting_or_one_with_little_time_left_starts_at_once(self) -> None:
        short, short_clock = pacer(SittingAllowance(seconds=540))
        short.before_first_page(None, 540)
        late, late_clock = pacer()
        late.before_first_page(None, 290)
        for subject, clock in ((short, short_clock), (late, late_clock)):
            self.assertIsNone(subject.start_wait)
            self.assertIsNone(subject.record()["startWaitSeconds"])
            self.assertEqual(clock.waits, [])

    def test_a_lost_lease_ends_the_wait_before_the_first_page(self) -> None:
        control = Cancellable()
        subject, clock = pacer(seed=1)
        original = clock.sleep

        def sleep(seconds):
            original(seconds)
            control.cancelled = True

        subject.sleep = sleep
        with self.assertRaisesRegex(BrowserError, "lease lost"):
            subject.before_first_page(control, 1800)
        self.assertLessEqual(clock.now, 1.0)

    def test_the_same_seed_gives_the_same_sitting(self) -> None:
        first, _ = pacer(seed=11)
        second, _ = pacer(seed=11)
        other, _ = pacer(seed=12)
        for subject in (first, second, other):
            for _ in range(30):
                subject.between_pages(None, 1800)
        self.assertEqual((first.gaps, first.long_pauses), (second.gaps, second.long_pauses))
        self.assertNotEqual(first.gaps, other.gaps)


class ResponseGuardTest(unittest.TestCase):
    def page(self, **changes):
        return {"status": 200, "commitMs": 500, "complete": True, "refused": 0, "serverErrors": 0, **changes}

    def test_a_refusal_ends_the_sitting_at_once(self) -> None:
        for response in (self.page(status=403), self.page(status=429), self.page(status=999), self.page(refused=1)):
            with self.subTest(response=response):
                guard = ResponseGuard()
                self.assertIsNone(guard.observe(self.page()))
                self.assertEqual(guard.observe(response), "refused")
                self.assertEqual(guard.record()["refused"], 1)

    def test_the_first_slow_page_is_chance_and_the_second_ends_the_sitting(self) -> None:
        guard = ResponseGuard()
        self.assertIsNone(guard.observe(self.page(commitMs=12_001)))
        for _ in range(20):
            self.assertIsNone(guard.observe(self.page(commitMs=11_999)))
        self.assertEqual(guard.observe(self.page(complete=False)), "slow")
        self.assertEqual(guard.record(), {"pages": 22, "slow": 2, "refused": 0, "errors": 0})

    def test_the_second_server_error_ends_the_sitting(self) -> None:
        guard = ResponseGuard()
        self.assertIsNone(guard.observe(self.page(status=502)))
        self.assertIsNone(guard.observe(self.page()))
        self.assertEqual(guard.observe(self.page(serverErrors=3)), "errors")

    def test_a_page_with_nothing_reported_is_ignored(self) -> None:
        guard = ResponseGuard()
        for response in (None, "429", {}, {"status": None, "commitMs": None, "complete": None}):
            self.assertIsNone(guard.observe(response))
        self.assertEqual(guard.record(), {"pages": 0, "slow": 0, "refused": 0, "errors": 0})

    def test_the_message_never_claims_more_than_happened(self) -> None:
        self.assertIn("refused", str(SourceBackoff("refused")))
        self.assertIn("slowly", str(SourceBackoff("slow")))
        self.assertEqual(SourceBackoff("anything else").kind, "errors")


class TroubleTest(unittest.TestCase):
    def test_what_kind_of_sign_in_trouble_a_page_showed(self) -> None:
        cases = [
            ({"challenge": True, "pathname": "/checkpoint/challenge/x"}, "challenge"),
            ({"challenge": True, "pathname": "/jobs/search/"}, "challenge"),
            ({"challenge": True}, "challenge"),
            ({"challenge": True, "pathname": "/login", "title": "Security Verification | LinkedIn"}, "challenge"),
            ({"challenge": True, "pathname": "/login"}, "signed_out"),
            ({"challenge": True, "pathname": "/uas/login"}, "signed_out"),
            ({"challenge": True, "pathname": "/authwall"}, "signed_out"),
            ({"challenge": False, "authenticated": False}, "signed_out"),
            ({"challenge": False, "authenticated": True, "identityMatched": False}, "different_account"),
            (None, "signed_out"),
        ]
        for evidence, expected in cases:
            with self.subTest(evidence=evidence):
                self.assertEqual(trouble_from_auth(evidence), expected)

    def test_a_bare_refusal_is_not_a_sign_out_but_a_check_always_wins(self) -> None:
        self.assertTrue(refused_outright({"status": 429}, {"authenticated": False, "challenge": False}))
        self.assertTrue(refused_outright({"status": 999}, None))
        self.assertFalse(refused_outright({"status": 999}, {"challenge": True}))
        self.assertFalse(refused_outright({"status": 200}, {"challenge": False}))
        self.assertFalse(refused_outright(None, {"challenge": False}))

    def test_a_refused_request_on_a_page_counts_like_a_refused_page(self) -> None:
        # The browser stops at a refusal, so it may not have read who is signed
        # in. That is still a refusal, not a sign-out, unless a check is shown.
        unnamed = {"authenticated": False, "challenge": False, "identities": []}
        self.assertTrue(refused_outright({"status": 200, "refused": 1}, unnamed))
        self.assertTrue(refused_outright({"status": None, "refused": 3}, unnamed))
        self.assertFalse(refused_outright({"status": 200, "refused": 0}, unnamed))
        self.assertFalse(refused_outright({"status": 200, "refused": True}, unnamed))
        self.assertFalse(refused_outright({"status": 200, "refused": 2}, {"challenge": True}))


class RunRecordTest(unittest.TestCase):
    def test_a_sitting_that_never_opened_a_browser_still_has_a_record(self) -> None:
        record = run_record(allowance=SittingAllowance(), counters={}, jobs_from_list=0, jobs_by_address=0,
                            seconds=0.4, pacer=None, guard=None, browser=None,
                            stop_reason="connection_refused", trouble=None)
        self.assertEqual(record["stopReason"], "connection_refused")
        self.assertEqual((record["resultPages"], record["jobPages"], record["seconds"]), (0, 0, 0))
        self.assertIsNone(record["connection"])
        self.assertIsNone(record["left"])

    def test_the_record_says_how_often_the_account_menu_was_opened(self) -> None:
        # One opening in a reading is the quiet case; one per page means the
        # browser's session cookie could not be read. The record shows which.
        browser = LinkedInBrowser(endpoint="ws://127.0.0.1:9/devtools/browser/none")
        browser._add_pace({"clicks": 2, "accountMenus": 1, "pointerMoves": 7})
        browser._add_pace({"clicks": 1, "accountMenus": 0})
        browser._add_pace({"clicks": 2, "accountMenus": "many"})
        self.assertEqual((browser.pace["commands"], browser.pace["clicks"], browser.pace["accountMenus"]), (3, 5, 1))
        record = run_record(allowance=SittingAllowance(), counters={"pages": 3}, jobs_from_list=0, jobs_by_address=0,
                            seconds=40, pacer=None, guard=None, browser=browser,
                            stop_reason="finished", trouble=None)
        self.assertEqual(record["onPage"]["accountMenus"], 1)


if __name__ == "__main__":
    unittest.main()
