"""Bounded browser lifecycle for LinkedIn, with optional Browser Use V4 hosting.

Cloud browser profiles hold their own login state. No cookie export or import is
implemented. A local loopback CDP browser can be used instead on the Linux laptop.
The owner signs in from the app (Settings → Search → Connect LinkedIn); the worker
opens that session as a ``linkedin_signin`` task. This command only creates the
browser profile that holds the sign-in.
"""
from __future__ import annotations

import argparse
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
                   "Network.setExtraHTTPHeaders", "Emulation.setLocaleOverride", "Fetch.enable",
                   "Fetch.failRequest", "Fetch.continueRequest", "Runtime.evaluate",
                   "Emulation.setDeviceMetricsOverride", "Emulation.clearDeviceMetricsOverride"}
BROWSER_FAILURE_CATEGORIES = {"timeout", "connection_closed", "command_failed"}


class BrowserError(RuntimeError):
    pass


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

    def start(self):
        if not self.profile_id:
            raise BrowserError("COMPASS_LINKEDIN_PROFILE_ID is required; run the interactive login setup first")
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

    def __enter__(self):
        try:
            if self.cloud:
                # A worker paused between claim and allocation must not sweep or
                # start a browser for a session that was cancelled meanwhile.
                if self.control and self.control.cancelled:
                    raise BrowserError("Compass lease lost")
                if getattr(self.cloud, "allow_resizing", False):
                    self.cloud.stop_leftover_signins(self.control)
                if self.control and self.control.cancelled:
                    raise BrowserError("Compass lease lost")
                if hasattr(self.cloud, "allocation_open") and not self.cloud.allocation_open():
                    raise BrowserError("The sign-in started too long ago to open a browser")
                session = self.cloud.start()
                self.endpoint = session["cdpUrl"]
                self.live_url = session.get("liveUrl")
            else:
                url = urlparse(self.endpoint or "")
                if url.hostname not in {"127.0.0.1", "localhost", "::1"} or url.scheme not in {"http", "ws"}:
                    raise BrowserError("Local browser endpoint must be loopback HTTP or WebSocket")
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
            return self
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def command(self, op, **arguments):
        if self.control and self.control.cancelled:
            raise BrowserError("Compass lease lost")
        if not self.process or self.process.poll() is not None:
            raise BrowserError("LinkedIn browser process is unavailable")
        try:
            self.process.stdin.write(json.dumps({"op": op, **arguments}) + "\n")
            self.process.stdin.flush()
            # The Node transport reserves up to 100 seconds to settle required
            # blocking tasks before it emits either success or failure.
            deadline = time.monotonic() + 105
            while time.monotonic() < deadline:
                if self.control and self.control.cancelled:
                    raise BrowserError("Compass lease lost")
                if select.select([self.process.stdout], [], [], 0.25)[0]:
                    line = self.process.stdout.readline(500_001)
                    if not line or len(line) > 500_000:
                        raise BrowserError("LinkedIn browser response was missing or too large")
                    value = json.loads(line)
                    if not value.get("ok"):
                        diagnostic = self._browser_failure(value.get("browserDiagnostic"))
                        if diagnostic:
                            self.browser_failure = diagnostic
                        failure = self._blocking_failure(value.get("diagnostic"))
                        if self.block_media and failure:
                            self.resource_blocking = {**self.resource_blocking, "failure": failure}
                        raise BrowserError("LinkedIn browser: " + value.get("error", "failed"))
                    result = value.get("result", {})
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
            self.usage = self.cloud.stop()
        if self.block_media:
            self.usage = {**self.usage, "resourceBlocking": self.resource_blocking}
        if self.browser_failure:
            self.usage = {**self.usage, "browserFailure": self.browser_failure}


def configured_browser(control=None, *, minutes=25, block_media=False, allow_resizing=False):
    endpoint = os.environ.get("COMPASS_LINKEDIN_CDP_URL")
    if endpoint:
        return LinkedInBrowser(endpoint=endpoint, control=control, block_media=block_media)
    country = os.environ.get("COMPASS_LINKEDIN_PROXY_COUNTRY", "direct")
    # Browser Use's explicit null selects direct connectivity. Omitting this
    # option would silently select the provider's default residential proxy.
    cloud = CloudBrowser(
        os.environ.get("BROWSER_USE_API_KEY", ""),
        os.environ.get("COMPASS_LINKEDIN_PROFILE_ID"),
        minutes=minutes,
        country=None if country == "direct" else country,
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


def main():
    parser = argparse.ArgumentParser(description="Create the Browser Use profile that holds the LinkedIn sign-in")
    parser.add_argument("--create-profile", action="store_true")
    parser.add_argument("--login", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.login:
        raise BrowserError("Sign in from the app: Settings → Search → Connect LinkedIn. The worker opens the hosted sign-in.")
    if not args.create_profile:
        parser.error("--create-profile is required")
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
