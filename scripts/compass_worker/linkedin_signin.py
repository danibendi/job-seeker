"""Owner-started LinkedIn sign-in in a hosted browser.

The app queues a ``linkedin_signin`` task when the owner presses Connect
LinkedIn in Settings. This worker opens LinkedIn's sign-in page in the
configured Browser Use profile, hands the live view link to the app, and watches
for a signed-in account. With exactly one visible account it stops the browser,
which saves the profile, and records that name as the expected identity.

The live view link is a credential: anyone holding it can use the browser. It is
sent once to the task's ``open_linkedin_signin`` tool and never logged or put in
a checkpoint, result or summary. The session ends when its window closes.
"""
from __future__ import annotations

import math
import time
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from .browser import BrowserError, CloudLifecycleUncertain, configured_browser
from .client import ApiError
from .mcp import TaskMcp
from .runner import AdapterResult

DEFAULT_WINDOW_SECONDS = 30 * 60
MIN_WINDOW_SECONDS = 60
PROBE_SECONDS = 4.0
MAX_DESKTOP_CHECKS = 3
MAX_PROBE_FAILURES = 8


def live_view_link(url) -> str:
    """The provider's live view, fitted to the owner's screen (``fit=1``)."""
    if not isinstance(url, str) or len(url) > 3_900:
        raise BrowserError("The hosted browser returned no usable live view")
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname:
        raise BrowserError("The hosted browser returned no usable live view")
    query = [(key, value) for key, value in parse_qsl(parts.query, keep_blank_values=True) if key != "fit"]
    query.append(("fit", "1"))
    return urlunsplit(parts._replace(query=urlencode(query)))


def single_identity(auth) -> str | None:
    """The one account name a signed-in LinkedIn page shows, else None."""
    if not isinstance(auth, dict) or not auth.get("authenticated") or auth.get("challenge"):
        return None
    names = {" ".join(name.split()) for name in auth.get("identities", [])
             if isinstance(name, str) and name.strip()}
    if len(names) != 1:
        return None
    name = next(iter(names))
    return name if len(name) <= 200 else None


def left_sign_in(auth) -> bool:
    """LinkedIn moved on from its sign-in pages, but the account name is not readable yet.

    A phone-sized page hides the navigation that names the account. Only a
    LinkedIn page counts: a Google or Apple sign-in in progress is left alone.
    """
    if not isinstance(auth, dict) or auth.get("linkedin") is not True or auth.get("challenge"):
        return False
    path = auth.get("pathname")
    return isinstance(path, str) and path not in {"", "/"}


def _window_seconds(payload) -> int:
    value = payload.get("windowSeconds") if isinstance(payload, dict) else None
    if not isinstance(value, int) or isinstance(value, bool):
        return DEFAULT_WINDOW_SECONDS
    return max(MIN_WINDOW_SECONDS, min(DEFAULT_WINDOW_SECONDS, value))


class LinkedInSignin:
    def __init__(self, app_url: str, *, browser_factory=configured_browser, mcp_factory=TaskMcp,
                 clock=time.monotonic, sleep=time.sleep, probe_seconds: float = PROBE_SECONDS):
        self.app_url = app_url
        self.browser_factory, self.mcp_factory = browser_factory, mcp_factory
        self.clock, self.sleep, self.probe_seconds = clock, sleep, probe_seconds

    def _wait(self, control, seconds: float) -> None:
        end = self.clock() + seconds
        while not control.cancelled and self.clock() < end:
            self.sleep(min(0.5, max(0.0, end - self.clock())))

    @staticmethod
    def _result(status, summary, outcome, browser, *, cleanup_confirmed=True, retryable=False):
        usage = browser.usage if browser is not None and isinstance(browser.usage, dict) else {}
        return AdapterResult(status=status, summary=summary, cleanup_confirmed=cleanup_confirmed, retryable=retryable,
                             result={"linkedin_signin": {"outcome": outcome, "browser_usage": usage}})

    def _watch(self, browser, control, deadline: float, switching: bool):
        """Probe until one account is signed in, the window closes, or the owner cancels."""
        initial = None
        first = True
        desktop_checks = failures = 0
        while not control.cancelled and self.clock() < deadline:
            self._wait(control, self.probe_seconds)
            if control.cancelled or self.clock() >= deadline:
                break
            try:
                auth = browser.command("probe")
                identity = single_identity(auth)
                if identity is None and left_sign_in(auth) and desktop_checks < MAX_DESKTOP_CHECKS:
                    desktop_checks += 1
                    auth = browser.command("desktop")
                    identity = single_identity(auth)
                    if identity is None and not (isinstance(auth, dict) and auth.get("authenticated")):
                        browser.command("login")
                failures = 0
            except BrowserError:
                if control.cancelled:
                    break
                failures += 1
                if failures >= MAX_PROBE_FAILURES:
                    raise
                continue
            if first:
                # Switching account: an account already signed in when the
                # browser opened does not count until a different one appears.
                initial, first = identity, False
                if switching and identity is not None:
                    continue
            if identity is not None and not (switching and identity == initial):
                return identity
        return None

    def run(self, claim, control):
        payload = claim.task.get("payload") or {}
        window = _window_seconds(payload)
        switching = isinstance(payload, dict) and payload.get("mode") == "switch"
        mcp = self.mcp_factory(self.app_url, claim)
        browser = None
        cleanup_confirmed = True
        account = None
        try:
            browser = self.browser_factory(control=control, minutes=min(60, math.ceil(window / 60) + 2),
                                           allow_resizing=True)
            if browser.cloud is None:
                # A local browser has no live view. Its operator signs in on that
                # computer; this session only reads which account is signed in.
                cleanup_confirmed = False
                with browser:
                    account = single_identity(browser.command("desktop"))
                cleanup_confirmed = True
                if account is None:
                    mcp.call("finish_linkedin_signin", outcome="failed")
                    return self._result("failed", "This worker uses a browser on its own computer. Sign in to LinkedIn there, then connect again.",
                                        "failed", browser)
                mcp.call("finish_linkedin_signin", outcome="connected", account_name=account)
                return self._result("succeeded", "LinkedIn sign-in saved.", "connected", browser)
            cleanup_confirmed = False
            with browser:
                browser.command("login")
                opened = mcp.call("open_linkedin_signin", live_url=live_view_link(browser.live_url))
                granted = opened.get("window_seconds") if isinstance(opened, dict) else None
                if isinstance(granted, int) and not isinstance(granted, bool) and MIN_WINDOW_SECONDS <= granted <= window:
                    window = granted
                account = self._watch(browser, control, self.clock() + window, switching)
            # Leaving the block stopped the hosted browser and confirmed it; the
            # profile keeps the sign-in from that point.
            cleanup_confirmed = True
            if control.cancelled:
                return self._result("failed", "The LinkedIn sign-in was cancelled.", "cancelled", browser)
            if account is None:
                mcp.call("finish_linkedin_signin", outcome="expired")
                return self._result("succeeded", "The LinkedIn sign-in window closed before anyone signed in. Nothing was saved.",
                                    "expired", browser)
            mcp.call("finish_linkedin_signin", outcome="connected", account_name=account)
            return self._result("succeeded", "LinkedIn sign-in saved.", "connected", browser)
        except CloudLifecycleUncertain:
            self._report_failure(mcp, control)
            return self._result("failed", "The hosted browser did not confirm it stopped; check it before connecting again.",
                                "failed", browser, cleanup_confirmed=False)
        except BrowserError:
            self._report_failure(mcp, control)
            return self._result("failed", "The LinkedIn sign-in could not be opened.", "failed", browser,
                                cleanup_confirmed=cleanup_confirmed)
        except ApiError as error:
            self._report_failure(mcp, control)
            return self._result("failed", "The app did not accept the LinkedIn sign-in.", "failed", browser,
                                cleanup_confirmed=cleanup_confirmed, retryable=error.retryable and not control.cancelled)

    @staticmethod
    def _report_failure(mcp, control):
        if control.cancelled:
            return
        try:
            mcp.call("finish_linkedin_signin", outcome="failed")
        except ApiError:
            pass
