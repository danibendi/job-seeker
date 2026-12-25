from __future__ import annotations

from pathlib import Path
import re
import shutil
import subprocess
import unittest

from scripts.compass_worker.browser import BROWSER_METHODS


ROOT = Path(__file__).resolve().parents[2]


class LinkedInBrowserExpressionTest(unittest.TestCase):
    def chrome(self) -> str:
        chrome = shutil.which("google-chrome") or shutil.which("chromium")
        if not chrome:
            self.skipTest("Chrome is required for the real DOM fixture")
        return chrome

    def test_generated_dom_expressions_and_description_boundaries(self) -> None:
        chrome = self.chrome()
        completed = subprocess.run(
            [
                "node",
                str(ROOT / "tests/fixtures/verify-linkedin-dom.mjs"),
                str(ROOT / "scripts/compass_worker/linkedin_browser.mjs"),
                chrome,
            ],
            cwd=ROOT,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr[-1000:])

    def test_media_blocking_uses_resource_types_and_preserves_functional_dom(self) -> None:
        completed = subprocess.run(
            [
                "node",
                str(ROOT / "tests/fixtures/verify-linkedin-media-blocking.mjs"),
                str(ROOT / "scripts/compass_worker/linkedin_browser.mjs"),
                self.chrome(),
            ],
            cwd=ROOT,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr[-1000:])

    def pace_check(self, *scenarios: str, timeout: int = 150) -> None:
        # The real reader in a real browser against a fictional, LinkedIn-shaped
        # page served inside that browser. No request leaves the machine.
        completed = subprocess.run(
            [
                "node",
                str(ROOT / "tests/fixtures/verify-linkedin-pace.mjs"),
                str(ROOT / "scripts/compass_worker/linkedin_browser.mjs"),
                self.chrome(),
                *scenarios,
            ],
            cwd=ROOT,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
            check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr[-1000:])

    def test_reader_uses_real_pointer_and_wheel_input_on_a_linkedin_shaped_page(self) -> None:
        self.pace_check("reading")

    def test_nothing_is_opened_pressed_or_scrolled_after_a_refusal(self) -> None:
        # A refused page, a refused request behind a job the reader clicked,
        # and a refusal that arrives while the reader is idle.
        self.pace_check("refused-page", "refused-pane", "refused-between-commands", timeout=90)

    def test_a_page_counts_as_signed_in_only_in_english_and_with_evidence_of_whose_account_it_is(self) -> None:
        # The evidence is the name on the page itself or, in a reading, the
        # name read on an earlier page while the session cookie is unchanged.
        # Also here: a list that will not scroll by wheel is left, a covered
        # control is not pressed, and a command stops at its time limit.
        # Each case is a session of its own, so none can lean on what an
        # earlier one left in the browser: a page in another language, a page
        # with no name, a browser with no session cookie, and another account.
        self.pace_check("evidence", "evidence-translated", "evidence-nameless", "evidence-no-cookie",
                        "evidence-other-account", timeout=150)

    def test_a_check_that_appears_while_the_reader_works_ends_the_reading_there(self) -> None:
        # The page turns into a check under a click, part-way down a list,
        # part-way through a job, and while the reader is idle. At most one
        # more pointer or wheel event follows; nothing is opened afterwards,
        # what the command had read is not handed over, and every later
        # command answers the same and touches nothing.
        self.pace_check("check-click", "check-mid-scroll", "check-mid-job", "check-between-commands", timeout=120)

    def test_a_reader_told_to_end_stops_scrolling_and_still_closes_its_tab(self) -> None:
        # The signal the worker sends when it stops waiting for a command, and
        # the system sends when it stops the worker: the reader stops where it
        # is (at most one more event reaches the page), does nothing for later
        # commands, and still answers the last question and closes its tab.
        self.pace_check("signalled-mid-scroll", timeout=60)

    def test_stale_blocking_request_is_benign_but_other_cdp_errors_fail(self) -> None:
        completed = subprocess.run(
            [
                "node",
                str(ROOT / "tests/fixtures/verify-linkedin-blocking-race.mjs"),
                str(ROOT / "scripts/compass_worker/linkedin_browser.mjs"),
            ],
            cwd=ROOT,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=20,
            check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr[-1000:])

    def scripted_browser_check(self, *parts: str) -> None:
        # No Chrome: a local stand-in plays the browser, so the check decides
        # exactly what the browser reports and counts everything asked of it.
        completed = subprocess.run(
            [
                "node",
                str(ROOT / "tests/fixtures/verify-linkedin-fake-browser.mjs"),
                str(ROOT / "scripts/compass_worker/linkedin_browser.mjs"),
                *parts,
            ],
            cwd=ROOT,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr[-1000:])

    def test_a_scripted_browser_shows_the_time_limit_the_exact_clock_and_which_hosts_refuse(self) -> None:
        # On the test clock the reader's waits are exact and take no real
        # time; a command ends at the time it was given; and a refusal from
        # linkedin.com or a name under it, at any moment, is the last thing
        # the reader acts on.
        self.scripted_browser_check("clock", "refusals")

    def test_the_account_name_is_kept_between_pages_only_while_the_session_cookie_is_unchanged(self) -> None:
        # The account menu is opened once in a reading, not on every page. The
        # name read there is given to a later page only while the browser's
        # session cookie is the same; with another cookie, none, an unreadable
        # one, after a check or a page in another language, and always in a
        # sign-in session, the menu is opened again. Neither the cookie nor
        # its hash appears in anything the reader writes.
        self.scripted_browser_check("account")

    def test_a_sign_in_page_or_a_check_stops_the_reading_for_good(self) -> None:
        # The browser reports that the page went to a sign-in page or a check,
        # or the page turns into one with no new page loaded: mid-scroll,
        # mid-job and between commands. The reader sends at most one more
        # input event, opens nothing, gives back nothing it had read, and
        # answers every later command with the same trouble. A frame inside
        # the page that goes elsewhere is not the page.
        self.scripted_browser_check("stop")

    def test_the_readers_last_answer_and_its_closed_tab(self) -> None:
        # Before the session ends the worker asks once more: a refusal or a
        # check that came after the last answer is reported then, and the
        # question touches nothing. Closing has its own short time, also after
        # a command ran out of time, and says whether the browser confirmed
        # that the tab is gone. A reader told to end by a signal stops where
        # it is, still answers both, and closes its own tab when nobody asks.
        self.scripted_browser_check("ending")

    def test_the_worker_accepts_every_browser_method_the_reader_may_name(self) -> None:
        # The reader names the browser method that failed, from a fixed list.
        # The worker keeps that name only when its own list has it too.
        source = (ROOT / "scripts/compass_worker/linkedin_browser.mjs").read_text(encoding="utf-8")
        listed = re.search(r"const diagnosticMethods = new Set\(\[([^\]]+)\]\)", source)
        self.assertIsNotNone(listed)
        methods = set(re.findall(r"'([A-Za-z.]+)'", listed.group(1)))
        self.assertIn("Network.getCookies", methods)
        self.assertEqual(methods - BROWSER_METHODS, set())


if __name__ == "__main__":
    unittest.main()
