"""The worker's real reader, run from Python against a scripted browser.

``tests/fixtures/verify-linkedin-fake-browser.mjs serve`` plays the browser's
side of the debugging protocol: no Chrome, no network, no account. The tests
that use this start the worker's own ``LinkedInBrowser``, which starts the
real Node reader, and point it at that scripted browser. So a test can follow
trouble from the page, through the reader and the worker, to what the app is
sent, with nothing in between replaced.

The scripted browser shows one signed-in result page of 25 made-up roles and
opens one of them from the list. Its account name and job numbers are fixture
text, not anyone's.
"""
from __future__ import annotations

from contextlib import contextmanager
import json
import os
from pathlib import Path
import select
import subprocess
from unittest.mock import patch

from scripts.compass_worker import browser as browser_module

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "tests" / "fixtures" / "verify-linkedin-fake-browser.mjs"
READER = ROOT / "scripts" / "compass_worker" / "linkedin_browser.mjs"
# Whose account the scripted browser is signed in to, the roles its result
# page lists, and the one role a click on that list opens.
ACCOUNT = "Avery Example"
RESULT_IDS = [str(4455000000 + index) for index in range(25)]
JOB_ID = "4455000003"
REFUSED_ADDRESS = "https://www.linkedin.com/voyager/api/fixture"
CHECK_ADDRESS = "https://www.linkedin.com/checkpoint/challenge/fixture"


class ScriptedChrome:
    """The scripted browser, as a separate process the reader connects to."""

    def __init__(self, **site) -> None:
        self.site = site
        self.process = None
        self.endpoint = None

    def __enter__(self):
        self.process = subprocess.Popen(
            [os.environ.get("COMPASS_NODE_BIN", "node"), str(FIXTURE), str(READER), "serve"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=ROOT)
        try:
            self.endpoint = self._answer(30)["endpoint"]
            if self.site:
                self.do("set", values=self.site)
        except BaseException:
            self._end()
            raise
        return self

    def _answer(self, seconds):
        if not select.select([self.process.stdout], [], [], seconds)[0]:
            raise AssertionError("The scripted browser did not answer")
        line = self.process.stdout.readline()
        if not line:
            raise AssertionError("The scripted browser ended: " + self.process.stderr.read()[-400:])
        return json.loads(line)

    def do(self, what, **arguments):
        """One instruction; returns once it has taken effect."""
        self.process.stdin.write(json.dumps({"do": what, **arguments}) + "\n")
        self.process.stdin.flush()
        answer = self._answer(15)
        if "error" in answer:
            raise AssertionError("The scripted browser refused: " + str(answer["error"]))
        return answer.get("state", answer)

    def state(self) -> dict:
        """What the reader has asked of the browser so far, in counts."""
        return self.do("state")

    def refuse(self, status=429, url=REFUSED_ADDRESS) -> None:
        """LinkedIn answers a request of the page with a refusal."""
        self.do("refuse", url=url, status=status)

    def show_check(self) -> None:
        """The page that is open turns into a check, with no new page loaded."""
        self.do("set", values={"shown": "check"})

    def _end(self):
        process, self.process = self.process, None
        if process is None:
            return None, ""
        try:
            process.stdin.close()
            process.wait(timeout=10)
        except (OSError, subprocess.TimeoutExpired):
            process.kill()
            process.wait(timeout=5)
        complaint = process.stderr.read()
        process.stdout.close()
        process.stderr.close()
        return process.returncode, complaint

    def __exit__(self, kind, *_rest):
        code, complaint = self._end()
        # The scripted browser also checks the reader: it fails when the reader
        # asked for something it may not use, or sent the session cookie back.
        if kind is None and code != 0:
            raise AssertionError("The scripted browser failed: " + complaint[-400:])


@contextmanager
def test_reader(**environment):
    """Starts the worker's reader as tests do: every wait is exact and none takes real time.

    Only the reader's own process is given these settings, and only while this
    block runs. Nothing else about how the worker starts it is changed.
    """
    start = subprocess.Popen

    def started(command, *arguments, **options):
        if command and str(command[-1]).endswith("linkedin_browser.mjs"):
            options["env"] = {**(options.get("env") or {}), "NODE_ENV": "test", "COMPASS_TEST_VIRTUAL_CLOCK": "1",
                              "COMPASS_TEST_PACE_SEED": "20260511", **environment}
        return start(command, *arguments, **options)

    with patch.object(browser_module.subprocess, "Popen", new=started):
        yield
