"""Owner-started LinkedIn sign-in in a hosted browser.

The app queues a ``linkedin_signin`` task when the owner presses Connect
LinkedIn in Settings. This worker opens LinkedIn's sign-in page in the
configured Browser Use profile, hands the live view link to the app, and watches
for a signed-in account. With exactly one visible account it stops the browser,
which saves the profile, and records that name as the expected identity.

The live view link is a credential: anyone holding it can use the browser. It is
sent once to the task's ``open_linkedin_signin`` tool and never logged or put in
a checkpoint, result or summary. The session ends when its window closes.

After a check, a sign-out or another account, the app asks for a sign-in it can
rely on (``mode: "fresh"``). The worker then accepts only a sign-in it sees
happen in this session: it first removes LinkedIn's session cookie from the
profile, through the browser alone, and requires LinkedIn's own sign-in page
before anything is shown or watched. A profile that was still signed in can
therefore never connect by itself.

Every report of how the session ended says what this worker confirmed about
the profile's browsers: whether its own is gone (``browser_closed``) and
whether it finished stopping any an earlier session left (``swept``).
"""
from __future__ import annotations

from datetime import datetime
import json
import logging
import math
import re
import time
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from .browser import COUNTRY_SETTING, BrowserError, CloudLifecycleUncertain, ConnectionRefused, configured_browser
from .client import ApiError
from .mcp import TaskMcp
from .runner import AdapterResult

DEFAULT_WINDOW_SECONDS = 30 * 60
MIN_WINDOW_SECONDS = 60
PROBE_SECONDS = 4.0
MAX_DESKTOP_CHECKS = 3
# What the worker tells the app when LinkedIn is signed in but the account
# could not be read: the app's card then asks the owner to close the live view,
# after which the browser is desktop-sized again and the next look reads it.
ACCOUNT_UNCONFIRMED = {"linkedin_signin_page": "signed_in_unconfirmed"}
# The checkpoint of a sign-in that had to be seen and failed because LinkedIn
# did not show its sign-in page after the session cookie was removed. Signing
# in again would meet the same page, so the card and the summary point to the
# operator.
SIGN_IN_PAGE_NOT_SHOWN = "sign_in_page_not_shown"
SIGN_IN_PAGE_NOT_SHOWN_SUMMARY = (
    "LinkedIn did not show its usual sign-in page after the worker removed its session, so nothing was saved. "
    "Signing in again would most likely meet the same page: reset the browser profile the worker uses for "
    "LinkedIn first. What the page showed is in this task's checkpoint (linkedin_signin_structure) and the "
    "worker's log.")
ACCOUNT_UNCONFIRMED_REPORTS = 3
MAX_PROBE_FAILURES = 8
# How often a session opens LinkedIn's sign-in page again in a new tab after
# its tab was closed in the live view while the browser was still there.
MAX_REOPENS = 3
# The app's cleanup deadline assumes the hosted browser starts within this of the claim.
ALLOCATE_WITHIN_SECONDS = 60
# A sign-in on the worker's own computer has no live view and no window of its
# own: the app stops waiting at the moment it named (``requestExpiresAt``).
# The worker stops watching this long before that, so that closing its tab and
# reporting still fit.
LOCAL_FINISH_SECONDS = 45
# How often the page is looked at, after LinkedIn's session cookie was removed,
# for LinkedIn's own sign-in page.
SIGNED_OUT_CHECKS = 3


LOGGER = logging.getLogger("compass_worker")
# What a desktop check found at each step of reading the account, when it read
# none (the reader's ``structure``): counts and yes/no answers. Only these
# words pass as values; any other text, a name or an address cannot.
STRUCTURE_KEY = "linkedin_signin_structure"
STRUCTURE_WORDS = frozenset({
    "not_reached", "header", "nav", "jobs", "feed", "login", "check", "other", "reader", "diagnostic",
    "a", "button", "div", "li", "span", "img", "menu", "dialog", "listbox", "region", "list", "group",
    "none", "true", "false", "absent", "checkpoint", "authwall", "home",
})
STRUCTURE_FIELD = re.compile(r"[A-Za-z]{1,24}")
STRUCTURE_LIMIT = 12_000
# The only facts kept from the reader's look at a page that was not the sign-in
# form, each of a fixed form: which kind of page (one of a fixed list), how many
# forms, and eight yes/no answers.
SIGN_IN_PAGE_KINDS = frozenset({"login", "checkpoint", "authwall", "feed", "jobs", "home", "other"})
SIGN_IN_PAGE_ANSWERS = ("usernameField", "emailField", "passwordField", "submitButton", "markedButton", "navigation",
                        "dialog", "frame")


def signin_structure(value, depth: int = 0):
    """The diagnostic's facts with nothing else: only counts, yes/no answers and fixed words survive."""
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value if -100_000 <= value <= 100_000 else None
    if isinstance(value, str):
        return value if value in STRUCTURE_WORDS else None
    if depth >= 6:
        return None
    if isinstance(value, list):
        items = [signin_structure(item, depth + 1) for item in value[:6]]
        return [item for item in items if item is not None]
    if isinstance(value, dict):
        facts = {}
        for key, item in list(value.items())[:48]:
            if isinstance(key, str) and STRUCTURE_FIELD.fullmatch(key):
                kept = signin_structure(item, depth + 1)
                if kept is not None:
                    facts[key] = kept
        return facts
    return None


def structure_of(auth):
    """The diagnostic a desktop check sent along, cleaned, or None."""
    facts = signin_structure(auth.get("structure")) if isinstance(auth, dict) else None
    if not isinstance(facts, dict) or not facts:
        return None
    return facts if len(json.dumps(facts, separators=(",", ":"))) <= STRUCTURE_LIMIT else {"tooLarge": True}


class SignInNotFresh(BrowserError):
    """The profile could not be shown to be signed out, so no sign-in in it can be relied on.

    ``facts``: when LinkedIn did not show its sign-in page, what the last
    look found (counts, yes/no answers and fixed words only); otherwise None.
    """

    def __init__(self, message: str, facts=None):
        super().__init__(message)
        self.facts = facts


def page_facts(shown):
    """The reader's facts about a page, each checked for its own form; "absent" when there are none.

    Named keys only, and each value only in its own form (a word from the
    fixed list, a count, a yes/no answer): nothing nested, so no word from
    the page can arrive as a key or a value.
    """
    if not isinstance(shown, dict):
        return "absent"
    facts = {}
    kind = shown.get("kind")
    # A word first: anything else (a list, an object) is not looked up at all.
    if isinstance(kind, str) and kind in SIGN_IN_PAGE_KINDS:
        facts["kind"] = kind
    forms = shown.get("forms")
    if isinstance(forms, int) and not isinstance(forms, bool) and 0 <= forms <= 100:
        facts["forms"] = forms
    for key in SIGN_IN_PAGE_ANSWERS:
        if isinstance(shown.get(key), bool):
            facts[key] = shown[key]
    return facts


def sign_in_page_facts(auth, looks: int, at_opening: bool = False):
    """What a page the worker could not accept as LinkedIn's sign-in page showed, cleaned.

    Only counts, yes/no answers and the fixed words of ``STRUCTURE_WORDS``
    pass: never a word from the page, its address or an account name.
    ``at_opening``: the reader saw it while it waited for the sign-in page's
    form, before the worker's own looks.
    """
    page = auth if isinstance(auth, dict) else {}
    identities = page.get("identities")
    shown = page_facts(page.get("signInPage"))
    facts = signin_structure({
        "looks": looks,
        "atOpening": at_opening,
        "answered": isinstance(auth, dict),
        "linkedin": page.get("linkedin") is True,
        "signedIn": page.get("authenticated") is True,
        "check": page.get("challenge") is True,
        "restricted": page.get("restricted") is True,
        "signInForm": page.get("signInForm") is True,
        # LinkedIn's navigation with its account button, at whatever address.
        "accountNavigation": page.get("accountNavigation") is True,
        "names": len(identities) if isinstance(identities, list) else 0,
        "page": shown,
    })
    return facts if len(json.dumps(facts, separators=(",", ":"))) <= STRUCTURE_LIMIT else {"tooLarge": True}


def live_view_link(url) -> str:
    """The provider's live view, fitted to the owner's screen (``fit=1``), with no tabs or toolbar (``ui=false``).

    Without its tab bar the owner cannot close LinkedIn's tab by mistake (the
    first real sign-in from a phone ended that way), and the page has the room.
    """
    if not isinstance(url, str) or len(url) > 3_900:
        raise BrowserError("The hosted browser returned no usable live view")
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname:
        raise BrowserError("The hosted browser returned no usable live view")
    query = [(key, value) for key, value in parse_qsl(parts.query, keep_blank_values=True) if key not in {"fit", "ui"}]
    query += [("fit", "1"), ("ui", "false")]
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


def _moment(value) -> float | None:
    """An ISO time with its offset, as seconds since 1970; None when it is not one."""
    if isinstance(value, str) and len(value) <= 64:
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            if parsed.tzinfo is not None:
                return parsed.timestamp()
        except (ValueError, OverflowError, OSError):
            pass
    return None


def _claimed_at(task) -> float:
    """The server's claim time (wall clock), so time the worker's computer slept
    before this code ran still counts. Without it, no allocation is allowed."""
    return _moment(task.get("startedAt") if isinstance(task, dict) else None) or 0.0


def _window_seconds(payload) -> int:
    value = payload.get("windowSeconds") if isinstance(payload, dict) else None
    if not isinstance(value, int) or isinstance(value, bool):
        return DEFAULT_WINDOW_SECONDS
    return max(MIN_WINDOW_SECONDS, min(DEFAULT_WINDOW_SECONDS, value))


SIGN_IN_SURFACE = re.compile(r"/(?:uas/)?login(?:/en-us)?/?")


def on_sign_in_page(auth) -> bool:
    """LinkedIn shows its own sign-in page, so nobody is signed in.

    A CAPTCHA or restriction notice on a signed-in page is a challenge, not a
    sign-in page, and does not count.
    """
    if not isinstance(auth, dict) or auth.get("linkedin") is not True or auth.get("authenticated"):
        return False
    path = auth.get("pathname")
    return (isinstance(path, str) and bool(SIGN_IN_SURFACE.fullmatch(path))
            and auth.get("signInForm") is True and not auth.get("restricted")
            and auth.get("authenticated") is False and auth.get("identities") == [])


def browser_stopped(browser) -> bool:
    """True once the browser process and any hosted session are confirmed gone."""
    if browser is None:
        return True
    if getattr(browser, "process", None) is not None:
        return False
    cloud = getattr(browser, "cloud", None)
    return cloud is None or getattr(cloud, "browser_id", None) is None


def browser_closed(browser) -> bool:
    """Whether the browser this session started is confirmed gone. True when it started none.

    Hosted: the provider confirmed the stop, or nothing was allocated. Local:
    the reader said the browser confirmed its tab is gone, or it opened none.
    """
    if browser is None:
        return True
    told = getattr(browser, "closed", None)
    return told if isinstance(told, bool) else browser_stopped(browser)


def swept(browser) -> bool:
    """Whether this worker finished stopping the sign-in browsers earlier sessions may have left on the profile.

    False when it never got that far, and always for a local browser, which
    has nothing it could stop.
    """
    return browser is not None and getattr(browser, "swept", False) is True


class LinkedInSignin:
    def __init__(self, app_url: str, *, browser_factory=configured_browser, mcp_factory=TaskMcp,
                 clock=time.monotonic, sleep=time.sleep, probe_seconds: float = PROBE_SECONDS,
                 wall_clock=time.time):
        self.app_url = app_url
        self.browser_factory, self.mcp_factory = browser_factory, mcp_factory
        self.clock, self.sleep, self.probe_seconds = clock, sleep, probe_seconds
        # The time of day, compared with the moment the app said it stops waiting.
        self.wall_clock = wall_clock

    def _wait(self, control, seconds: float) -> None:
        end = self.clock() + seconds
        while not control.cancelled and self.clock() < end:
            self.sleep(min(0.5, max(0.0, end - self.clock())))

    @staticmethod
    def _result(status, summary, outcome, browser, *, retryable=False, checkpoint=None, cleanup_confirmed=None):
        usage = browser.usage if browser is not None and isinstance(browser.usage, dict) else {}
        confirmed = (browser_stopped(browser) and browser_closed(browser)) if cleanup_confirmed is None else cleanup_confirmed
        return AdapterResult(status=status, summary=summary, cleanup_confirmed=confirmed,
                             retryable=retryable, checkpoint=checkpoint,
                             result={"linkedin_signin": {"outcome": outcome, "browser_usage": usage}})

    def _baseline(self, browser):
        """Before the link is shown: which account, if any, the profile already holds.

        Returns (identity, confirmed_signed_out). An account that is signed in
        but unreadable is neither, so a switch then waits for a sign-in page.
        """
        for _attempt in range(3):
            auth = browser.command("probe")
            identity = single_identity(auth)
            if identity is None and left_sign_in(auth):
                auth = browser.command("desktop")
                identity = single_identity(auth)
            if identity is not None:
                browser.command("login")  # Back to the phone-fitted page for the owner.
                return identity, False
            if on_sign_in_page(auth):
                return None, True
        browser.command("login")
        return None, False

    @staticmethod
    def _finish(mcp, browser, outcome, **more):
        """Tells the app how the session ended and what is known about the profile's browsers."""
        return mcp.call("finish_linkedin_signin", outcome=outcome, **more,
                        browser_closed=browser_closed(browser), swept=swept(browser))

    @staticmethod
    def _require_signed_out(browser) -> None:
        """Makes sure nobody is signed in to LinkedIn in this profile, before a sign-in that must be seen.

        LinkedIn's session cookie is removed through the browser alone (no
        request to LinkedIn, no other cookie touched), the browser must
        confirm it is gone, and LinkedIn's own sign-in page must then show
        (opening it waits a few seconds for its form, only looking; a notice,
        an account or a check page seen during that wait decides, even if the
        form follows).
        Anything else, a page that still shows an account or a check
        included, means the sign-in could not be told from a session that was
        already there: SignInNotFresh, and nothing is saved. Then the last
        look's yes/no facts are logged and kept with the error.
        """
        forgotten = browser.command("forget_session")
        if not isinstance(forgotten, dict) or forgotten.get("forgotten") is not True:
            raise SignInNotFresh("The browser did not confirm that LinkedIn's session was removed")
        opened = browser.command("login")
        earlier = opened.get("earlier") if isinstance(opened, dict) else None
        auth, looks = None, 0
        if isinstance(earlier, dict):
            # While the reader waited for the form, the page showed a notice,
            # an account or a check page: a clean form drawn after it does not
            # undo that, so it is the look that decides.
            auth, looks = earlier, 1
        else:
            for _attempt in range(SIGNED_OUT_CHECKS):
                auth = browser.command("probe", pageFacts=True)
                looks += 1
                if on_sign_in_page(auth):
                    return
                if isinstance(auth, dict) and (auth.get("authenticated") or auth.get("challenge")):
                    break
        facts = sign_in_page_facts(auth, looks, at_opening=isinstance(earlier, dict))
        LOGGER.info("LinkedIn sign-in: LinkedIn did not show its sign-in page after the session was removed; what it showed: %s",
                    json.dumps(facts, separators=(",", ":"), sort_keys=True))
        raise SignInNotFresh("LinkedIn did not show its sign-in page", facts)

    def _local_watch_seconds(self, task, payload, window: int) -> float:
        """How long a sign-in on the worker's own computer may be watched for.

        Until 45 seconds before the moment the app said it stops waiting.
        When the app named none, the task's own window counted from its claim
        is used; with neither, nothing is watched.
        """
        expires = _moment(payload.get("requestExpiresAt") if isinstance(payload, dict) else None)
        if expires is None:
            claimed = _claimed_at(task)
            expires = claimed + window if claimed else None
        if expires is None:
            return 0.0
        return max(0.0, min(float(window), expires - self.wall_clock() - LOCAL_FINISH_SECONDS))

    def _watch(self, browser, control, deadline: float, switching: bool, initial, signed_out_seen: bool):
        """Probe until one account is signed in, the window closes, or the owner cancels."""
        desktop_checks = failures = unconfirmed_reports = reopens = 0
        # What the app was last told about an account nobody can read:
        # "unread", "clear" (nothing yet, or taken back), or None after a word
        # the app did not answer, which it may or may not have kept.
        told = "clear"
        structure = None
        while not control.cancelled and self.clock() < deadline:
            self._wait(control, self.probe_seconds)
            if control.cancelled or self.clock() >= deadline:
                break
            try:
                auth = browser.command("probe")
                identity = single_identity(auth)
                if identity is None and left_sign_in(auth) and desktop_checks < MAX_DESKTOP_CHECKS:
                    auth = browser.command("desktop")
                    desktop_checks += 1  # Only a completed check uses one up.
                    identity = single_identity(auth)
                    structure = structure_of(auth) or structure
                    if identity is None and not (isinstance(auth, dict) and auth.get("authenticated")):
                        browser.command("login")
                failures = 0
            except BrowserError:
                if control.cancelled:
                    break
                failures += 1
                # The owner may have closed LinkedIn's tab: while the browser is
                # there, the sign-in page opens again in a new tab, with fresh
                # desktop checks, instead of the session failing.
                # Every request that may have opened a tab counts, answered
                # or not; only "the tab is still there" does not.
                if reopens < MAX_REOPENS:
                    reopen = self._reopen(browser)
                    if reopen != "kept":
                        reopens += 1
                    if reopen == "reopened":
                        failures = desktop_checks = 0
                        continue
                if failures >= MAX_PROBE_FAILURES:
                    raise
                continue
            # A probe can block; a sign-in first seen after the window closed does not count.
            if self.clock() >= deadline:
                break
            signed_out_seen = signed_out_seen or on_sign_in_page(auth)
            # Signed out again after the report, or after a word that may have
            # arrived: the card must stop asking her to close the sign-in, and
            # a later unread account is told again.
            if told != "clear" and on_sign_in_page(auth):
                told = "clear" if self._clear_account_unconfirmed(control) else None
            if identity is None:
                # Every desktop check is used up and LinkedIn still shows a
                # signed-in page nobody can read at the live view's size: the
                # owner is told, instead of a wait that ends in silence. A
                # report or a taking back the app did not answer is followed
                # by this report the next time the page shows it.
                if (told != "unread" and unconfirmed_reports < ACCOUNT_UNCONFIRMED_REPORTS
                        and desktop_checks >= MAX_DESKTOP_CHECKS and left_sign_in(auth)):
                    unconfirmed_reports += 1
                    told = "unread" if self._report_account_unconfirmed(control, structure) else None
                continue
            if not switching or signed_out_seen or (initial is not None and identity != initial):
                return identity
        return None

    @staticmethod
    def _reopen(browser) -> str:
        """Asks for the sign-in page again if the browser's LinkedIn tab is gone.

        "reopened" when it opened again, "kept" when the tab was still there
        and nothing was done, and "failed" otherwise: a tab may then have
        opened all the same.
        """
        try:
            answer = browser.command("reopen")
        except BrowserError:
            return "failed"
        if isinstance(answer, dict) and answer.get("reopened") is True:
            return "reopened"
        if isinstance(answer, dict) and answer.get("reopened") is False:
            return "kept"
        return "failed"

    @staticmethod
    def _clear_account_unconfirmed(control) -> bool:
        """Takes back the report that the account is unread, once LinkedIn shows its sign-in page again. True when the app answered that it took it."""
        report = getattr(control, "report_progress", None)
        if report is None:
            return True
        try:
            return report(checkpoint={"linkedin_signin_page": None, STRUCTURE_KEY: None},
                          message="LinkedIn shows its sign-in page again.") is not False
        except Exception:  # noqa: BLE001 - the watch goes on whatever the app answered.
            return False

    @staticmethod
    def _report_account_unconfirmed(control, structure=None) -> bool:
        """Tells the app the page is signed in but its account is unread. False when the app did not take it.

        The report carries what the last desktop check found at each step
        (``linkedin_signin_structure``), which is also logged: counts and
        yes/no answers only.
        """
        checkpoint = dict(ACCOUNT_UNCONFIRMED)
        if structure:
            checkpoint[STRUCTURE_KEY] = structure
            LOGGER.info("LinkedIn sign-in: account unread; what each step found: %s",
                        json.dumps(structure, separators=(",", ":"), sort_keys=True))
        report = getattr(control, "report_progress", None)
        if report is None:
            return True
        try:
            return report(checkpoint=checkpoint,
                          message="LinkedIn looks signed in, but the account could not be read while the sign-in page is open.") is not False
        except Exception:  # noqa: BLE001 - the watch goes on whatever the app answered.
            return False

    def run(self, claim, control):
        payload = claim.task.get("payload") or {}
        window = _window_seconds(payload)
        mode = payload.get("mode") if isinstance(payload, dict) else None
        switching = mode == "switch"
        # A sign-in that has to be seen to happen: after a check, a sign-out
        # or another account, a session the profile still holds proves nothing.
        fresh = mode == "fresh"
        mcp = self.mcp_factory(self.app_url, claim)
        browser = None
        account = None
        try:
            browser = self.browser_factory(control=control, minutes=min(60, math.ceil(window / 60) + 2),
                                           allow_resizing=True)
            if browser.cloud is not None and hasattr(browser.cloud, "allocate_by"):
                browser.cloud.allocate_by = (time.monotonic() + ALLOCATE_WITHIN_SECONDS,
                                             _claimed_at(claim.task) + ALLOCATE_WITHIN_SECONDS)
            if browser.cloud is None and fresh:
                # A local browser has no live view. The session signs the
                # browser out of LinkedIn, opens the sign-in page in its tab
                # and watches while the operator signs in on that computer.
                with browser:
                    self._require_signed_out(browser)
                    account = self._watch(
                        browser, control, self.clock() + self._local_watch_seconds(claim.task, payload, window),
                        True, None, True)
                if control.cancelled:
                    return self._result("failed", "The LinkedIn sign-in was cancelled.", "cancelled", browser)
                if account is None:
                    self._finish(mcp, browser, "expired")
                    return self._result("succeeded", "Nobody signed in to LinkedIn in the worker's browser before the request ran out. Nothing was saved.",
                                        "expired", browser)
                return self._connected(mcp, account, browser)
            if browser.cloud is None:
                # A local browser has no live view. Its operator signs in (or
                # switches account) on that computer before connecting; this
                # session only reads which account is signed in.
                with browser:
                    account = single_identity(browser.command("desktop"))
                if account is None:
                    self._finish(mcp, browser, "failed")
                    return self._result("failed", "This worker uses a browser on its own computer. Sign in to LinkedIn there, then connect again.",
                                        "failed", browser)
                return self._connected(mcp, account, browser)
            with browser:
                if fresh:
                    # Before any link is shown.
                    self._require_signed_out(browser)
                    initial, signed_out, switching = None, True, True
                else:
                    browser.command("login")
                    initial, signed_out = self._baseline(browser) if switching else (None, True)
                # Start the clock before handing over the link: the app's window
                # starts when it receives it, so this deadline is never later.
                opened_at = self.clock()
                opened = mcp.call("open_linkedin_signin", live_url=live_view_link(browser.live_url))
                granted = opened.get("window_seconds") if isinstance(opened, dict) else None
                if isinstance(granted, int) and not isinstance(granted, bool) and MIN_WINDOW_SECONDS <= granted <= window:
                    window = granted
                account = self._watch(browser, control, opened_at + window, switching, initial, signed_out)
            # Leaving the block stopped the hosted browser and confirmed it; the
            # profile keeps the sign-in from that point.
            if control.cancelled:
                return self._result("failed", "The LinkedIn sign-in was cancelled.", "cancelled", browser)
            if account is None:
                self._finish(mcp, browser, "expired")
                return self._result("succeeded", "The LinkedIn sign-in window closed before anyone signed in. Nothing was saved.",
                                    "expired", browser)
            return self._connected(mcp, account, browser)
        except CloudLifecycleUncertain as error:
            # Allocation or stop is uncertain, whether or not the provider gave an
            # ID: never attest cleanup. The app erases the link at once and keeps
            # its own deadline before another hosted browser may start.
            return self._result("waiting_for_user", "The hosted browser did not confirm it stopped. It closes by itself within the sign-in window; connect again after that.",
                                "failed", browser, cleanup_confirmed=False,
                                checkpoint={"linkedin_signin": {"cleanup": "unconfirmed", "browser_id": error.browser_id}})
        except ConnectionRefused as error:
            # No LinkedIn page was opened. The message says which setting or
            # connection was missing and names no address.
            self._report_failure(mcp, control, browser)
            return self._result("failed", str(error), "failed", browser)
        except SignInNotFresh as error:
            self._report_failure(mcp, control, browser)
            if error.facts is not None:
                # LinkedIn showed another page. Trying again would meet it too,
                # so the card and this summary point to the operator.
                return self._result("failed", SIGN_IN_PAGE_NOT_SHOWN_SUMMARY, "failed", browser,
                                    checkpoint={"linkedin_signin_page": SIGN_IN_PAGE_NOT_SHOWN, STRUCTURE_KEY: error.facts})
            return self._result("failed", "The worker could not confirm that LinkedIn was signed out in its browser before the sign-in, so nothing was saved. Connect again.",
                                "failed", browser)
        except BrowserError:
            self._report_failure(mcp, control, browser)
            return self._result("failed", "The LinkedIn sign-in could not be opened.", "failed", browser)
        except ApiError as error:
            self._report_failure(mcp, control, browser)
            return self._result("failed", "The app did not accept the LinkedIn sign-in.", "failed", browser,
                                retryable=error.retryable and not control.cancelled)

    @staticmethod
    def _connection(browser) -> str | None:
        """The connection the sign-in browser used, as the app wants it named.

        The two-letter country of the home-type connection the provider
        confirmed for a hosted browser, or ``local`` for a browser on the
        worker's own computer (which is allowed only where its operator has
        said that computer is on the home connection). None when the session
        confirmed neither: nothing is made up.
        """
        record = getattr(browser, "connection", None)
        if not isinstance(record, dict):
            return None
        mode, country = record.get("mode"), record.get("country")
        if mode == "local":
            return "local"
        if mode == "managed" and isinstance(country, str) and re.fullmatch(r"[A-Za-z]{2}", country):
            return country.lower()
        return None

    def _connected(self, mcp, account, browser):
        """Report the account; the app may still refuse a sign-in that came too late."""
        record = getattr(browser, "connection", None)
        if isinstance(record, dict) and record.get("held") is False:
            # The provider's last report, read before the browser stopped,
            # said outright that the connection was not the one required
            # (not home-type, or another country). No country is saved for a
            # sign-in made over it.
            self._finish(mcp, browser, "failed")
            return self._result("failed", "When the sign-in ended, the browser provider no longer reported a home-type connection "
                                f"in the country set in {COUNTRY_SETTING}, so the LinkedIn sign-in was not saved. "
                                "Check that setting, then connect again.", "failed", browser)
        connection = self._connection(browser)
        if connection is None:
            # The app saves a sign-in only with the connection it was made
            # over. A session that cannot name one saves nothing.
            self._finish(mcp, browser, "failed")
            return self._result("failed", "The sign-in browser did not confirm its connection, so the LinkedIn sign-in was not saved.",
                                "failed", browser)
        finished = self._finish(mcp, browser, "connected", account_name=account, connection=connection)
        if isinstance(finished, dict) and finished.get("outcome") == "failed":
            return self._result("failed", "LinkedIn needs a new sign-in. Nothing was saved.", "failed", browser)
        if isinstance(finished, dict) and finished.get("outcome") == "expired":
            return self._result("succeeded", "The LinkedIn sign-in finished after its window closed. Nothing was saved.",
                                "expired", browser)
        return self._result("succeeded", "LinkedIn sign-in saved.", "connected", browser)

    def _report_failure(self, mcp, control, browser):
        # A cancelled session reports nothing: the app has already moved on.
        # Any other failure is reported, and says honestly whether this
        # session's browser is gone and whether the sweep was finished: the
        # app keeps its hold on the profile for whatever is not confirmed.
        if control.cancelled:
            return
        try:
            self._finish(mcp, browser, "failed")
        except ApiError:
            pass
