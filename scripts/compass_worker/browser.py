"""Bounded browser lifecycle for LinkedIn, with optional Browser Use V4 hosting.

Cloud browser profiles hold their own login state. No cookie export or import is
implemented. A local loopback CDP browser can be used instead on a computer at
the user's home. The owner signs in from the app (Settings → Search → Connect
LinkedIn); the worker opens that session as a ``linkedin_signin`` task. This
command creates the browser profile that holds the sign-in, and can check the
connection a session would get.

Every hosted session, the sign-in included, goes out through a home-type
(residential) connection in one configured country. There is no fall-back to
the provider's data-centre connection: without the country setting, or when the
provider reports another connection than the one asked for, no LinkedIn page is
opened and the task says why. This keeps the sessions consistent. It does not
hide that the browser is hosted or automated, and LinkedIn can still restrict
the account.
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
import select
import subprocess
import sys
import time
from urllib.error import HTTPError
from urllib.parse import urlparse
from urllib.request import Request, build_opener

from .client import _NoRedirectHandler

DEFAULT_API = "https://api.browser-use.com/api/v4"
# Backward-compatible injection point for local lifecycle tests and embedders.
API = DEFAULT_API
SAFE_USAGE = ("id", "status", "startedAt", "finishedAt", "timeoutAt", "browserCost", "proxyCost", "proxyUsedMb")
BLOCKING_FAILURE_CATEGORIES = {"cdp_error", "timeout", "connection_closed", "transport_error"}
BLOCKING_METHODS = {"Fetch.failRequest", "Fetch.continueRequest"}
BROWSER_METHODS = {"Target.getTargets", "Target.createTarget", "Target.attachToTarget",
                   "Target.closeTarget", "Page.enable", "Page.navigate", "Network.enable",
                   "Network.getCookies", "Network.setExtraHTTPHeaders", "Emulation.setLocaleOverride", "Fetch.enable",
                   "Fetch.failRequest", "Fetch.continueRequest", "Runtime.evaluate",
                   "Emulation.setDeviceMetricsOverride", "Emulation.clearDeviceMetricsOverride",
                   "Input.dispatchMouseEvent"}
BROWSER_FAILURE_CATEGORIES = {"timeout", "connection_closed", "command_failed"}
COUNTRY_SETTING = "COMPASS_LINKEDIN_PROXY_COUNTRY"
LOCAL_CONNECTION_SETTING = "COMPASS_LINKEDIN_LOCAL_CONNECTION"
# One reader command may include the time a person spends on a page.
COMMAND_SECONDS = 215
# The driver is told to end this much before the worker stops waiting for it, so
# its own answer ("out of time") normally arrives first.
DRIVER_HEADROOM_SECONDS = 1.5
# A command is not sent with less time than this left.
MIN_COMMAND_SECONDS = 3.0
WAIT_GROUP_COUNT = 7


class BrowserError(RuntimeError):
    pass


class BrowserDeadline(BrowserError):
    """The reading's time ran out before or while a command ran. Nothing failed."""

    def __init__(self):
        super().__init__("The LinkedIn reading reached its time limit")


class ConnectionRefused(BrowserError):
    """LinkedIn must not be opened: the required connection is not set or was not given.

    The message is written for the owner or operator and names no address.
    ``setting`` is True when the operator has to change a setting first, and
    False when the provider did not give or confirm the connection this time.
    """

    def __init__(self, message: str, *, setting: bool = False):
        super().__init__(message)
        self.setting = setting


def proxy_country(value) -> str | None:
    """A two-letter country code as the provider takes it, or None when it is not one."""
    if not isinstance(value, str):
        return None
    code = value.strip().lower()
    return code if re.fullmatch(r"[a-z]{2}", code) else None


class CloudLifecycleUncertain(BrowserError):
    """An allocation or stop must be inspected before another paid session."""

    def __init__(self, message: str, browser_id: str | None = None):
        self.browser_id = browser_id if isinstance(browser_id, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", browser_id) else None
        super().__init__(message + (f" Browser ID: {self.browser_id}." if self.browser_id else ""))


class CloudBrowser:
    def __init__(
        self,
        key: str,
        profile_id: str | None,
        *,
        minutes: int = 25,
        country: str | None = None,
        api_url: str | None = None,
        profile_name: str = "Job Seeker LinkedIn",
        profile_user_id: str = "job-seeker",
        allow_resizing: bool = False,
    ):
        if not key or key.startswith("op://"):
            raise BrowserError("Browser Use credential is unavailable; resolve its reference at launch")
        self.key, self.profile_id = key, profile_id
        self.minutes = max(1, min(minutes, 60))
        self.country = country
        resolved_api_url = api_url or API
        parsed_api = urlparse(resolved_api_url)
        api_host = (parsed_api.hostname or "").lower()
        if (
            parsed_api.scheme not in {"http", "https"}
            or not parsed_api.netloc
            or parsed_api.query
            or parsed_api.fragment
            or (parsed_api.scheme != "https" and api_host not in {"localhost", "127.0.0.1", "::1"})
        ):
            raise BrowserError("Browser provider API URL must use HTTPS except on loopback")
        self.api_url = resolved_api_url.rstrip("/")
        self.profile_name = profile_name.strip() or "Job Seeker LinkedIn"
        self.profile_user_id = profile_user_id.strip() or "job-seeker"
        # Only a sign-in session lets the live view fit the browser to a phone.
        # The provider advises against it otherwise because it is less stealthy.
        self.allow_resizing = allow_resizing is True
        # A sign-in browser may only be allocated shortly after its claim, so the
        # app's cleanup deadline (window plus four minutes from claim) holds.
        # Both clocks are checked: the monotonic one ignores clock changes and
        # the wall clock counts time the worker's computer spent asleep.
        self.allocate_by = None
        self.browser_id = None
        self.opener = build_opener(_NoRedirectHandler())
        self.usage = {}
        # What the provider reported for this session's connection. Never the
        # address itself: only a tag that shows whether it changed.
        self.connection = None
        self.start_seconds = None

    def request(self, method: str, path: str, body=None):
        allocating = method == "POST" and path in {"/browsers", "/profiles"}
        request = Request(self.api_url + path, method=method, data=None if body is None else json.dumps(body).encode(),
                          headers={"X-Browser-Use-API-Key": self.key, "Content-Type": "application/json"})
        try:
            with self.opener.open(request, timeout=35) as response:
                raw = response.read(1_000_001)
            if len(raw) > 1_000_000:
                if allocating:
                    raise CloudLifecycleUncertain("Cloud browser allocation response exceeded its size limit; inspect the provider before retrying")
                raise BrowserError("Browser Use response exceeded its size limit")
            # The provider answers a delete with an empty body.
            if method == "DELETE" and not raw.strip():
                return None
            return json.loads(raw)
        except HTTPError as error:
            error.close()
            if allocating and error.code >= 500:
                raise CloudLifecycleUncertain("Cloud browser allocation is uncertain; inspect the provider before retrying") from None
            raise BrowserError(f"Browser Use returned HTTP {error.code}") from None
        except (OSError, ValueError, HTTPException):
            if allocating:
                raise CloudLifecycleUncertain("Cloud browser allocation is uncertain; inspect the provider before retrying") from None
            raise BrowserError("Browser Use request failed; an uncertain allocation must be inspected before retry") from None

    def create_profile(self):
        value = self.request(
            "POST",
            "/profiles",
            {"name": self.profile_name, "userId": self.profile_user_id},
        )
        self.profile_id = value["id"]
        return self.profile_id

    def _address_tag(self, address) -> str | None:
        if not isinstance(address, str) or not address or len(address) > 64:
            return None
        # Keyed with the provider credential, so the tag cannot be turned back
        # into an address by trying every address.
        return hmac.new(self.key.encode(), address.encode(), hashlib.sha256).hexdigest()[:12]

    def read_connection(self):
        """What the provider says this browser's connection is, without the address."""
        value = self.request("GET", "/browsers/" + self.browser_id + "/proxy")
        if not isinstance(value, dict):
            raise BrowserError("Browser Use returned an unreadable connection report")
        mode = value.get("mode") if isinstance(value.get("mode"), str) and len(value["mode"]) <= 40 else None
        return {"mode": mode, "country": proxy_country(value.get("country")),
                "addressTag": self._address_tag(value.get("exitIp"))}

    def verify_connection(self):
        """Refuse the session unless it goes out through the home-type connection asked for."""
        try:
            reported = self.read_connection()
        except BrowserError:
            raise ConnectionRefused(
                "The browser provider did not confirm the connection, so LinkedIn was not opened.") from None
        if reported["mode"] != "managed" or reported["country"] != self.country or not reported["addressTag"]:
            raise ConnectionRefused(
                "The browser provider did not give a home-type connection in the configured country, "
                "so LinkedIn was not opened.")
        self.connection = {**reported, "addressStable": None}
        return self.connection

    def recheck_connection(self):
        """Before the browser stops: is it still the same connection it started with?"""
        if not self.browser_id or not self.connection:
            return self.connection
        try:
            reported = self.read_connection()
        except BrowserError:
            return self.connection
        self.connection = {**self.connection, "addressStable": (
            reported["mode"] == self.connection["mode"] and reported["country"] == self.connection["country"]
            and reported["addressTag"] == self.connection["addressTag"])}
        return self.connection

    def require_country(self):
        """Refuse, before anything is asked of the provider, when no country is set."""
        country = proxy_country(self.country)
        if not country:
            raise ConnectionRefused(
                f"LinkedIn is opened only through a home-type connection in the user's own country. "
                f"Set {COUNTRY_SETTING} to that country's two-letter code; LinkedIn was not opened.", setting=True)
        self.country = country
        return country

    def start(self, *, verify=True):
        if not self.profile_id:
            raise BrowserError("COMPASS_LINKEDIN_PROFILE_ID is required; run the interactive login setup first")
        self.require_country()
        requested = time.monotonic()
        value = self.request("POST", "/browsers", {
            "profileId": self.profile_id, "timeout": self.minutes,
            "proxyCountryCode": self.country, "enableRecording": False, "solveCaptchas": False,
            "metadata": {"purpose": "compass-linkedin-signin" if self.allow_resizing else "compass-linkedin",
                         "profile": str(self.profile_id)},
            **({"allowResizing": True} if self.allow_resizing else {}),
        })
        if not isinstance(value, dict) or not isinstance(value.get("id"), str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value["id"]):
            raise CloudLifecycleUncertain("Cloud browser allocation returned no usable ID; inspect the provider before retrying")
        self.browser_id = value["id"]
        self.usage = {key: value.get(key) for key in SAFE_USAGE}
        self.start_seconds = round(time.monotonic() - requested, 2)
        # The caller stops this browser when the check refuses the session.
        if verify:
            self.verify_connection()
        return value

    def allocation_open(self):
        if self.allocate_by is None:
            return True
        monotonic_deadline, wall_deadline = self.allocate_by
        return time.monotonic() <= monotonic_deadline and time.time() <= wall_deadline

    def _active_browser_page_set(self):
        """One full read of the provider's running browsers, or None when it changed while read."""
        found, seen, total_seen, page = [], set(), None, 1
        while page <= 20:
            try:
                value = self.request("GET", f"/browsers?pageSize=100&pageNumber={page}&filterBy=active")
            except BrowserError:
                raise CloudLifecycleUncertain("Could not list the provider's running browsers; inspect it before another sign-in") from None
            items = value.get("items") if isinstance(value, dict) else None
            total = value.get("totalItems") if isinstance(value, dict) else None
            if not isinstance(items, list) or type(total) is not int or total < 0:
                raise CloudLifecycleUncertain("The provider returned an unreadable browser list; inspect it before another sign-in")
            ids = [item.get("id") if isinstance(item, dict) else None for item in items]
            if any(not isinstance(item_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", item_id) for item_id in ids):
                raise CloudLifecycleUncertain("The provider returned a browser without a usable ID; inspect it before another sign-in")
            if ((total_seen is not None and total != total_seen) or len(set(ids)) != len(ids)
                    or any(item_id in seen for item_id in ids)):
                return None
            total_seen = total
            seen.update(ids)
            found.extend(items)
            if len(found) >= total:
                return found
            if not items:
                return None
            page += 1
        return None

    def _active_browsers(self):
        """Every running browser on the account, confirmed by two identical full reads.

        A paged list can shift between pages without changing its total, so
        one read alone could miss an entry. Up to three attempts, else
        CloudLifecycleUncertain.
        """
        previous = None
        for _attempt in range(4):
            current = self._active_browser_page_set()
            if current is None:
                previous = None
                continue
            ids = {item["id"] for item in current}
            if previous is not None and ids == previous[0]:
                return current
            previous = (ids, current)
        raise CloudLifecycleUncertain("The provider's browser list kept changing or was incomplete; inspect it before another sign-in")

    def stop_leftover_signins(self, control=None):
        """Stop, and confirm stopped, any sign-in browser still running on this profile.

        A worker that crashed, or one cancelled before it noticed, can leave one
        behind. Two browsers must never share the profile, so a new sign-in
        starts only after the provider confirms the old ones are gone. A worker
        that has lost its own authority stops nothing: the browser it would
        find may be the owner's newer session.
        """
        def authorized():
            if control is not None and control.cancelled:
                raise BrowserError("Compass lease lost")
            if not self.allocation_open():
                raise BrowserError("The sign-in started too long ago to open a browser")

        authorized()
        for item in self._active_browsers():
            if item.get("status") == "stopped":
                continue
            metadata = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
            if metadata.get("purpose") != "compass-linkedin-signin":
                continue
            # The provider reports profileId; our own browsers also carry the
            # profile in their metadata. A sign-in browser with neither cannot
            # be ruled out, so it is not skipped silently.
            profiles = {value for value in (item.get("profileId"), metadata.get("profile")) if isinstance(value, str) and value}
            if not profiles:
                raise CloudLifecycleUncertain("A sign-in browser on the account names no profile; inspect it before another sign-in", item.get("id"))
            if self.profile_id not in profiles:
                continue
            browser_id = item.get("id")
            try:
                authorized()
            except BrowserError:
                # A live predecessor this worker may no longer stop: the app must
                # keep its deadline, so this is not a confirmed cleanup.
                raise CloudLifecycleUncertain("A previous sign-in browser is still running", browser_id) from None
            try:
                self.request("PATCH", "/browsers/" + browser_id, {"action": "stop"})
                state = self.request("GET", "/browsers/" + browser_id)
            except BrowserError:
                raise CloudLifecycleUncertain("A previous sign-in browser did not confirm it stopped", browser_id) from None
            if not isinstance(state, dict) or state.get("status") != "stopped":
                raise CloudLifecycleUncertain("A previous sign-in browser did not confirm it stopped", browser_id)

    def stop(self):
        if not self.browser_id:
            return self.usage
        try:
            self.request("PATCH", "/browsers/" + self.browser_id, {"action": "stop"})
            value = self.request("GET", "/browsers/" + self.browser_id)
            self.usage = {key: value.get(key) for key in SAFE_USAGE}
            if value.get("status") != "stopped":
                raise BrowserError("Browser stop pending")
        except (BrowserError, AttributeError, TypeError):
            raise CloudLifecycleUncertain("Cloud browser stop was not confirmed; inspect it before another run", self.browser_id) from None
        self.browser_id = None
        return self.usage


class LinkedInBrowser:
    def __init__(
        self,
        *,
        endpoint: str | None = None,
        cloud: CloudBrowser | None = None,
        control=None,
        block_media: bool = False,
    ):
        self.endpoint, self.cloud, self.control = endpoint, cloud, control
        self.block_media = block_media is True
        self.process = None
        self.live_url = None
        self.usage = {}
        self.browser_failure = None
        # Numbers only, added up over the session: how the reader waited and
        # what input it used, and how LinkedIn answered.
        self.pace = {"commands": 0, "waits": {"count": 0, "totalMs": 0, "minMs": None, "maxMs": 0},
                     "waitGroups": [0] * WAIT_GROUP_COUNT, "wheelNotches": 0, "wheelBackNotches": 0,
                     "pointerMoves": 0, "clicks": 0, "scriptClicks": 0, "scriptScrolls": 0,
                     # How often the account menu was opened to read the account name.
                     "accountMenus": 0}
        self.last_response = None
        # Set by a LinkedIn reading: a function that returns how many seconds
        # the reading has left for a command. Every command is told that time
        # and is never waited for longer. None (a sign-in) means no such limit.
        self.time_left = None
        # After a command that was not answered in time, a later answer could
        # be taken for the wrong command, so nothing more is sent.
        self.unanswered = False
        self.connection = None
        self.environment = None
        self.resource_blocking = {
            "enabled": self.block_media,
            "total": 0,
            "byType": {"Image": 0, "Media": 0, "Font": 0},
            "staleRequests": 0,
            "recoveredTimeouts": 0,
        }

    @staticmethod
    def _blocking_failure(value):
        if not isinstance(value, dict) or set(value) != {"category", "cdpCode", "method"}:
            return None
        category, code, method = value["category"], value["cdpCode"], value["method"]
        if not isinstance(category, str) or category not in BLOCKING_FAILURE_CATEGORIES:
            return None
        if code is not None and (type(code) is not int or not -(2 ** 31) <= code < 2 ** 31):
            return None
        if not isinstance(method, str) or method not in BLOCKING_METHODS:
            return None
        if (category == "cdp_error") != (code is not None):
            return None
        return {"category": category, "cdpCode": code, "method": method}

    @staticmethod
    def _browser_failure(value):
        if not isinstance(value, dict) or set(value) != {"method", "category"}:
            return None
        method, category = value["method"], value["category"]
        if not isinstance(method, str) or method not in BROWSER_METHODS:
            return None
        if not isinstance(category, str) or category not in BROWSER_FAILURE_CATEGORIES:
            return None
        return {"method": method, "category": category}

    @staticmethod
    def _count(value, maximum=10_000_000):
        return value if type(value) is int and 0 <= value <= maximum else 0

    def _add_pace(self, value):
        if not isinstance(value, dict):
            return
        self.pace["commands"] += 1
        waits = value.get("waits") if isinstance(value.get("waits"), dict) else {}
        count = self._count(waits.get("count"))
        if count:
            totals = self.pace["waits"]
            totals["count"] += count
            totals["totalMs"] += self._count(waits.get("totalMs"), 10 ** 9)
            low = self._count(waits.get("minMs"), 10 ** 9)
            totals["minMs"] = low if totals["minMs"] is None else min(totals["minMs"], low)
            totals["maxMs"] = max(totals["maxMs"], self._count(waits.get("maxMs"), 10 ** 9))
        groups = value.get("waitGroups")
        if isinstance(groups, list) and len(groups) == WAIT_GROUP_COUNT:
            self.pace["waitGroups"] = [total + self._count(item) for total, item in zip(self.pace["waitGroups"], groups)]
        for name in ("wheelNotches", "wheelBackNotches", "pointerMoves", "clicks", "scriptClicks", "scriptScrolls",
                     "accountMenus"):
            self.pace[name] += self._count(value.get(name))

    def _seconds_left(self):
        """Seconds the reading has left for a command, or None when no reading limits it."""
        if not callable(self.time_left):
            return None
        left = self.time_left()
        return float(left) if isinstance(left, (int, float)) and not isinstance(left, bool) else 0.0

    def _response(self, value):
        if not isinstance(value, dict):
            return None
        status = value.get("status")
        commit = value.get("commitMs")
        return {"status": status if type(status) is int and 100 <= status <= 999 else None,
                "commitMs": commit if type(commit) in (int, float) and 0 <= commit <= 600_000 else None,
                "complete": value.get("complete") if isinstance(value.get("complete"), bool) else None,
                "refused": self._count(value.get("refused")), "serverErrors": self._count(value.get("serverErrors"))}

    def __enter__(self):
        try:
            if self.cloud:
                # A worker paused between claim and allocation must not sweep or
                # start a browser for a session that was cancelled meanwhile.
                if self.control and self.control.cancelled:
                    raise BrowserError("Compass lease lost")
                # Before anything is asked of the provider, the sweep included.
                if hasattr(self.cloud, "require_country"):
                    self.cloud.require_country()
                if getattr(self.cloud, "allow_resizing", False):
                    self.cloud.stop_leftover_signins(self.control)
                if self.control and self.control.cancelled:
                    raise BrowserError("Compass lease lost")
                if hasattr(self.cloud, "allocation_open") and not self.cloud.allocation_open():
                    raise BrowserError("The sign-in started too long ago to open a browser")
                session = self.cloud.start()
                self.connection = getattr(self.cloud, "connection", None)
                self.endpoint = session["cdpUrl"]
                self.live_url = session.get("liveUrl")
            else:
                url = urlparse(self.endpoint or "")
                if url.hostname not in {"127.0.0.1", "localhost", "::1"} or url.scheme not in {"http", "ws"}:
                    raise BrowserError("Local browser endpoint must be loopback HTTP or WebSocket")
                self.connection = {"mode": "local", "country": None, "addressTag": None, "addressStable": None}
            environment = {key: os.environ[key] for key in ("PATH", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR") if key in os.environ}
            self.process = subprocess.Popen([os.environ.get("COMPASS_NODE_BIN", "node"),
                str(Path(__file__).with_name("linkedin_browser.mjs"))], stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1, env=environment)
            self.command(
                "connect",
                endpoint=self.endpoint,
                dedicatedProfile=bool(self.cloud),
                blockMedia=self.block_media,
            )
            self.environment = self._read_environment()
            return self
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def _read_environment(self):
        """The timezone, languages and window the browser itself reports. Nothing is forced."""
        try:
            value = self.command("environment")
        except BrowserError:
            return None
        zone, languages, window = value.get("timeZone"), value.get("languages"), value.get("window")
        return {
            "timeZone": zone if isinstance(zone, str) and re.fullmatch(r"[A-Za-z0-9_+\-/]{1,64}", zone) else None,
            "languages": [item for item in languages if isinstance(item, str) and re.fullmatch(r"[A-Za-z0-9-]{1,20}", item)][:6]
            if isinstance(languages, list) else [],
            "window": {side: window.get(side) for side in ("width", "height") if type(window.get(side)) is int}
            if isinstance(window, dict) else {},
        }

    def command(self, op, **arguments):
        if self.control and self.control.cancelled:
            raise BrowserError("Compass lease lost")
        if not self.process or self.process.poll() is not None or self.unanswered:
            raise BrowserError("LinkedIn browser process is unavailable")
        left = self._seconds_left()
        if left is not None and left < MIN_COMMAND_SECONDS:
            raise BrowserDeadline()
        try:
            request = {"op": op, **arguments}
            if left is not None:
                # The driver ends the command by then and says so; it never
                # acts on the page after it.
                request["budgetMs"] = int((min(left, COMMAND_SECONDS) - DRIVER_HEADROOM_SECONDS) * 1000)
            self.process.stdin.write(json.dumps(request) + "\n")
            self.process.stdin.flush()
            # The Node transport answers within 200 seconds: a command may hold
            # a page on screen for as long as a person would read it. A reading
            # with less time left than that is waited for only that long.
            deadline = time.monotonic() + (COMMAND_SECONDS if left is None else min(COMMAND_SECONDS, left))
            while time.monotonic() < deadline:
                if self.control and self.control.cancelled:
                    raise BrowserError("Compass lease lost")
                if select.select([self.process.stdout], [], [], 0.25)[0]:
                    line = self.process.stdout.readline(500_001)
                    if not line or len(line) > 500_000:
                        raise BrowserError("LinkedIn browser response was missing or too large")
                    value = json.loads(line)
                    if not value.get("ok") and value.get("error") == "time_budget":
                        raise BrowserDeadline()
                    if not value.get("ok"):
                        diagnostic = self._browser_failure(value.get("browserDiagnostic"))
                        if diagnostic:
                            self.browser_failure = diagnostic
                        failure = self._blocking_failure(value.get("diagnostic"))
                        if self.block_media and failure:
                            self.resource_blocking = {**self.resource_blocking, "failure": failure}
                        raise BrowserError("LinkedIn browser: " + value.get("error", "failed"))
                    result = value.get("result", {})
                    if not isinstance(result, dict):
                        raise BrowserError("LinkedIn browser: unreadable reply")
                    self._add_pace(result.pop("_pace", None))
                    self.last_response = self._response(result.pop("_response", None))
                    blocking = result.pop("_resourceBlocking", None)
                    if self.block_media and isinstance(blocking, dict):
                        by_type = blocking.get("byType")
                        counts = (
                            [by_type.get(name) for name in ("Image", "Media", "Font")]
                            if isinstance(by_type, dict)
                            else []
                        )
                        recovered_timeouts = blocking.get("recoveredTimeouts", 0)
                        if (
                            type(blocking.get("total")) is int
                            and type(blocking.get("staleRequests")) is int
                            and blocking["staleRequests"] >= 0
                            and type(recovered_timeouts) is int
                            and recovered_timeouts >= 0
                            and all(type(count) is int and count >= 0 for count in counts)
                            and blocking["total"] == sum(counts)
                        ):
                            self.resource_blocking = {
                                "enabled": True,
                                "total": blocking["total"],
                                "byType": {name: by_type[name] for name in ("Image", "Media", "Font")},
                                "staleRequests": blocking["staleRequests"],
                                "recoveredTimeouts": recovered_timeouts,
                            }
                    return result
            self.unanswered = True
            if left is not None and left < COMMAND_SECONDS:
                raise BrowserDeadline()
            raise BrowserError("LinkedIn browser operation timed out")
        except (OSError, ValueError):
            raise BrowserError("LinkedIn browser transport failed") from None

    def __exit__(self, *_args):
        if self.process:
            try:
                if self.process.poll() is None:
                    self.process.stdin.close()
                    self.process.wait(timeout=4)
            except (OSError, subprocess.TimeoutExpired):
                self.process.kill()
                self.process.wait(timeout=5)
            finally:
                self.process.stdout.close()
                self.process = None
        if self.cloud:
            if hasattr(self.cloud, "recheck_connection"):
                self.connection = self.cloud.recheck_connection() or self.connection
            self.usage = self.cloud.stop()
        if self.block_media:
            self.usage = {**self.usage, "resourceBlocking": self.resource_blocking}
        if self.browser_failure:
            self.usage = {**self.usage, "browserFailure": self.browser_failure}


def configured_browser(control=None, *, minutes=25, block_media=False, allow_resizing=False):
    endpoint = os.environ.get("COMPASS_LINKEDIN_CDP_URL")
    if endpoint:
        # A local browser uses this computer's own connection, which the worker
        # cannot check. It is allowed only where the operator has said that
        # this computer is on the user's home connection, never on a server.
        if os.environ.get(LOCAL_CONNECTION_SETTING, "").strip().lower() != "home":
            raise ConnectionRefused(
                f"A local browser opens LinkedIn from this computer's own connection. Set {LOCAL_CONNECTION_SETTING}=home "
                "only if this computer is on the user's home connection, never on a server; LinkedIn was not opened.",
                setting=True)
        return LinkedInBrowser(endpoint=endpoint, control=control, block_media=block_media)
    # No default and no "direct": a missing or unusable country refuses the
    # session when it starts (CloudBrowser.start), so creating a profile, which
    # opens no browser, still works before the country is set.
    cloud = CloudBrowser(
        os.environ.get("BROWSER_USE_API_KEY", ""),
        os.environ.get("COMPASS_LINKEDIN_PROFILE_ID"),
        minutes=minutes,
        country=proxy_country(os.environ.get(COUNTRY_SETTING)),
        api_url=os.environ.get("COMPASS_BROWSER_USE_API_URL", DEFAULT_API),
        profile_name=os.environ.get("COMPASS_LINKEDIN_PROFILE_NAME", "Job Seeker LinkedIn"),
        profile_user_id=os.environ.get("COMPASS_LINKEDIN_PROFILE_USER_ID", "job-seeker"),
        allow_resizing=allow_resizing,
    )
    return LinkedInBrowser(cloud=cloud, control=control, block_media=block_media)


def linkedin_browser_configured(environment=None):
    """True when this worker can open LinkedIn: a local browser, or Browser Use with a profile."""
    env = os.environ if environment is None else environment
    if env.get("COMPASS_LINKEDIN_CDP_URL"):
        return True
    return bool(env.get("BROWSER_USE_API_KEY") and env.get("COMPASS_LINKEDIN_PROFILE_ID"))


def with_linkedin_signin(kinds, environment=None):
    """The task kinds a worker claims, with the owner's LinkedIn sign-ins added where it can open them.

    A worker that runs searches and has a LinkedIn browser also claims
    ``linkedin_signin``: the app hands a sign-in only to a claim that names it.
    Every way of starting a worker uses this one rule (the command line and the
    reference stack's clock), so none of them can leave the sign-in unclaimed.
    """
    kinds = tuple(kinds)
    if "search" not in kinds or "linkedin_signin" in kinds or not linkedin_browser_configured(environment):
        return kinds
    return (*kinds, "linkedin_signin")


def check_connection():
    """Open a hosted browser for a moment, with no page, and report the connection it got.

    Uses a throwaway profile so the LinkedIn profile is never touched. Prints
    whether the provider gave a home-type connection, whether it is in the
    configured country and how long the browser took to start; never the address.
    """
    cloud = configured_browser(minutes=1).cloud
    if not cloud:
        raise BrowserError("The connection check needs the hosted browser, not a local one")
    cloud.require_country()
    cloud.profile_name, cloud.profile_id = "Job Seeker connection check", None
    profile_id = cloud.create_profile()
    report = {"homeConnection": False, "countryMatches": False, "startSeconds": None, "stopConfirmed": True,
              "profileRemoved": True}
    try:
        try:
            cloud.start(verify=False)
            report["startSeconds"] = cloud.start_seconds
            reported = cloud.read_connection()
            report["homeConnection"] = reported["mode"] == "managed" and bool(reported["addressTag"])
            report["countryMatches"] = reported["country"] == cloud.country
        except CloudLifecycleUncertain:
            raise
        except BrowserError:
            report["reason"] = "The browser provider did not confirm the connection."
        finally:
            try:
                cloud.stop()
            except CloudLifecycleUncertain:
                report["stopConfirmed"] = False
    finally:
        # A leftover throwaway profile holds nothing; it must not cost the report.
        try:
            cloud.request("DELETE", "/profiles/" + profile_id)
        except BrowserError:
            report["profileRemoved"] = False
    return report


def main():
    parser = argparse.ArgumentParser(description="Create the Browser Use profile that holds the LinkedIn sign-in")
    parser.add_argument("--create-profile", action="store_true")
    parser.add_argument("--check-connection", action="store_true",
                        help="Start a hosted browser briefly, with no page, and report the connection it got")
    parser.add_argument("--login", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.login:
        raise BrowserError("Sign in from the app: Settings → Search → Connect LinkedIn. The worker opens the hosted sign-in.")
    if args.check_connection:
        print(json.dumps(check_connection()), flush=True)
        return
    if not args.create_profile:
        parser.error("--create-profile or --check-connection is required")
    browser = configured_browser(minutes=1)
    if not browser.cloud or browser.cloud.profile_id:
        raise BrowserError("Create-profile requires cloud mode with no existing profile configured")
    print(json.dumps({"profileId": browser.cloud.create_profile()}), flush=True)


if __name__ == "__main__":
    try:
        main()
    except BrowserError as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
