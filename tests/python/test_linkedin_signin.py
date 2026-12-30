from __future__ import annotations

from datetime import datetime, timezone
import os
import unittest
from unittest.mock import MagicMock, patch

from scripts.compass_worker import __main__ as worker_main
from scripts.compass_worker import browser as browser_module
from scripts.compass_worker.browser import BrowserError, CloudBrowser, CloudLifecycleUncertain, ConnectionRefused
from scripts.compass_worker.client import TaskClaim
from scripts.compass_worker.linkedin import SearchRoutingAdapter, expected_account_name
from scripts.compass_worker.linkedin_signin import (
    LinkedInSignin, left_sign_in, live_view_link, single_identity)

LIVE = "https://live.browser-use.com/?session=fictional#token=fictional-secret"
SIGNED_IN = {"authenticated": True, "challenge": False, "identities": ["Alex Morgan"], "pathname": "/jobs/", "linkedin": True}
LOGIN_PAGE = {"signInForm": True, "authenticated": False, "challenge": True, "identities": [], "pathname": "/login/en-us/", "linkedin": True}
FEED_PHONE = {"authenticated": False, "challenge": False, "identities": [], "pathname": "/feed/", "linkedin": True}
# The provider's report for a home-type connection in the fictional country "zz".
MANAGED = {"mode": "managed", "country": "zz", "exitIp": "203.0.113.7"}
# What every report of a session's ending says about the profile's browsers.
# A hosted session that got as far as its browser first finished stopping any
# an earlier session left (the sweep), and its own browser is confirmed gone.
HOSTED_DONE = {"browser_closed": True, "swept": True}
# A browser on the worker's own computer has nothing it could sweep.
LOCAL_DONE = {"browser_closed": True, "swept": False}
# A session that ended before it reached its sweep started no browser.
NOTHING_STARTED = {"browser_closed": True, "swept": False}


def allocation_recorder(sent):
    """A stand-in for CloudBrowser.request that records each allocation request's body."""
    def request(method, path, body=None):
        if path.endswith("/proxy"):
            return MANAGED
        sent.append(body)
        return {"id": "browser-1"}
    return request


def signin_claim(**payload) -> TaskClaim:
    return TaskClaim(task={"id": "signin-task", "kind": "linkedin_signin", "executor": "codex", "attemptCount": 1,
                           "payload": {"windowSeconds": 120, "mode": "connect", **payload}, "checkpoint": {}},
                     claim_token="synthetic-claim-token", lease_expires_at=None, heartbeat_interval_seconds=30)


class Control:
    def __init__(self):
        self.cancelled = False


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += max(seconds, 0.01)


class Browser:
    """A hosted browser that answers probes from a script and records its lifecycle."""

    def __init__(self, probes, *, cloud=True, desktop=None, control=None, cancel_after=None,
                 clock=None, probe_cost=0.0, login_error=False, stop_uncertain=False, start_uncertain=False,
                 connection=None, tab_open=False, forget=None, held=None, on_command=None, opened=None):
        self.start_uncertain = start_uncertain
        # The reader's answer when asked to open the sign-in page.
        self.opened = opened
        # A local reader whose tab was not confirmed closed.
        self.tab_open = tab_open
        # The reader's answer when asked to remove LinkedIn's session cookie.
        self.forget = {"forgotten": True, "removed": 1} if forget is None else forget
        # What the provider's last report, read as the session ends, says of the connection.
        self.held = held
        self.on_command = on_command
        # Whether this worker finished stopping the sign-in browsers earlier
        # sessions may have left on the profile, as the real browser notes it.
        self.swept = False
        self.probes = list(probes)
        self.clock, self.probe_cost = clock, probe_cost
        self.login_error, self.stop_uncertain = login_error, stop_uncertain
        self.process = None
        self.desktop = desktop
        self.cloud = type("Cloud", (), {"browser_id": None})() if cloud else None
        self.live_url = LIVE if cloud else None
        # As the worker's own browser records it once the session has started:
        # the home-type connection the provider confirmed, or a local browser.
        self.confirmed = connection if connection is not None else (
            {"mode": "managed", "country": "zz", "addressTag": "0123456789ab", "addressStable": None} if cloud
            else {"mode": "local", "country": None, "addressTag": None, "addressStable": None})
        self.connection = None
        self.commands = []
        self.entered = self.exited = False
        self.usage = {"id": "11111111-1111-4111-8111-111111111111", "status": "stopped", "browserCost": "0.01", "proxyCost": "0"}
        self.control, self.cancel_after = control, cancel_after

    @property
    def closed(self):
        """As the real browser says it: the hosted browser's stop, or the local reader's tab."""
        if not self.entered:
            return True
        if self.cloud is not None:
            return self.exited and not self.stop_uncertain and not self.start_uncertain
        return self.exited and not self.tab_open

    def __enter__(self):
        self.entered = True
        # A hosted browser sweeps before it allocates its own.
        self.swept = self.cloud is not None
        if self.start_uncertain:
            raise CloudLifecycleUncertain("allocation returned no usable ID")
        if self.cloud is not None:
            self.cloud.browser_id = "browser-1"
        self.connection = self.confirmed or None
        return self

    def __exit__(self, *_args):
        self.exited = True
        if self.held is not None and isinstance(self.connection, dict):
            self.connection = {**self.connection, "held": self.held}
        if self.stop_uncertain:
            raise CloudLifecycleUncertain("stop not confirmed", "browser-1")
        if self.cloud is not None:
            self.cloud.browser_id = None

    def command(self, op, **_arguments):
        self.commands.append(op)
        if self.on_command is not None:
            self.on_command(op)
        if op == "forget_session":
            if isinstance(self.forget, Exception):
                raise self.forget
            return self.forget
        if op == "login" and self.login_error:
            raise BrowserError("LinkedIn browser: browser_navigation_failed")
        if op == "probe":
            if self.clock is not None:
                self.clock.now += self.probe_cost
            if self.cancel_after is not None and self.commands.count("probe") >= self.cancel_after:
                self.control.cancelled = True
            return self.probes.pop(0) if self.probes else LOGIN_PAGE
        if op == "desktop":
            return self.desktop if self.desktop is not None else LOGIN_PAGE
        if op == "login" and self.opened is not None:
            return self.opened
        return {"loginPage": True}


CLOSED = Browser.closed


class Mcp:
    def __init__(self, window_seconds=120, clock=None, open_delay=0.0):
        self.calls = []
        self.window_seconds = window_seconds
        self.clock, self.open_delay = clock, open_delay

    def call(self, name, **arguments):
        self.calls.append((name, arguments))
        if name == "open_linkedin_signin" and self.clock is not None:
            self.clock.now += self.open_delay
        if name == "open_linkedin_signin":
            return {"expires_at": "2030-01-01T00:00:00Z", "window_seconds": self.window_seconds}
        return {"status": "ok"}


def adapter(browser, mcp, clock, wall_clock=None):
    return LinkedInSignin("https://synthetic.invalid", browser_factory=lambda **_kwargs: browser,
                          mcp_factory=lambda *_args: mcp, clock=clock, sleep=clock.sleep, probe_seconds=4,
                          **({"wall_clock": wall_clock} if wall_clock else {}))


class LinkedInSigninTest(unittest.TestCase):
    def test_live_view_link_fits_the_phone_and_keeps_the_token(self):
        link = live_view_link(LIVE)
        self.assertIn("fit=1", link.split("#")[0])
        self.assertTrue(link.endswith("#token=fictional-secret"))
        self.assertEqual(live_view_link(link).count("fit=1"), 1)
        # No tab bar to close LinkedIn's tab with, and no toolbar.
        self.assertIn("ui=false", link.split("#")[0])
        self.assertEqual(live_view_link(link.replace("ui=false", "ui=true")).count("ui="), 1)
        self.assertIn("ui=false", live_view_link(link.replace("ui=false", "ui=true")))
        with self.assertRaises(BrowserError):
            live_view_link("http://live.browser-use.com/")

    def test_identity_rules(self):
        self.assertEqual(single_identity(SIGNED_IN), "Alex Morgan")
        self.assertIsNone(single_identity({**SIGNED_IN, "identities": ["A", "B"]}))
        self.assertIsNone(single_identity({**SIGNED_IN, "challenge": True}))
        self.assertTrue(left_sign_in(FEED_PHONE))
        self.assertFalse(left_sign_in(LOGIN_PAGE))
        self.assertFalse(left_sign_in({**FEED_PHONE, "linkedin": False, "pathname": "/v3/signin/identifier"}))

    def test_connects_after_the_owner_signs_in_and_stops_the_browser_first(self):
        clock, mcp = Clock(), Mcp()
        browser = Browser([LOGIN_PAGE, LOGIN_PAGE, SIGNED_IN])
        result = adapter(browser, mcp, clock).run(signin_claim(), Control())
        self.assertEqual(result.status, "succeeded")
        self.assertTrue(result.cleanup_confirmed)
        self.assertTrue(browser.exited)
        self.assertEqual([name for name, _ in mcp.calls], ["open_linkedin_signin", "finish_linkedin_signin"])
        self.assertIn("fit=1", mcp.calls[0][1]["live_url"])
        self.assertEqual(mcp.calls[1][1], {"outcome": "connected", "account_name": "Alex Morgan", "connection": "zz",
                                           **HOSTED_DONE})
        # The link is a credential: it never reaches the result or summary.
        self.assertNotIn("fictional-secret", repr(result))

    def test_reads_the_account_name_on_a_desktop_page_after_a_phone_sign_in(self):
        clock, mcp = Clock(), Mcp()
        browser = Browser([LOGIN_PAGE, FEED_PHONE], desktop=SIGNED_IN)
        result = adapter(browser, mcp, clock).run(signin_claim(), Control())
        self.assertEqual(result.status, "succeeded")
        self.assertIn("desktop", browser.commands)
        self.assertEqual(mcp.calls[-1][1]["outcome"], "connected")

    def test_says_so_when_the_desktop_checks_run_out_on_a_signed_in_phone_page(self):
        # The live sign-in on a phone, 29 Dec 2026: LinkedIn was signed in at
        # phone width, every desktop check came back unread, and the app then
        # waited in silence until the window closed.
        class Reporting(Control):
            def __init__(self):
                super().__init__()
                self.reports = []

            def report_progress(self, **kwargs):
                self.reports.append(kwargs)
                return True

        clock, mcp, control = Clock(), Mcp(window_seconds=120), Reporting()
        browser = Browser([LOGIN_PAGE] + [FEED_PHONE] * 6 + [SIGNED_IN], desktop=FEED_PHONE)
        result = adapter(browser, mcp, clock).run(signin_claim(), control)
        self.assertEqual(browser.commands.count("desktop"), 3)
        # Told once, with a fixed value the app reads, never page content.
        self.assertEqual([report["checkpoint"] for report in control.reports], [{"linkedin_signin_page": "signed_in_unconfirmed"}])
        # Once the live view is closed the browser is desktop-sized again and a
        # plain look reads the account: the sign-in still connects.
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(mcp.calls[-1][1]["outcome"], "connected")

    def test_a_sign_out_after_the_unread_account_report_takes_it_back(self):
        # She signs out in the live view after being told she looks signed in:
        # the card must ask her to sign in again, not to close the tab, and an
        # account left unread after her next sign-in is told again.
        class Reporting(Control):
            def __init__(self):
                super().__init__()
                self.reports = []

            def report_progress(self, **kwargs):
                self.reports.append(kwargs)
                return True

        clock, mcp, control = Clock(), Mcp(window_seconds=300), Reporting()
        browser = Browser([LOGIN_PAGE] + [FEED_PHONE] * 6 + [LOGIN_PAGE] + [FEED_PHONE] * 2 + [SIGNED_IN], desktop=FEED_PHONE)
        result = adapter(browser, mcp, clock).run(signin_claim(), control)
        self.assertEqual([report["checkpoint"]["linkedin_signin_page"] for report in control.reports],
                         ["signed_in_unconfirmed", None, "signed_in_unconfirmed"])
        self.assertEqual(control.reports[1]["checkpoint"], {"linkedin_signin_page": None, "linkedin_signin_structure": None})
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(mcp.calls[-1][1]["outcome"], "connected")

    def test_a_word_the_app_kept_but_did_not_answer_is_followed_by_what_the_page_shows_next(self):
        # The app keeps each word, but its answer to one is lost. The card
        # must still end on what LinkedIn shows: told again that the account
        # is unread after a taking back nobody confirmed, and taken back after
        # a report nobody confirmed when she signs out.
        class App(Control):
            def __init__(self, answers):
                super().__init__()
                self.answers, self.reports = list(answers), []

            def report_progress(self, **kwargs):
                self.reports.append(kwargs)
                return self.answers.pop(0)

        cases = {
            "taking back unanswered, then unread again": (
                [True, False, True], [LOGIN_PAGE] + [FEED_PHONE] * 3 + [LOGIN_PAGE] + [FEED_PHONE] * 2,
                ["signed_in_unconfirmed", None, "signed_in_unconfirmed"]),
            "report unanswered, then signed out": (
                [False, True], [LOGIN_PAGE] + [FEED_PHONE] * 3 + [LOGIN_PAGE],
                ["signed_in_unconfirmed", None]),
        }
        for name, (answers, pages, told) in cases.items():
            with self.subTest(name):
                clock, mcp, control = Clock(), Mcp(window_seconds=300), App(answers)
                browser = Browser(pages + [SIGNED_IN], desktop=FEED_PHONE)
                result = adapter(browser, mcp, clock).run(signin_claim(), control)
                self.assertEqual([report["checkpoint"]["linkedin_signin_page"] for report in control.reports], told)
                self.assertEqual(result.status, "succeeded")
                self.assertEqual(mcp.calls[-1][1]["outcome"], "connected")

    def test_the_unread_account_report_says_what_each_step_found_and_nothing_else(self):
        class Reporting(Control):
            def __init__(self):
                super().__init__()
                self.reports = []

            def report_progress(self, **kwargs):
                self.reports.append(kwargs)
                return True

        # What the reader's diagnostic sends, with text it must never carry
        # slipped in: a name, an address and a word it does not use.
        structure = {"answered": True, "page": {"linkedin": True, "check": False, "path": "jobs"},
                     "landmarks": {"headers": 2, "navs": 2},
                     "areas": [{"kind": "header", "english": True, "meButtons": 1, "photos": 1, "describedPhotos": 1,
                                "label": "Avery Example"}],
                     "candidate": {"count": 1, "tag": "button", "expanded": "false"},
                     "menu": {"by": "reader", "tried": True, "hit": True, "opened": False,
                              "open": {"found": 0, "menus": [], "expanded": "true", "href": "https://www.linkedin.com/in/avery-example/"},
                              "closed": "not_reached"},
                     "Avery Example": 1, "reader": {"accountButtons": 1, "needsMenu": True, "role": "banner"},
                     "big": 10 ** 9}
        desktop = {**FEED_PHONE, "structure": structure}
        clock, mcp, control = Clock(), Mcp(window_seconds=120), Reporting()
        browser = Browser([LOGIN_PAGE] + [FEED_PHONE] * 6 + [SIGNED_IN], desktop=desktop)
        with self.assertLogs("compass_worker", level="INFO") as logs:
            adapter(browser, mcp, clock).run(signin_claim(), control)
        self.assertEqual(browser.commands.count("desktop"), 3)
        [report] = control.reports
        self.assertEqual(report["checkpoint"]["linkedin_signin_page"], "signed_in_unconfirmed")
        self.assertEqual(report["checkpoint"]["linkedin_signin_structure"], {
            "answered": True, "page": {"linkedin": True, "check": False, "path": "jobs"},
            "landmarks": {"headers": 2, "navs": 2},
            "areas": [{"kind": "header", "english": True, "meButtons": 1, "photos": 1, "describedPhotos": 1}],
            "candidate": {"count": 1, "tag": "button", "expanded": "false"},
            "menu": {"by": "reader", "tried": True, "hit": True, "opened": False,
                     "open": {"found": 0, "menus": [], "expanded": "true"}, "closed": "not_reached"},
            "reader": {"accountButtons": 1, "needsMenu": True}})
        for text in ("Avery", "avery-example", "linkedin.com", "banner"):
            self.assertNotIn(text, repr(report))
            self.assertNotIn(text, "\n".join(logs.output))
        self.assertIn('"meButtons":1', "\n".join(logs.output))

    def test_an_unread_account_is_reported_only_after_every_desktop_check(self):
        class Reporting(Control):
            def __init__(self):
                super().__init__()
                self.reports = []

            def report_progress(self, **kwargs):
                self.reports.append(kwargs)
                return True

        control = Reporting()
        # One unread page and then the account: no report.
        adapter(Browser([LOGIN_PAGE, FEED_PHONE], desktop=SIGNED_IN), Mcp(), Clock()).run(signin_claim(), control)
        self.assertEqual(control.reports, [])
        # A worker whose control cannot report goes on watching.
        result = adapter(Browser([FEED_PHONE] * 5 + [SIGNED_IN], desktop=FEED_PHONE), Mcp(), Clock()).run(signin_claim(), Control())
        self.assertEqual(result.status, "succeeded")

    def test_opens_the_sign_in_page_again_when_its_tab_was_closed(self):
        # The live sign-in on a phone, 29 Dec 2026: the owner closed LinkedIn's
        # tab in the live view, every look then failed and the session ended as
        # one that "could not be opened" after 23 minutes.
        class TabClosed(Browser):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self.tab_gone = False

            def command(self, op, **arguments):
                if op == "reopen":
                    self.commands.append(op)
                    reopened, self.tab_gone = self.tab_gone, False
                    return {"reopened": reopened}
                if op == "probe" and self.commands.count("probe") == 2 and not self.tab_gone and "reopen" not in self.commands:
                    self.commands.append(op)
                    self.tab_gone = True
                if self.tab_gone and op in {"probe", "desktop", "login"}:
                    self.commands.append(op)
                    raise BrowserError("LinkedIn browser: browser_command_failed")
                return super().command(op, **arguments)

        clock, mcp = Clock(), Mcp()
        browser = TabClosed([LOGIN_PAGE, LOGIN_PAGE, SIGNED_IN])
        result = adapter(browser, mcp, clock).run(signin_claim(), Control())
        self.assertEqual(browser.commands.count("reopen"), 1)
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(mcp.calls[-1][1]["outcome"], "connected")

    def test_a_browser_that_is_gone_still_fails_after_repeated_errors(self):
        class Broken(Browser):
            def command(self, op, **arguments):
                self.commands.append(op)
                if op == "reopen":
                    raise BrowserError("LinkedIn browser: browser_closed")
                if op == "probe":
                    raise BrowserError("LinkedIn browser: browser_closed")
                return {"loginPage": True}

        mcp = Mcp()
        browser = Broken([])
        result = adapter(browser, mcp, Clock()).run(signin_claim(), Control())
        self.assertEqual(result.status, "failed")
        self.assertEqual(browser.commands.count("probe"), 8)
        # A request without an answer may still have opened a tab: each one
        # counts, so the worker asks three times, not after every failure.
        self.assertEqual(browser.commands.count("reopen"), 3)
        self.assertEqual(mcp.calls[-1][1]["outcome"], "failed")

    def test_a_tab_that_was_still_there_does_not_use_up_a_reopen(self):
        # Four looks fail while LinkedIn's tab is still there; then the owner
        # closes it, and the sign-in page still opens again.
        class Flaky(Browser):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self.failing = 4
                self.tab_gone = False
                self.replies = []

            def command(self, op, **arguments):
                if op == "reopen":
                    self.commands.append(op)
                    # A new tab only once the owner has closed LinkedIn's.
                    reopened = self.tab_gone
                    self.tab_gone = False
                    self.replies.append(reopened)
                    return {"reopened": reopened}
                if op == "probe" and self.failing:
                    self.commands.append(op)
                    self.failing -= 1
                    raise BrowserError("LinkedIn browser: browser_command_failed")
                if op == "probe" and not self.tab_gone and self.commands.count("reopen") == 4:
                    self.commands.append(op)
                    self.tab_gone = True
                    raise BrowserError("LinkedIn browser: browser_command_failed")
                return super().command(op, **arguments)

        mcp = Mcp()
        browser = Flaky([LOGIN_PAGE, SIGNED_IN])
        result = adapter(browser, mcp, Clock()).run(signin_claim(), Control())
        # Four answers that the tab was still there, and then one new tab.
        self.assertEqual(browser.replies, [False, False, False, False, True])
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(mcp.calls[-1][1]["outcome"], "connected")

    def test_window_closes_without_a_sign_in(self):
        clock, mcp = Clock(), Mcp(window_seconds=60)
        browser = Browser([])
        result = adapter(browser, mcp, clock).run(signin_claim(), Control())
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(mcp.calls[-1], ("finish_linkedin_signin", {"outcome": "expired", **HOSTED_DONE}))
        self.assertTrue(browser.exited)
        self.assertLessEqual(clock.now, 66)

    def test_switching_waits_for_a_different_account(self):
        clock, mcp = Clock(), Mcp()
        other = {**SIGNED_IN, "identities": ["Sam Lee"]}
        browser = Browser([SIGNED_IN, SIGNED_IN, LOGIN_PAGE, other])
        adapter(browser, mcp, clock).run(signin_claim(mode="switch"), Control())
        self.assertEqual(mcp.calls[-1][1], {"outcome": "connected", "account_name": "Sam Lee", "connection": "zz",
                                            **HOSTED_DONE})

    def test_cancel_stops_the_browser_without_reporting(self):
        clock, mcp, control = Clock(), Mcp(), Control()
        browser = Browser([LOGIN_PAGE] * 5, control=control, cancel_after=2)
        result = adapter(browser, mcp, clock).run(signin_claim(), control)
        self.assertEqual(result.status, "failed")
        self.assertTrue(result.cleanup_confirmed)
        self.assertTrue(browser.exited)
        self.assertEqual([name for name, _ in mcp.calls], ["open_linkedin_signin"])

    def test_a_sign_in_first_seen_after_the_window_does_not_count(self):
        clock, mcp = Clock(), Mcp(window_seconds=60)
        # Each probe blocks for 70 s: the identity arrives after the window.
        browser = Browser([SIGNED_IN], clock=clock, probe_cost=70)
        result = adapter(browser, mcp, clock).run(signin_claim(), Control())
        self.assertEqual(mcp.calls[-1], ("finish_linkedin_signin", {"outcome": "expired", **HOSTED_DONE}))
        self.assertEqual(result.result["linkedin_signin"]["outcome"], "expired")

    def test_an_invalidated_connection_is_not_reported_as_saved(self):
        class StoppedMcp(Mcp):
            def call(self, name, **arguments):
                value = super().call(name, **arguments)
                return {"status": "signed_out", "outcome": "failed"} if name == "finish_linkedin_signin" else value

        result = adapter(Browser([SIGNED_IN]), StoppedMcp(), Clock()).run(signin_claim(), Control())
        self.assertEqual(result.result["linkedin_signin"]["outcome"], "failed")
        self.assertEqual(result.status, "failed")

    def test_a_late_connected_finish_the_app_refuses_is_reported_as_expired(self):
        clock = Clock()

        class LateMcp(Mcp):
            def call(self, name, **arguments):
                value = super().call(name, **arguments)
                return {"status": "not_connected", "outcome": "expired"} if name == "finish_linkedin_signin" else value

        mcp = LateMcp()
        result = adapter(Browser([SIGNED_IN]), mcp, clock).run(signin_claim(), Control())
        self.assertEqual(result.result["linkedin_signin"]["outcome"], "expired")

    def test_cleanup_is_attested_from_the_browser_not_the_code_path(self):
        clock, mcp = Clock(), Mcp()
        browser = Browser([], login_error=True)
        result = adapter(browser, mcp, clock).run(signin_claim(), Control())
        self.assertEqual(result.status, "failed")
        self.assertTrue(result.cleanup_confirmed)
        self.assertEqual(mcp.calls, [("finish_linkedin_signin", {"outcome": "failed", **HOSTED_DONE})])

    def test_an_unconfirmed_stop_holds_the_session_for_the_owner(self):
        clock, mcp = Clock(), Mcp()
        browser = Browser([SIGNED_IN], stop_uncertain=True)
        result = adapter(browser, mcp, clock).run(signin_claim(), Control())
        self.assertEqual(result.status, "waiting_for_user")
        self.assertFalse(result.cleanup_confirmed)
        self.assertEqual(result.checkpoint["linkedin_signin"]["browser_id"], "browser-1")
        # The account is not reported: the profile may not have saved it.
        self.assertEqual([name for name, _ in mcp.calls], ["open_linkedin_signin"])

    def test_switching_needs_a_sign_in_page_when_the_first_account_was_unreadable(self):
        clock, mcp = Clock(), Mcp(window_seconds=60)
        unreadable = {**SIGNED_IN, "identities": []}
        # Baseline reads nothing usable three times, then the old account appears.
        browser = Browser([unreadable, unreadable, unreadable, SIGNED_IN, SIGNED_IN], desktop=unreadable)
        adapter(browser, mcp, clock).run(signin_claim(mode="switch"), Control())
        self.assertEqual(mcp.calls[-1], ("finish_linkedin_signin", {"outcome": "expired", **HOSTED_DONE}))
        # After LinkedIn shows its sign-in page, the account that signs in counts.
        mcp = Mcp()
        browser = Browser([unreadable, unreadable, unreadable, LOGIN_PAGE, SIGNED_IN], desktop=unreadable)
        adapter(browser, mcp, Clock()).run(signin_claim(mode="switch"), Control())
        self.assertEqual(mcp.calls[-1], ("finish_linkedin_signin", {"outcome": "connected", "account_name": "Alex Morgan",
                                                                     "connection": "zz", **HOSTED_DONE}))

    def test_an_uncertain_allocation_never_attests_cleanup(self):
        clock, mcp = Clock(), Mcp()
        result = adapter(Browser([], start_uncertain=True), mcp, clock).run(signin_claim(), Control())
        self.assertEqual(result.status, "waiting_for_user")
        self.assertFalse(result.cleanup_confirmed)
        self.assertEqual(mcp.calls, [])

    def test_the_window_starts_before_the_link_is_handed_over(self):
        clock = Clock()
        mcp = Mcp(window_seconds=60, clock=clock, open_delay=20)
        # The app answers open after 20 s; the account appears 64 s after open began.
        browser = Browser([LOGIN_PAGE] * 10 + [SIGNED_IN])
        adapter(browser, mcp, clock).run(signin_claim(), Control())
        self.assertEqual(mcp.calls[-1], ("finish_linkedin_signin", {"outcome": "expired", **HOSTED_DONE}))

    def test_a_challenge_on_a_signed_in_page_is_not_a_sign_in_page_when_switching(self):
        clock, mcp = Clock(), Mcp(window_seconds=60)
        captcha = {"authenticated": False, "challenge": True, "identities": [], "pathname": "/jobs/", "linkedin": True}
        browser = Browser([SIGNED_IN, captcha, SIGNED_IN, SIGNED_IN])
        adapter(browser, mcp, clock).run(signin_claim(mode="switch"), Control())
        self.assertEqual(mcp.calls[-1], ("finish_linkedin_signin", {"outcome": "expired", **HOSTED_DONE}))

    def test_local_browser_honours_the_apps_verdict(self):
        clock = Clock()

        class LateMcp(Mcp):
            def call(self, name, **arguments):
                value = super().call(name, **arguments)
                return {"status": "not_connected", "outcome": "expired"} if name == "finish_linkedin_signin" else value

        result = adapter(Browser([], cloud=False, desktop=SIGNED_IN), LateMcp(), clock).run(signin_claim(), Control())
        self.assertEqual(result.result["linkedin_signin"]["outcome"], "expired")

    def test_local_browser_only_reads_the_signed_in_account(self):
        clock, mcp = Clock(), Mcp()
        browser = Browser([], cloud=False, desktop=SIGNED_IN)
        result = adapter(browser, mcp, clock).run(signin_claim(), Control())
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(mcp.calls, [("finish_linkedin_signin", {"outcome": "connected", "account_name": "Alex Morgan",
                                                                 "connection": "local", **LOCAL_DONE})])

    def test_a_sign_in_names_its_connection_from_the_sessions_own_record(self):
        # A hosted browser: the country the provider confirmed, in lower case whatever its case.
        clock, mcp = Clock(), Mcp()
        browser = Browser([SIGNED_IN], connection={"mode": "managed", "country": "ZZ", "addressTag": "0123456789ab"})
        adapter(browser, mcp, clock).run(signin_claim(), Control())
        self.assertEqual(mcp.calls[-1], ("finish_linkedin_signin", {
            "outcome": "connected", "account_name": "Alex Morgan", "connection": "zz", **HOSTED_DONE}))
        # The earlier name for it is not sent.
        self.assertNotIn("connection_country", mcp.calls[-1][1])

    def test_a_sign_in_whose_connection_was_not_confirmed_saves_nothing(self):
        # The app saves a sign-in only with the connection it was made over, so
        # a session that cannot name one reports a failure and makes nothing up.
        unconfirmed = [{}, {"mode": "direct", "country": "zz"}, {"mode": "managed", "country": None},
                       {"mode": "managed", "country": "zzz"}, {"mode": "managed", "country": "z1"},
                       {"mode": "managed"}, {"mode": "elsewhere", "country": "zz"}, {"country": "zz"}]
        for connection in unconfirmed:
            for cloud in (True, False):
                with self.subTest(connection=connection, cloud=cloud):
                    clock, mcp = Clock(), Mcp()
                    browser = Browser([SIGNED_IN], cloud=cloud, desktop=SIGNED_IN, connection=connection)
                    result = adapter(browser, mcp, clock).run(signin_claim(), Control())
                    self.assertEqual(result.status, "failed")
                    self.assertEqual(result.result["linkedin_signin"]["outcome"], "failed")
                    self.assertIn("did not confirm its connection", result.summary)
                    self.assertEqual(mcp.calls[-1], ("finish_linkedin_signin", {
                        "outcome": "failed", **(HOSTED_DONE if cloud else LOCAL_DONE)}))
                    self.assertNotIn("connected", [arguments.get("outcome") for _name, arguments in mcp.calls])
                    # The browser was stopped before anything was reported.
                    self.assertTrue(browser.exited)
                    self.assertTrue(result.cleanup_confirmed)

    def test_routing_sends_sign_in_sessions_to_the_session_not_the_assistant(self):
        class Assistant:
            def run(self, *_args):
                raise AssertionError("the assistant must not run a sign-in")

        class Session:
            def __init__(self):
                self.ran = False

            def run(self, claim, control):
                self.ran = True
                return "ran"

        session = Session()
        routing = SearchRoutingAdapter("https://synthetic.invalid", Assistant(), signin=session)
        self.assertEqual(routing.run(signin_claim(), Control()), "ran")


CHECK_PAGE = {"authenticated": False, "challenge": True, "identities": [], "pathname": "/checkpoint/challenge/",
              "linkedin": True}
NOT_HELD_MESSAGE = ("When the sign-in ended, the browser provider no longer reported a home-type connection in the "
                    "country set in COMPASS_LINKEDIN_PROXY_COUNTRY, so the LinkedIn sign-in was not saved. "
                    "Check that setting, then connect again.")
NOT_FRESH_MESSAGE = ("The worker could not confirm that LinkedIn was signed out in its browser before the sign-in, "
                     "so nothing was saved. Connect again.")
# LinkedIn showed another page than its sign-in page: trying again would meet it too.
PAGE_NOT_SHOWN = (
    "LinkedIn did not show its usual sign-in page after the worker removed its session, so nothing was saved. "
    "Signing in again would most likely meet the same page: reset the browser profile the worker uses for "
    "LinkedIn first. What the page showed is in this task's checkpoint (linkedin_signin_structure) and the "
    "worker's log.")


class BrowsersInEveryReportTest(unittest.TestCase):
    """Every report of how a sign-in ended says whether its own browser is gone and whether the sweep was finished."""

    def finish(self, mcp):
        calls = [arguments for name, arguments in mcp.calls if name == "finish_linkedin_signin"]
        self.assertEqual(len(calls), 1)
        self.assertEqual({type(calls[0]["browser_closed"]), type(calls[0]["swept"])}, {bool})
        return calls[0]

    def test_every_outcome_of_a_hosted_session_carries_both(self):
        captcha = {"authenticated": False, "challenge": True, "identities": [], "pathname": "/jobs/", "linkedin": True}
        sessions = {
            "connected": (Browser([SIGNED_IN]), {}),
            "expired": (Browser([]), {}),
            "failed while opening": (Browser([], login_error=True), {}),
            "failed: connection not named": (Browser([SIGNED_IN], connection={}), {}),
            "failed: connection not held": (Browser([SIGNED_IN], held=False), {}),
            "failed: not signed out first": (Browser([captcha]), {"mode": "fresh"}),
        }
        for name, (browser, payload) in sessions.items():
            with self.subTest(session=name):
                mcp = Mcp(window_seconds=60)
                adapter(browser, mcp, Clock()).run(signin_claim(**payload), Control())
                sent = self.finish(mcp)
                self.assertEqual(sent["outcome"], name.split(":")[0].split(" ")[0])
                self.assertEqual((sent["browser_closed"], sent["swept"]), (True, True))

    def test_a_session_that_never_reached_its_sweep_says_so(self):
        def refusing(**_kwargs):
            raise ConnectionRefused("Set the country; LinkedIn was not opened.")

        def broken(**_kwargs):
            raise BrowserError("The browser could not be configured")

        for name, factory in (("refused", refusing), ("broken", broken)):
            with self.subTest(factory=name):
                mcp, clock = Mcp(), Clock()
                signin = LinkedInSignin("https://synthetic.invalid", browser_factory=factory,
                                        mcp_factory=lambda *_args: mcp, clock=clock, sleep=clock.sleep)
                result = signin.run(signin_claim(), Control())
                self.assertEqual(result.status, "failed")
                self.assertEqual(self.finish(mcp), {"outcome": "failed", **NOTHING_STARTED})

    def test_a_local_browser_never_says_it_swept(self):
        for name, browser, outcome in (("an account", Browser([], cloud=False, desktop=SIGNED_IN), "connected"),
                                       ("nobody", Browser([], cloud=False, desktop=LOGIN_PAGE), "failed")):
            with self.subTest(signed_in=name):
                mcp = Mcp()
                adapter(browser, mcp, Clock()).run(signin_claim(), Control())
                sent = self.finish(mcp)
                self.assertEqual((sent["outcome"], sent["browser_closed"], sent["swept"]), (outcome, True, False))

    def test_a_local_tab_that_did_not_close_still_saves_the_account_and_says_so(self):
        mcp = Mcp()
        browser = Browser([], cloud=False, desktop=SIGNED_IN, tab_open=True)
        result = adapter(browser, mcp, Clock()).run(signin_claim(), Control())
        self.assertEqual(self.finish(mcp), {"outcome": "connected", "account_name": "Alex Morgan",
                                            "connection": "local", "browser_closed": False, "swept": False})
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.result["linkedin_signin"]["outcome"], "connected")
        # The worker does not call its own cleanup confirmed either.
        self.assertFalse(result.cleanup_confirmed)

    def test_a_failed_local_session_with_its_tab_open_is_reported_as_it_is(self):
        # A failure is reported whether or not the browser is known to be
        # gone; the report says which. Only a cancelled session reports nothing.
        for name, browser in (("nobody signed in", Browser([], cloud=False, desktop=LOGIN_PAGE, tab_open=True)),
                              ("the reader failed", Browser([], cloud=False, tab_open=True,
                                                            forget=BrowserError("LinkedIn browser: failed")))):
            with self.subTest(case=name):
                mcp = Mcp()
                payload = {"mode": "fresh"} if browser.forget.__class__ is BrowserError else {}
                result = adapter(browser, mcp, Clock()).run(signin_claim(**payload), Control())
                self.assertEqual(self.finish(mcp), {"outcome": "failed", "browser_closed": False, "swept": False})
                self.assertEqual(result.status, "failed")
                self.assertFalse(result.cleanup_confirmed)

    def test_a_reader_process_still_running_is_not_called_closed(self):
        mcp = Mcp()
        browser = Browser([], login_error=True)
        del type(browser).closed  # An older stand-in that does not say: the session's own evidence is used.
        try:
            browser.process = object()
            adapter(browser, mcp, Clock()).run(signin_claim(), Control())
        finally:
            type(browser).closed = CLOSED
        self.assertEqual(self.finish(mcp), {"outcome": "failed", "browser_closed": False, "swept": True})

    def test_a_cancelled_session_reports_nothing(self):
        # (A local session that only reads the signed-in account has no moment
        # at which it could be cancelled, and is not part of this.)
        for payload, cloud in (({}, True), ({"mode": "fresh"}, True), ({"mode": "fresh"}, False)):
            with self.subTest(payload=payload, cloud=cloud):
                mcp, control = Mcp(), Control()

                def cancel(_op, control=control):
                    control.cancelled = True

                browser = Browser([], cloud=cloud, desktop=SIGNED_IN, login_error=True, on_command=cancel)
                adapter(browser, mcp, Clock()).run(signin_claim(**payload), control)
                self.assertEqual([name for name, _ in mcp.calls if name == "finish_linkedin_signin"], [])

    def test_an_unconfirmed_hosted_stop_or_start_is_never_reported_as_an_ending(self):
        # The app keeps its own deadline for these: nothing here may suggest the profile is free.
        for name, browser in (("stop", Browser([SIGNED_IN], stop_uncertain=True)),
                              ("start", Browser([], start_uncertain=True))):
            for payload in ({}, {"mode": "fresh"}):
                with self.subTest(uncertain=name, payload=payload):
                    mcp = Mcp()
                    result = adapter(browser, mcp, Clock()).run(signin_claim(**payload), Control())
                    self.assertEqual(result.status, "waiting_for_user")
                    self.assertFalse(result.cleanup_confirmed)
                    self.assertEqual([name for name, _ in mcp.calls if name == "finish_linkedin_signin"], [])


class ConnectionNotHeldTest(unittest.TestCase):
    """A sign-in whose last connection report contradicts the one required saves nothing."""

    def test_a_contradicted_connection_fails_the_sign_in_and_saves_no_country(self):
        mcp = Mcp()
        browser = Browser([SIGNED_IN], held=False,
                          connection={"mode": "managed", "country": "zz", "addressTag": "0123456789ab",
                                      "addressStable": False, "held": None})
        result = adapter(browser, mcp, Clock()).run(signin_claim(), Control())

        self.assertEqual(result.status, "failed")
        self.assertEqual(result.result["linkedin_signin"]["outcome"], "failed")
        self.assertEqual(mcp.calls[-1], ("finish_linkedin_signin", {"outcome": "failed", **HOSTED_DONE}))
        self.assertNotIn("connected", [arguments.get("outcome") for _name, arguments in mcp.calls])
        # The message names the setting and no address or country.
        self.assertEqual(result.summary, NOT_HELD_MESSAGE)
        self.assertIn(browser_module.COUNTRY_SETTING, result.summary)
        self.assertNotRegex(result.summary + repr(result.result), r"\d+\.\d+\.\d+\.\d+|0123456789ab|\bzz\b")

    def test_another_address_alone_or_an_unread_report_does_not_fail_it(self):
        for name, held, stable in (("another address", True, False), ("the same connection", True, True),
                                   ("a report that could not be read", None, None)):
            with self.subTest(last_report=name):
                mcp = Mcp()
                browser = Browser([SIGNED_IN], held=held,
                                  connection={"mode": "managed", "country": "zz", "addressTag": "0123456789ab",
                                              "addressStable": stable, "held": None})
                result = adapter(browser, mcp, Clock()).run(signin_claim(), Control())
                self.assertEqual(result.status, "succeeded")
                self.assertEqual(mcp.calls[-1][1], {"outcome": "connected", "account_name": "Alex Morgan",
                                                    "connection": "zz", **HOSTED_DONE})

    def test_the_real_browser_fails_a_sign_in_whose_last_report_names_another_country_or_type(self):
        # The provider's own reports, through the worker's real hosted browser.
        from tests.python.test_linkedin_connection import started
        for name, last, expected in (("another country", {**MANAGED, "country": "yy"}, "failed"),
                                     ("not home-type", {**MANAGED, "mode": "direct"}, "failed"),
                                     ("another address", {**MANAGED, "exitIp": "203.0.113.99"}, "connected")):
            with self.subTest(last_report=name):
                cloud = started([MANAGED, last])
                cloud.recheck_connection()
                mcp = Mcp()
                browser = Browser([SIGNED_IN], connection=dict(cloud.connection))
                result = adapter(browser, mcp, Clock()).run(signin_claim(), Control())
                self.assertEqual(mcp.calls[-1][1]["outcome"], expected)
                self.assertEqual(result.result["linkedin_signin"]["outcome"], expected)
                self.assertNotIn("203.0.113", repr(result) + repr(mcp.calls))


class FreshSigninTest(unittest.TestCase):
    """After a check, a sign-out or another account, only a sign-in seen in this session counts (mode ``fresh``)."""

    WALL = 1_900_000_000.0

    def iso(self, moment):
        return datetime.fromtimestamp(moment, timezone.utc).isoformat().replace("+00:00", "Z")

    def run_fresh(self, browser, *, mcp=None, clock=None, control=None, **payload):
        mcp, clock = mcp or Mcp(), clock or Clock()
        signin = adapter(browser, mcp, clock, wall_clock=lambda: self.WALL + clock.now)
        result = signin.run(signin_claim(mode="fresh", **payload), control or Control())
        return result, mcp

    def assert_nothing_saved(self, result, mcp, browser, *, flags, message=NOT_FRESH_MESSAGE):
        self.assertEqual(result.status, "failed")
        self.assertEqual(result.summary, message)
        self.assertEqual(result.result["linkedin_signin"]["outcome"], "failed")
        if message == PAGE_NOT_SHOWN:
            # What the page showed goes with the failure, so the card can point to the operator.
            self.assertEqual(result.checkpoint["linkedin_signin_page"], "sign_in_page_not_shown")
            self.assertIsInstance(result.checkpoint["linkedin_signin_structure"], dict)
        elif message == NOT_FRESH_MESSAGE:
            self.assertIsNone(result.checkpoint)
        # No link was shown, nothing was watched, and no account was reported.
        self.assertEqual(mcp.calls, [("finish_linkedin_signin", {"outcome": "failed", **flags})])
        self.assertNotIn("desktop", browser.commands)
        self.assertTrue(browser.exited)

    # A hosted browser.

    def test_the_profile_is_signed_out_before_any_link_is_shown(self):
        shown_after = []
        mcp = Mcp()

        def note(op):
            shown_after.append((op, [name for name, _ in mcp.calls]))

        browser = Browser([LOGIN_PAGE, LOGIN_PAGE, SIGNED_IN], on_command=note)
        result, mcp = self.run_fresh(browser, mcp=mcp)

        self.assertEqual(result.status, "succeeded")
        # The cookie is removed, the sign-in page opened and seen, and only then is the link handed over.
        self.assertEqual(browser.commands[:3], ["forget_session", "login", "probe"])
        self.assertEqual([calls for op, calls in shown_after[:3]], [[], [], []])
        self.assertEqual([name for name, _ in mcp.calls], ["open_linkedin_signin", "finish_linkedin_signin"])
        self.assertEqual(mcp.calls[-1][1], {"outcome": "connected", "account_name": "Alex Morgan", "connection": "zz",
                                            **HOSTED_DONE})

    def test_a_profile_that_still_shows_an_account_cannot_connect_by_itself(self):
        # The browser said the cookie was removed, and LinkedIn still shows
        # the account: whatever the reason, that sign-in was not seen to happen.
        for name, pages in (("at once", [SIGNED_IN]), ("after a blank page", [FEED_PHONE, SIGNED_IN]),
                            ("unreadable account", [{**SIGNED_IN, "identities": []}])):
            with self.subTest(shown=name):
                browser = Browser([*pages, SIGNED_IN, SIGNED_IN])
                result, mcp = self.run_fresh(browser)
                self.assert_nothing_saved(result, mcp, browser, flags=HOSTED_DONE, message=PAGE_NOT_SHOWN)

    def test_login_address_is_not_proof_of_a_fresh_sign_in(self):
        for changes in ({"signInForm": False, "title": "Security verification"},
                        {"identities": SIGNED_IN["identities"]}, {"restricted": True},
                        {"pathname": "/login/security-verification"}):
            with self.subTest(changes=changes):
                browser = Browser([{**LOGIN_PAGE, **changes}, SIGNED_IN])
                result, mcp = self.run_fresh(browser)
                self.assert_nothing_saved(result, mcp, browser, flags=HOSTED_DONE, message=PAGE_NOT_SHOWN)
                self.assertEqual(browser.commands, ["forget_session", "login", "probe"])

    def test_a_profile_on_a_check_page_fails_and_shows_no_link(self):
        captcha = {"authenticated": False, "challenge": True, "identities": [], "pathname": "/jobs/", "linkedin": True}
        for name, page in (("check page", CHECK_PAGE), ("notice over a page", captcha)):
            with self.subTest(page=name):
                browser = Browser([page, LOGIN_PAGE, SIGNED_IN])
                result, mcp = self.run_fresh(browser)
                self.assert_nothing_saved(result, mcp, browser, flags=HOSTED_DONE, message=PAGE_NOT_SHOWN)
                # It stopped at the check: the page was not looked at again.
                self.assertEqual(browser.commands, ["forget_session", "login", "probe"])

    def test_a_cookie_removal_the_browser_did_not_confirm_fails_before_the_sign_in_page_is_opened(self):
        answers = {"said no": {"forgotten": False, "removed": 0}, "said nothing": {}, "not an answer": None,
                   "a word, not true": {"forgotten": "true"}, "a number": {"forgotten": 1},
                   "the reader failed": BrowserError("LinkedIn browser: unknown_browser_operation")}
        for name, answer in answers.items():
            with self.subTest(answer=name):
                browser = Browser([LOGIN_PAGE, SIGNED_IN])
                browser.forget = answer
                result, mcp = self.run_fresh(browser)
                self.assert_nothing_saved(
                    result, mcp, browser, flags=HOSTED_DONE,
                    **({"message": "The LinkedIn sign-in could not be opened."} if isinstance(answer, Exception) else {}))
                self.assertEqual(browser.commands, ["forget_session"])

    def test_a_page_that_is_not_the_sign_in_page_says_what_it_showed_and_nothing_else(self):
        # Shaped like a remembered-account page: LinkedIn's sign-in address,
        # a password field and no username field. The page's own words, an
        # address and a name are slipped in where only facts may go.
        remembered = {**LOGIN_PAGE, "signInForm": False, "pathname": "/login", "title": "Welcome back, Avery Example",
                      "signInPage": {"kind": "login", "forms": 1, "usernameField": False, "emailField": False,
                                     "passwordField": True, "submitButton": True, "markedButton": False,
                                     "navigation": False, "dialog": False, "frame": False,
                                     "greeting": "Welcome back, Avery Example", "kindOfPage": "avery-example",
                                     "href": "https://www.linkedin.com/in/avery-example/", "Avery": True,
                                     "Example": 1}}
        asked = []

        class Asking(Browser):
            def command(self, op, **arguments):
                asked.append((op, arguments))
                return super().command(op, **arguments)

        browser = Asking([remembered, SIGNED_IN])
        with self.assertLogs("compass_worker", level="INFO") as logs:
            result, mcp = self.run_fresh(browser)
        self.assert_nothing_saved(result, mcp, browser, flags=HOSTED_DONE, message=PAGE_NOT_SHOWN)
        # The look after the cookie was removed asks the reader for the page's facts.
        self.assertEqual(asked[:3], [("forget_session", {}), ("login", {}), ("probe", {"pageFacts": True})])
        self.assertEqual(result.checkpoint["linkedin_signin_structure"], {
            "looks": 1, "atOpening": False, "answered": True, "linkedin": True, "signedIn": False, "check": True,
            "restricted": False,
            "signInForm": False, "accountNavigation": False, "names": 0,
            "page": {"kind": "login", "forms": 1, "usernameField": False, "emailField": False, "passwordField": True,
                     "submitButton": True, "markedButton": False, "navigation": False, "dialog": False, "frame": False}})
        for text in ("Avery", "avery-example", "Welcome", "linkedin.com", "Example"):
            self.assertNotIn(text, repr(result.checkpoint))
            self.assertNotIn(text, "\n".join(logs.output))
        self.assertIn('"passwordField":true', "\n".join(logs.output))

    def test_a_page_fact_in_any_other_form_is_left_out(self):
        # Only a word from the fixed list, a whole count up to 100 and yes/no
        # answers: a nested value, or a word that is not a kind of page, is dropped.
        for name, odd in (("nested answer", {"usernameField": {"GreetingMarker": True}}),
                          ("nested count", {"forms": {"GreetingMarker": 1}}),
                          ("listed answer", {"passwordField": ["GreetingMarker"]}),
                          ("unknown kind", {"kind": "GreetingMarker"}),
                          ("kind as an object", {"kind": {"GreetingMarker": True}}),
                          ("kind as a list", {"kind": ["GreetingMarker"]}),
                          ("yes as a count", {"forms": True}), ("count too large", {"forms": 101}),
                          ("a word as an answer", {"dialog": "GreetingMarker"})):
            # Seen by the worker's own look, and by the reader while the sign-in page opened.
            for seen_at in ("look", "opening"):
                with self.subTest(fact=name, seen_at=seen_at):
                    key = next(iter(odd))
                    page = {**LOGIN_PAGE, "signInForm": False, "pathname": "/login",
                            "signInPage": {"kind": "login", "forms": 1, "usernameField": False, "emailField": False,
                                           "passwordField": True, "submitButton": True, "markedButton": False,
                                           "navigation": False, "dialog": False, "frame": False, **odd}}
                    browser = (Browser([page, SIGNED_IN]) if seen_at == "look" else
                               Browser([LOGIN_PAGE, SIGNED_IN], opened={"loginPage": True, "earlier": page}))
                    result, mcp = self.run_fresh(browser)
                    self.assertEqual(result.summary, PAGE_NOT_SHOWN)
                    self.assertEqual(mcp.calls[-1][1]["outcome"], "failed")
                    shown = result.checkpoint["linkedin_signin_structure"]["page"]
                    self.assertNotIn(key, shown)
                    self.assertNotIn("GreetingMarker", repr(result.checkpoint))
                    self.assertEqual(len(shown), 9)

    def test_what_the_page_showed_while_it_opened_decides(self):
        # While the reader waited for the sign-in form, LinkedIn showed a
        # notice, an account or a check; the form drawn after it does not undo it.
        facts = {"kind": "login", "forms": 1, "usernameField": True, "emailField": False, "passwordField": True,
                 "submitButton": True, "markedButton": False, "navigation": False, "dialog": True, "frame": False}
        for name, seen in (("a notice", {"restricted": True, "challenge": True}),
                           ("an account", {"authenticated": True, "identities": ["Alex Morgan"]}),
                           ("a check", {"challenge": True, "pathname": "/checkpoint/challenge/"})):
            with self.subTest(seen=name):
                earlier = {**LOGIN_PAGE, "signInForm": False, **seen, "signInPage": facts}
                browser = Browser([LOGIN_PAGE, LOGIN_PAGE, SIGNED_IN], opened={"loginPage": True, "earlier": earlier})
                result, mcp = self.run_fresh(browser)
                self.assert_nothing_saved(result, mcp, browser, flags=HOSTED_DONE, message=PAGE_NOT_SHOWN)
                # Nothing else was looked at: the sighting decided.
                self.assertEqual(browser.commands, ["forget_session", "login"])
                structure = result.checkpoint["linkedin_signin_structure"]
                self.assertEqual((structure["atOpening"], structure["looks"], structure["page"]), (True, 1, facts))
                self.assertNotIn("Alex", repr(result.checkpoint))
        # A reader that saw nothing wrong while the page opened: the worker looks as before.
        browser = Browser([LOGIN_PAGE, LOGIN_PAGE, SIGNED_IN], opened={"loginPage": True})
        result, _mcp = self.run_fresh(browser)
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(browser.commands[:3], ["forget_session", "login", "probe"])

    def test_a_page_that_never_becomes_the_sign_in_page_fails(self):
        elsewhere = {"authenticated": False, "challenge": False, "identities": [], "pathname": "/v3/signin",
                     "linkedin": False}
        for name, page in (("another site", elsewhere), ("a LinkedIn page that is not its sign-in page", FEED_PHONE),
                           ("nothing readable", None)):
            with self.subTest(page=name):
                browser = Browser([page] * 6)
                result, mcp = self.run_fresh(browser)
                self.assert_nothing_saved(result, mcp, browser, flags=HOSTED_DONE, message=PAGE_NOT_SHOWN)
                self.assertEqual(browser.commands.count("probe"), 3)

    def test_a_sign_in_seen_only_after_the_window_does_not_count(self):
        clock = Clock()
        mcp = Mcp(window_seconds=60)
        # The first look (the sign-in page) is quick; each later one blocks past the window.
        browser = Browser([LOGIN_PAGE, SIGNED_IN], clock=clock)

        def slow_after_the_link(op):
            if op == "probe" and browser.commands.count("probe") > 1:
                clock.now += 70

        browser.on_command = slow_after_the_link
        result, mcp = self.run_fresh(browser, mcp=mcp, clock=clock)
        self.assertEqual(mcp.calls[-1], ("finish_linkedin_signin", {"outcome": "expired", **HOSTED_DONE}))
        self.assertEqual(result.result["linkedin_signin"]["outcome"], "expired")

    def test_the_account_that_signs_in_is_accepted_whichever_it_is(self):
        # A fresh sign-in has no earlier account to compare with: the one that signs in is the one saved.
        other = {**SIGNED_IN, "identities": ["Sam Lee"]}
        result, mcp = self.run_fresh(Browser([LOGIN_PAGE, LOGIN_PAGE, other]))
        self.assertEqual(mcp.calls[-1][1]["account_name"], "Sam Lee")

    # A browser on the worker's own computer.

    def local(self, probes, **kwargs):
        return Browser(probes, cloud=False, desktop=SIGNED_IN, **kwargs)

    def test_a_local_session_signs_the_browser_out_and_watches_for_the_sign_in(self):
        browser = self.local([LOGIN_PAGE, LOGIN_PAGE, LOGIN_PAGE, SIGNED_IN])
        result, mcp = self.run_fresh(browser, requestExpiresAt=self.iso(self.WALL + 600))
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(browser.commands[:3], ["forget_session", "login", "probe"])
        # No live view: the app is never handed a link.
        self.assertEqual(mcp.calls, [("finish_linkedin_signin", {"outcome": "connected", "account_name": "Alex Morgan",
                                                                 "connection": "local", **LOCAL_DONE})])

    def test_a_local_profile_that_is_already_signed_in_or_on_a_check_saves_nothing(self):
        for name, page in (("still signed in", SIGNED_IN), ("a check page", CHECK_PAGE)):
            with self.subTest(page=name):
                browser = self.local([page, SIGNED_IN, SIGNED_IN])
                result, mcp = self.run_fresh(browser, requestExpiresAt=self.iso(self.WALL + 600))
                self.assert_nothing_saved(result, mcp, browser, flags=LOCAL_DONE, message=PAGE_NOT_SHOWN)

    def test_a_local_cookie_removal_that_was_not_confirmed_saves_nothing(self):
        browser = self.local([LOGIN_PAGE, SIGNED_IN], forget={"forgotten": False, "removed": 0})
        result, mcp = self.run_fresh(browser, requestExpiresAt=self.iso(self.WALL + 600))
        self.assert_nothing_saved(result, mcp, browser, flags=LOCAL_DONE)
        self.assertEqual(browser.commands, ["forget_session"])

    def test_a_local_session_stops_watching_45_seconds_before_the_app_stops_waiting(self):
        # The page is looked at every 4 seconds. The app stops waiting 100
        # seconds from now, so the worker watches for 55: a sign-in seen at 52
        # seconds counts, one first seen at 56 does not.
        for signed_in_at_look, outcome in ((13, "connected"), (14, "expired")):
            with self.subTest(look=signed_in_at_look):
                clock = Clock()
                browser = self.local([LOGIN_PAGE, *[LOGIN_PAGE] * (signed_in_at_look - 1), SIGNED_IN])
                result, mcp = self.run_fresh(browser, clock=clock, requestExpiresAt=self.iso(self.WALL + 100))
                self.assertEqual(mcp.calls[-1][1]["outcome"], outcome)
                self.assertEqual(result.result["linkedin_signin"]["outcome"], outcome)
                self.assertLessEqual(clock.now, 100 - 45 + 4)
        self.assertEqual(result.summary, "Nobody signed in to LinkedIn in the worker's browser before the request ran out. "
                                         "Nothing was saved.")
        self.assertEqual(mcp.calls, [("finish_linkedin_signin", {"outcome": "expired", **LOCAL_DONE})])

    def test_a_local_session_never_watches_longer_than_the_tasks_own_window(self):
        clock = Clock()
        browser = self.local([LOGIN_PAGE] * 100)
        self.run_fresh(browser, clock=clock, requestExpiresAt=self.iso(self.WALL + 86_400), windowSeconds=120)
        self.assertLessEqual(clock.now, 120 + 4)

    def test_without_a_moment_from_the_app_the_claim_and_the_window_bound_the_watch(self):
        cases = {
            "claimed just now": (self.iso(self.WALL), 120 - 45),
            "claimed a minute ago": (self.iso(self.WALL - 60), 60 - 45),
            "claimed long ago": (self.iso(self.WALL - 900), 0),
            "no claim time": (None, 0),
            "an unreadable claim time": ("soon", 0),
        }
        for unreadable in (None, "tomorrow", 12345, "2030-01-01T00:00:00"):
            for name, (claimed, seconds) in cases.items():
                with self.subTest(request_expires=unreadable, claimed=name):
                    clock, mcp = Clock(), Mcp()
                    browser = self.local([LOGIN_PAGE] * 100)
                    signin = adapter(browser, mcp, clock, wall_clock=lambda: self.WALL + clock.now)
                    claim = signin_claim(mode="fresh", windowSeconds=120,
                                         **({"requestExpiresAt": unreadable} if unreadable is not None else {}))
                    if claimed is not None:
                        claim.task["startedAt"] = claimed
                    result = signin.run(claim, Control())
                    self.assertEqual(result.result["linkedin_signin"]["outcome"], "expired")
                    self.assertLessEqual(clock.now, seconds + 4)
                    if seconds == 0:
                        # Nothing is watched: only the look that confirmed the sign-in page.
                        self.assertEqual(browser.commands, ["forget_session", "login", "probe"])
                    else:
                        self.assertGreaterEqual(clock.now, seconds - 4)

    def test_a_moment_already_passed_watches_nothing(self):
        browser = self.local([LOGIN_PAGE, SIGNED_IN])
        result, mcp = self.run_fresh(browser, requestExpiresAt=self.iso(self.WALL + 30))
        self.assertEqual(result.result["linkedin_signin"]["outcome"], "expired")
        self.assertEqual(browser.commands, ["forget_session", "login", "probe"])

    def test_connect_and_switch_on_a_local_browser_stay_as_they_were(self):
        for mode in ("connect", "switch"):
            with self.subTest(mode=mode):
                mcp = Mcp()
                browser = self.local([])
                adapter(browser, mcp, Clock()).run(signin_claim(mode=mode), Control())
                # The session only reads which account is signed in: no cookie is removed.
                self.assertEqual(browser.commands, ["desktop"])
                self.assertEqual(mcp.calls[-1][1]["outcome"], "connected")

    def test_connect_and_switch_on_a_hosted_browser_remove_no_cookie(self):
        for mode in ("connect", "switch"):
            with self.subTest(mode=mode):
                browser = Browser([LOGIN_PAGE, LOGIN_PAGE, SIGNED_IN])
                adapter(browser, Mcp(), Clock()).run(signin_claim(mode=mode), Control())
                self.assertNotIn("forget_session", browser.commands)


class SignedOutSearchTest(unittest.TestCase):
    """A sign-out ends the search with a LinkedIn gap instead of holding it for the owner."""

    @staticmethod
    def blocked():
        from scripts.compass_worker.runner import AdapterResult
        return AdapterResult(status="waiting_for_user", summary="LinkedIn signed you out.", cleanup_confirmed=True,
                             result={"gap_recorded": True, "block_reason": "authentication_required", "collection": {"pages": 1}})

    def search_claim(self, sources):
        return TaskClaim(task={"id": "search-task", "kind": "search", "executor": "codex", "attemptCount": 1,
                               "payload": {"sources": sources, "budgets": {"maxPages": 10, "maxDetailFetches": 30, "maxDurationSeconds": 1200}},
                               "checkpoint": {}},
                         claim_token="synthetic-claim-token", lease_expires_at=None, heartbeat_interval_seconds=30)

    def routing(self, assistant):
        class Collector:
            def run(inner_self, claim, control):
                return self.blocked()
        routing = SearchRoutingAdapter("https://synthetic.invalid", assistant, clock=lambda: 0.0)
        routing.collector = Collector()
        return routing

    class ProgressControl(Control):
        def report_progress(self, **_kwargs):
            return True

    def test_linkedin_only_search_finishes_as_partial(self):
        result = self.routing(object()).run(self.search_claim(["linkedin"]), self.ProgressControl())
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.result["status"], "partial")

    def test_an_assistant_wait_in_a_signed_out_search_stays_with_the_owner(self):
        from scripts.compass_worker.runner import AdapterResult

        class Assistant:
            def run(self, claim, control):
                self.sources = claim.task["payload"]["sources"]
                return AdapterResult(status="waiting_for_user", summary="LinkedIn coverage remains blocked.", cleanup_confirmed=True)

        assistant = Assistant()
        result = self.routing(assistant).run(self.search_claim(["linkedin", "public"]), self.ProgressControl())
        # The public stage gets no LinkedIn source, and its own wait is never hidden.
        self.assertEqual(assistant.sources, ["public"])
        self.assertEqual(result.status, "waiting_for_user")

    def test_a_runtime_wait_for_the_owner_is_kept(self):
        from scripts.compass_worker.runner import AdapterResult

        class Hermes:
            def run(self, claim, control):
                # For example a Hermes card in review: the owner must act on it.
                return AdapterResult(status="waiting_for_user", summary="Hermes card needs review.", cleanup_confirmed=True)

        result = self.routing(Hermes()).run(self.search_claim(["linkedin", "public"]), self.ProgressControl())
        self.assertEqual(result.status, "waiting_for_user")

    def test_no_public_budget_left_still_finishes_a_signed_out_search(self):
        claim = self.search_claim(["linkedin", "public"])
        claim.task["payload"]["budgets"] = {"maxPages": 1, "maxDetailFetches": 1, "maxDurationSeconds": 50}
        assistant = MagicMock(spec=["skip_web_search"])
        result = self.routing(assistant).run(claim, self.ProgressControl())
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.result["public_web"]["reason"], "insufficient_remaining_budget")
        # The app hears which limit left its planned web searches undone.
        staged, _control, limit = assistant.skip_web_search.call_args.args
        self.assertEqual((staged.task["payload"]["sources"], limit), (["public"], "time_limit"))
        # An assistant that follows no plan has nothing to record.
        self.assertEqual(self.routing(object()).run(claim, self.ProgressControl()).status, "succeeded")

    def test_a_paused_assistant_keeps_its_pause_after_a_successful_linkedin_read(self):
        from scripts.compass_worker.runner import AdapterResult

        class Collected:
            def run(self, claim, control):
                return AdapterResult(status="succeeded", summary="Read LinkedIn.", cleanup_confirmed=True,
                                     result={"status": "succeeded", "gap_recorded": True, "collection": {"pages": 2}},
                                     checkpoint={"linkedin_collection": {"attempt": 1, "collected": True}})

        class Assistant:
            def run(self, claim, control):
                return AdapterResult(status="waiting_for_user", summary="Usage limit.", cleanup_confirmed=True, pause_worker="usage_limit")

        routing = SearchRoutingAdapter("https://synthetic.invalid", Assistant(), clock=lambda: 0.0)
        routing.collector = Collected()
        result = routing.run(self.search_claim(["linkedin", "public"]), self.ProgressControl())
        self.assertEqual(result.status, "waiting_for_user")
        self.assertEqual(result.pause_worker, "usage_limit")

    def test_a_paused_assistant_still_holds_the_search(self):
        from scripts.compass_worker.runner import AdapterResult

        class Assistant:
            def run(self, claim, control):
                return AdapterResult(status="waiting_for_user", summary="Usage limit.", cleanup_confirmed=True, pause_worker="usage_limit")

        result = self.routing(Assistant()).run(self.search_claim(["linkedin", "public"]), self.ProgressControl())
        self.assertEqual(result.status, "waiting_for_user")
        self.assertEqual(result.pause_worker, "usage_limit")


class SigninConnectionTest(unittest.TestCase):
    """A sign-in whose connection is refused hands the owner no link and says why."""

    HOSTED = {"BROWSER_USE_API_KEY": "synthetic-key", "COMPASS_LINKEDIN_PROFILE_ID": "profile-1"}

    @staticmethod
    def claim():
        claim = signin_claim()
        # Claimed just now, so the allocation window is still open.
        claim.task["startedAt"] = datetime.now(timezone.utc).isoformat()
        return claim

    @staticmethod
    def provider(report, calls):
        """A stand-in for CloudBrowser.request: no leftover sign-ins, and ``report`` as the connection."""
        def request(self, method, path, body=None):
            calls.append((method, path))
            if path.startswith("/browsers?"):
                return {"totalItems": 0, "items": []}
            if path.endswith("/proxy"):
                return report
            if method == "POST":
                return {"id": "browser-1", "cdpUrl": "wss://synthetic.invalid/cdp", "liveUrl": LIVE}
            if method == "PATCH":
                return {}
            return {"id": "browser-1", "status": "stopped"}
        return request

    def run_signin(self, environment, report=MANAGED, factory=None):
        calls, mcp, popen = [], Mcp(), MagicMock()
        clock = Clock()
        signin = LinkedInSignin("https://synthetic.invalid",
                                browser_factory=factory or browser_module.configured_browser,
                                mcp_factory=lambda *_args: mcp, clock=clock, sleep=clock.sleep, probe_seconds=4)
        with patch.dict(os.environ, environment, clear=True), \
                patch.object(CloudBrowser, "request", self.provider(report, calls)), \
                patch.object(browser_module.subprocess, "Popen", popen):
            result = signin.run(self.claim(), Control())
        popen.assert_not_called()  # No Node transport, so no LinkedIn page.
        return result, mcp, calls

    def assert_refused(self, result, mcp, message, *, swept=False):
        """A refused sign-in. ``swept`` says whether the session got as far as its sweep of the profile."""
        self.assertEqual(result.status, "failed")
        self.assertFalse(result.retryable)
        self.assertEqual(result.summary, message)
        self.assertTrue(result.cleanup_confirmed)
        self.assertEqual(result.result["linkedin_signin"]["outcome"], "failed")
        self.assertEqual(mcp.calls, [("finish_linkedin_signin", {"outcome": "failed", "browser_closed": True,
                                                                 "swept": swept})])
        self.assertNotIn("open_linkedin_signin", [name for name, _ in mcp.calls])
        self.assertNotIn("fictional-secret", repr(result))

    def test_without_a_country_no_sign_in_link_is_handed_over(self):
        with self.assertRaises(ConnectionRefused) as expected:
            CloudBrowser("synthetic-key", "profile-1").start()
        result, mcp, calls = self.run_signin(self.HOSTED)
        self.assert_refused(result, mcp, str(expected.exception))
        # Nothing is asked of the provider: no browser, and no sweep of old ones either.
        self.assertEqual(calls, [])

    def test_a_factory_that_refuses_is_reported_as_a_failed_sign_in(self):
        message = "Set the country; LinkedIn was not opened."

        def refusing(**_kwargs):
            raise ConnectionRefused(message)

        result, mcp, _calls = self.run_signin(self.HOSTED, factory=refusing)
        self.assert_refused(result, mcp, message)
        self.assertEqual(result.result["linkedin_signin"]["browser_usage"], {})

    def test_another_country_stops_the_hosted_browser_before_any_link(self):
        report = {**MANAGED, "country": "yy"}
        expected_calls = []
        cloud = CloudBrowser("synthetic-key", "profile-1", country="zz")
        with patch.object(CloudBrowser, "request", self.provider(report, expected_calls)), \
                self.assertRaises(ConnectionRefused) as expected:
            cloud.start()
        result, mcp, calls = self.run_signin({**self.HOSTED, "COMPASS_LINKEDIN_PROXY_COUNTRY": "zz"}, report)
        # This session swept the profile before it allocated, and its own
        # browser's stop was confirmed: both are said.
        self.assert_refused(result, mcp, str(expected.exception), swept=True)
        self.assertIn(("POST", "/browsers"), calls)
        self.assertIn(("GET", "/browsers/browser-1/proxy"), calls)
        self.assertIn(("PATCH", "/browsers/browser-1"), calls)
        self.assertEqual(calls[-1], ("GET", "/browsers/browser-1"))  # Stop confirmed last.
        self.assertEqual(result.result["linkedin_signin"]["browser_usage"]["status"], "stopped")

    def test_a_local_browser_without_the_home_acknowledgement_fails_the_same_way(self):
        local = {"COMPASS_LINKEDIN_CDP_URL": "ws://127.0.0.1:9222"}
        with patch.dict(os.environ, local, clear=True), self.assertRaises(ConnectionRefused) as expected:
            browser_module.configured_browser()
        result, mcp, calls = self.run_signin(local)
        self.assert_refused(result, mcp, str(expected.exception))
        self.assertEqual(calls, [])


class LinkedInAccountTest(unittest.TestCase):
    def test_expected_name_comes_from_the_sign_in_unless_overridden(self):
        task = {"payload": {"linkedinAccount": {"expectedName": "  Alex   Morgan "}}}
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("COMPASS_LINKEDIN_EXPECTED_NAME", None)
            self.assertEqual(expected_account_name(task), "Alex Morgan")
            self.assertEqual(expected_account_name({"payload": {}}), "")
        with patch.dict(os.environ, {"COMPASS_LINKEDIN_EXPECTED_NAME": "Operator Override"}):
            self.assertEqual(expected_account_name(task), "Operator Override")

    def test_cloud_browser_allows_resizing_only_for_sign_in(self):
        sent = []
        for resizing in (False, True):
            browser = CloudBrowser("synthetic-key", "profile-1", country="zz", allow_resizing=resizing)
            browser.request = allocation_recorder(sent)
            browser.start()
        self.assertNotIn("allowResizing", sent[0])
        self.assertTrue(sent[1]["allowResizing"])

    def test_a_new_sign_in_first_stops_leftover_sign_in_browsers_on_the_profile(self):
        calls = []
        listing = {"totalItems": 3, "items": [
            {"id": "old-signin", "profileId": "profile-1", "status": "active", "metadata": {"purpose": "compass-linkedin-signin"}},
            {"id": "search", "profileId": "profile-1", "status": "active", "metadata": {"purpose": "compass-linkedin"}},
            {"id": "other-profile", "profileId": "profile-2", "status": "active", "metadata": {"purpose": "compass-linkedin-signin"}},
        ]}

        def request(method, path, body=None):
            calls.append((method, path))
            if method == "GET" and path.startswith("/browsers?"):
                return listing
            if method == "GET":
                return {"status": "stopped"}
            return {}

        cloud = CloudBrowser("synthetic-key", "profile-1", allow_resizing=True)
        cloud.request = request
        cloud.stop_leftover_signins()
        self.assertEqual([c for c in calls if c[0] == "PATCH"], [("PATCH", "/browsers/old-signin")])

    def test_an_unconfirmed_leftover_stop_blocks_the_new_browser(self):
        cloud = CloudBrowser("synthetic-key", "profile-1", allow_resizing=True)
        cloud.request = lambda method, path, body=None: (
            {"totalItems": 1, "items": [{"id": "old-signin", "profileId": "profile-1", "status": "active", "metadata": {"purpose": "compass-linkedin-signin"}}]}
            if path.startswith("/browsers?") else {"status": "active"})
        with self.assertRaises(CloudLifecycleUncertain):
            cloud.stop_leftover_signins()

    def test_the_sweep_reads_every_page(self):
        stopped = []
        unrelated = [{"id": f"x{i}", "profileId": "profile-9", "status": "active", "metadata": {}} for i in range(100)]
        match = {"id": "old-signin", "profileId": "profile-1", "status": "active", "metadata": {"purpose": "compass-linkedin-signin"}}

        def request(method, path, body=None):
            if path.startswith("/browsers?"):
                return {"totalItems": 101, "items": unrelated if "pageNumber=1&" in path else [match]}
            if method == "PATCH":
                stopped.append(path)
                return {}
            return {"status": "stopped"}

        cloud = CloudBrowser("synthetic-key", "profile-1", allow_resizing=True)
        cloud.request = request
        cloud.stop_leftover_signins()
        self.assertEqual(stopped, ["/browsers/old-signin"])

    def test_an_unreadable_list_is_uncertain_not_clean(self):
        cloud = CloudBrowser("synthetic-key", "profile-1", allow_resizing=True)

        def failing(method, path, body=None):
            raise BrowserError("Browser Use returned HTTP 503")

        cloud.request = failing
        with self.assertRaises(CloudLifecycleUncertain):
            cloud.stop_leftover_signins()
        cloud.request = lambda method, path, body=None: {"items": "nonsense"}
        with self.assertRaises(CloudLifecycleUncertain):
            cloud.stop_leftover_signins()

    def test_a_cancelled_worker_stops_nothing(self):
        calls = []
        cloud = CloudBrowser("synthetic-key", "profile-1", allow_resizing=True)
        cloud.request = lambda method, path, body=None: calls.append(path) or {"totalItems": 0, "items": []}
        control = Control()
        control.cancelled = True
        with self.assertRaises(BrowserError):
            cloud.stop_leftover_signins(control)
        self.assertEqual(calls, [])

    def test_a_late_or_suspended_worker_neither_sweeps_nor_allocates(self):
        import time as real_time
        calls = []
        cloud = CloudBrowser("synthetic-key", "profile-1", allow_resizing=True)
        cloud.request = lambda method, path, body=None: calls.append(path) or {"totalItems": 0, "items": []}
        # The wall clock passed the allocation window (for example while the computer slept).
        cloud.allocate_by = (real_time.monotonic() + 60, real_time.time() - 1)
        with self.assertRaises(BrowserError):
            cloud.stop_leftover_signins(Control())
        self.assertEqual(calls, [])

    def test_a_list_that_changes_while_read_is_read_again(self):
        settled = {"totalItems": 1, "items": [{"id": "old", "profileId": "profile-1", "status": "active", "metadata": {"purpose": "compass-linkedin-signin"}}]}
        pages = iter([
            {"totalItems": 101, "items": [{"id": f"x{i}", "profileId": "p9", "status": "active", "metadata": {}} for i in range(100)]},
            {"totalItems": 100, "items": []},
            settled, settled,
        ])
        stopped = []

        def request(method, path, body=None):
            if path.startswith("/browsers?"):
                return next(pages)
            if method == "PATCH":
                stopped.append(path)
                return {}
            return {"status": "stopped"}

        cloud = CloudBrowser("synthetic-key", "profile-1", allow_resizing=True)
        cloud.request = request
        cloud.stop_leftover_signins()
        self.assertEqual(stopped, ["/browsers/old"])

    def test_an_interrupted_provider_response_is_a_failed_request(self):
        from http.client import IncompleteRead

        class Opener:
            def open(self, request, timeout):
                raise IncompleteRead(b"partial")

        cloud = CloudBrowser("synthetic-key", "profile-1", country="zz", allow_resizing=True)
        cloud.opener = Opener()
        with self.assertRaises(CloudLifecycleUncertain):
            cloud.stop_leftover_signins()
        with self.assertRaises(CloudLifecycleUncertain):
            cloud.start()

    def test_the_allocation_window_counts_from_the_servers_claim(self):
        from datetime import datetime, timedelta, timezone
        from scripts.compass_worker.linkedin_signin import _claimed_at
        long_ago = (datetime.now(timezone.utc) - timedelta(seconds=190)).isoformat().replace("+00:00", "Z")
        claimed = _claimed_at({"startedAt": long_ago})
        cloud = CloudBrowser("synthetic-key", "profile-1", allow_resizing=True)
        import time as real_time
        cloud.allocate_by = (real_time.monotonic() + 60, claimed + 60)
        calls = []
        cloud.request = lambda method, path, body=None: calls.append(path) or {"totalItems": 0, "items": []}
        with self.assertRaises(BrowserError):
            cloud.stop_leftover_signins(Control())
        self.assertEqual(calls, [])
        self.assertEqual(_claimed_at({}), 0.0)

    def test_a_live_predecessor_it_may_no_longer_stop_is_not_clean(self):
        cloud = CloudBrowser("synthetic-key", "profile-1", allow_resizing=True)
        control = Control()

        def request(method, path, body=None):
            control.cancelled = True  # Authority lost while listing.
            return {"totalItems": 1, "items": [{"id": "old", "profileId": "profile-1", "status": "active", "metadata": {"purpose": "compass-linkedin-signin"}}]}

        cloud.request = request
        with self.assertRaises(CloudLifecycleUncertain):
            cloud.stop_leftover_signins(control)

    def test_duplicate_or_unusable_ids_are_not_trusted(self):
        single = {"totalItems": 1, "items": [{"id": "a", "profileId": "p9", "status": "active"}]}
        pages = iter([
            {"totalItems": 2, "items": [{"id": "a", "profileId": "p9", "status": "active"}, {"id": "a", "profileId": "p9", "status": "active"}]},
            single, single,
        ])
        cloud = CloudBrowser("synthetic-key", "profile-1", allow_resizing=True)
        cloud.request = lambda method, path, body=None: next(pages)
        cloud.stop_leftover_signins()  # Re-read after the duplicate, then nothing to stop.
        cloud.request = lambda method, path, body=None: {"totalItems": 1, "items": [{"profileId": "profile-1", "status": "active"}]}
        with self.assertRaises(CloudLifecycleUncertain):
            cloud.stop_leftover_signins()

    def test_a_sign_in_browser_is_matched_by_its_profile_tag_and_never_skipped_blind(self):
        stopped = []
        tagged = {"id": "tagged", "status": "active", "metadata": {"purpose": "compass-linkedin-signin", "profile": "profile-1"}}

        def request(method, path, body=None):
            if path.startswith("/browsers?"):
                return {"totalItems": 1, "items": [tagged]}
            if method == "PATCH":
                stopped.append(path)
                return {}
            return {"status": "stopped"}

        cloud = CloudBrowser("synthetic-key", "profile-1", allow_resizing=True)
        cloud.request = request
        cloud.stop_leftover_signins()
        self.assertEqual(stopped, ["/browsers/tagged"])
        unnamed = {"id": "unnamed", "status": "active", "metadata": {"purpose": "compass-linkedin-signin"}}
        cloud.request = lambda method, path, body=None: {"totalItems": 1, "items": [unnamed]}
        with self.assertRaises(CloudLifecycleUncertain):
            cloud.stop_leftover_signins()

    def test_new_sign_in_browsers_carry_their_profile(self):
        sent = []
        cloud = CloudBrowser("synthetic-key", "profile-1", country="zz", allow_resizing=True)
        cloud.request = allocation_recorder(sent)
        cloud.start()
        self.assertEqual(sent[0]["metadata"], {"purpose": "compass-linkedin-signin", "profile": "profile-1"})

    def test_a_cancelled_session_allocates_no_browser(self):
        from scripts.compass_worker.browser import LinkedInBrowser
        started = []
        cloud = CloudBrowser("synthetic-key", "profile-1", allow_resizing=True)
        cloud.stop_leftover_signins = lambda control=None: None
        cloud.start = lambda: started.append(True) or {"id": "x", "cdpUrl": "wss://x", "liveUrl": LIVE}
        control = Control()
        control.cancelled = True
        with self.assertRaises(BrowserError):
            with LinkedInBrowser(cloud=cloud, control=control):
                pass
        self.assertEqual(started, [])

    def test_workers_with_a_linkedin_browser_advertise_sign_in(self):
        env = {"BROWSER_USE_API_KEY": "synthetic", "COMPASS_LINKEDIN_PROFILE_ID": "profile-1"}
        with patch.dict(os.environ, env):
            self.assertEqual(worker_main._with_signin(None), (*worker_main.ALL_ASSISTANT_KINDS, "linkedin_signin"))
            self.assertEqual(worker_main._with_signin(("search", "question")), ("search", "question", "linkedin_signin"))
            self.assertEqual(worker_main._with_signin(("question",)), ("question",))
        with patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(worker_main._with_signin(None))
            self.assertEqual(worker_main._with_signin(("search",)), ("search",))


if __name__ == "__main__":
    unittest.main()
