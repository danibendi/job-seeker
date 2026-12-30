from __future__ import annotations

from pathlib import Path
import re
import shutil
import subprocess
import unittest

from scripts.compass_worker import browser as browser_module, linkedin as linkedin_module
from scripts.compass_worker.browser import BROWSER_METHODS


ROOT = Path(__file__).resolve().parents[2]
# Lines every headless Chrome prints on a machine without a usable session bus
# (CI runners). Without them, the end of a failed check's output is its reason.
CHROME_BUS_NOISE = re.compile(r"^\[[\d:/.]+:ERROR:dbus/[\w./]+:\d+\] Failed to connect to the bus: ")


def failure(stderr: str) -> str:
    """The end of a failed check's output, without Chrome's bus noise."""
    lines = [line for line in stderr.splitlines() if line.strip() and not CHROME_BUS_NOISE.match(line)]
    return "\n".join(lines)[-3000:]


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
            timeout=120,
            check=False,
        )
        self.assertEqual(completed.returncode, 0, failure(completed.stderr))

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
            timeout=120,
            check=False,
        )
        self.assertEqual(completed.returncode, 0, failure(completed.stderr))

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
        self.assertEqual(completed.returncode, 0, failure(completed.stderr))

    def test_reader_uses_real_pointer_and_wheel_input_on_a_linkedin_shaped_page(self) -> None:
        self.pace_check("reading")

    def test_nothing_is_opened_pressed_or_scrolled_after_a_refusal(self) -> None:
        # A refused page, a refused request behind a job the reader clicked,
        # and a refusal that arrives while the reader is idle.
        self.pace_check("refused-page", "refused-pane", "refused-between-commands", timeout=90)

    def test_a_page_counts_as_signed_in_only_in_english_and_with_evidence_of_whose_account_it_is(self) -> None:
        # The evidence is the name on the page itself or, in a reading, the
        # name read on an earlier page while the session cookie is unchanged.
        # A covered control is not pressed. Each case is a session of its own,
        # so none can lean on what an earlier one left in the browser: a page
        # in another language, a page with no name, a browser with no session
        # cookie (nobody is signed in, whatever the page shows), and a page
        # that names another account than the one the worker expects.
        self.pace_check("evidence", "evidence-translated", "evidence-nameless", "evidence-covered-menu", "evidence-no-cookie",
                        "evidence-other-account", timeout=150)

    def test_a_reading_goes_on_only_in_the_session_and_for_the_account_it_began_with(self) -> None:
        # The session cookie goes between two commands, or while a list is
        # being scrolled: the reading ends as signed out, with at most the one
        # event that was already on its way. The account the worker expects is
        # compared whatever its letter case and spacing; a reading the worker
        # named no account for asks the browser for nothing.
        self.pace_check("evidence-cookie-removed", "evidence-cookie-removed-mid-scroll",
                        "evidence-expected-other-account", "evidence-no-expected-account", timeout=150)

    def test_a_list_the_wheel_does_not_reach_is_left_and_a_command_stops_at_its_time_limit(self) -> None:
        self.pace_check("stuck-list-and-time", timeout=90)

    def test_forgetting_the_session_removes_the_session_cookie_and_no_other(self) -> None:
        # Before a sign-in that has to be seen to happen: done through the
        # browser alone, with no page asked for, and never in a reading.
        self.pace_check("forget-session", timeout=90)

    def test_a_sign_in_that_reads_no_account_says_what_each_step_found(self) -> None:
        # Counts and yes/no answers about the page's header, its navigation
        # and the open account menu, never a name; the diagnostic opens the
        # menu itself at most once a session and closes it again.
        self.pace_check("signin-diagnosis", timeout=120)

    def test_the_sign_in_page_waits_for_its_form_and_says_what_another_page_showed(self) -> None:
        # A form drawn a moment after the page loads is waited for, only
        # looking; a page shaped like a remembered-account page is not taken
        # for the form, and says what it showed in yes/no answers, no words.
        self.pace_check("signin-page", timeout=90)

    def test_a_reading_waits_for_a_navigation_drawn_late_before_reading_the_account(self) -> None:
        # The navigation appears seconds after the page loads: the reading
        # waits for it, only looking, and reads the page instead of stopping
        # as signed out.
        self.pace_check("evidence-late-navigation", timeout=90)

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
        self.pace_check("signalled-mid-scroll", timeout=90)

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
        self.assertEqual(completed.returncode, 0, failure(completed.stderr))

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
        self.assertEqual(completed.returncode, 0, failure(completed.stderr))

    def test_a_scripted_browser_shows_the_time_limit_the_exact_clock_and_which_hosts_refuse(self) -> None:
        # On the test clock the reader's waits are exact and take no real
        # time; a command ends at the time it was given; and a refusal from
        # linkedin.com or a name under it, at any moment, is the last thing
        # the reader acts on.
        self.scripted_browser_check("clock", "refusals")

    def test_the_account_name_is_kept_between_pages_only_while_the_session_cookie_is_unchanged(self) -> None:
        # The account menu is opened once in a reading, not on every page. The
        # name read there is given to a later page only while the browser's
        # session cookie is the same. In a reading, another cookie or none
        # ends the reading, as does another account's name, and a cookie the
        # browser will not name is never taken for "unchanged". In a sign-in
        # session, which the owner drives, the menu is opened again instead.
        # Neither the cookie nor its hash appears in anything the reader writes.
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

    def test_a_fresh_sign_in_starts_from_a_browser_nobody_is_signed_in_to(self) -> None:
        # The session cookie is removed through the browser, and the reader
        # says it is gone only when the browser then says so.
        self.scripted_browser_check("fresh")

    def test_the_worker_accepts_every_browser_method_the_reader_may_name(self) -> None:
        # The reader names the browser method that failed, from a fixed list.
        # The worker keeps that name only when its own list has it too.
        source = (ROOT / "scripts/compass_worker/linkedin_browser.mjs").read_text(encoding="utf-8")
        listed = re.search(r"const diagnosticMethods = new Set\(\[([^\]]+)\]\)", source)
        self.assertIsNotNone(listed)
        methods = set(re.findall(r"'([A-Za-z.]+)'", listed.group(1)))
        self.assertIn("Network.getCookies", methods)
        self.assertEqual(methods - BROWSER_METHODS, set())

    def test_the_reader_never_takes_longer_to_end_than_the_worker_waits_for_it(self) -> None:
        # The reader's own times for its last answer and for closing its tab
        # are read from its source. Each is within what the worker gives it,
        # the worker waits longer than it gave, a reader left alone does not
        # close its tab in the middle of the worker's ending, and a reading
        # keeps enough of its time for all of it.
        source = (ROOT / "scripts/compass_worker/linkedin_browser.mjs").read_text(encoding="utf-8")

        def own(name: str) -> int:
            found = re.search(rf"\nconst {name} = testMode \? [^:\n]+ : ([\d_]+);", source)
            self.assertIsNotNone(found, name)
            return int(found.group(1).replace("_", ""))

        last_question, closing, alone = own("lastQuestionMs"), own("closeMs"), own("aloneMs")
        # Closing may take a last look at the page first: a quarter more.
        self.assertIn("closeMs * 1.25", source)
        self.assertLessEqual(last_question, browser_module.ACKNOWLEDGE_BUDGET_MS)
        self.assertLess(browser_module.ACKNOWLEDGE_BUDGET_MS, browser_module.ACKNOWLEDGE_SECONDS * 1000)
        self.assertLessEqual(closing * 1.25, browser_module.CLOSE_BUDGET_MS)
        self.assertLess(browser_module.CLOSE_BUDGET_MS, browser_module.CLOSE_SECONDS * 1000)
        self.assertEqual(browser_module.ENDING_SECONDS, browser_module.ACKNOWLEDGE_SECONDS
                         + browser_module.CLOSE_SECONDS + browser_module.EXIT_SECONDS)
        self.assertGreater(alone, browser_module.ENDING_SECONDS * 1000)
        self.assertGreaterEqual(linkedin_module.CLOSING_SECONDS, browser_module.ENDING_SECONDS)
        # One look is never longer than the last question, and looking again
        # ends: a page that stops answering costs a bounded time with nothing sent.
        self.assertLessEqual(own("lookMs"), last_question)
        self.assertLessEqual(own("lookAgainMs") + own("lookMs"), 15_000)


if __name__ == "__main__":
    unittest.main()
