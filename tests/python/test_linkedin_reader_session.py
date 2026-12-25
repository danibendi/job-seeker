"""A LinkedIn reading from the page to the app, with nothing in between replaced.

Each test runs the worker as it runs for real: ``WorkerRunner`` claims a task
with the real ``CompassClient``, the real collector reads through the real
``LinkedInBrowser``, which starts the real Node reader, and the collector
reports through the real ``TaskMcp``. Only the two ends are stand-ins, both
local: a scripted browser in place of Chrome and LinkedIn
(``tests/fixtures/verify-linkedin-fake-browser.mjs serve``), and a small HTTP
server in place of the app, which keeps every request body it is sent. A
hosted browser goes through the real ``CloudBrowser`` against the local
stand-in for the provider. Nothing here reaches LinkedIn or the provider.

What the worker sent in these runs is also kept as the contract files in
``tests/fixtures/linkedin-contract/``. The app's own tests load the same files
and check what the app decides from them, so a change on either side that the
other does not follow fails a test. Regenerate them with
``COMPASS_UPDATE_LINKEDIN_CONTRACT=1``; otherwise each run is compared with
the file. See the README beside them.
"""
from __future__ import annotations

from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import random
import re
import threading
import time
import unittest
from unittest.mock import patch

from scripts.compass_worker.browser import CloudBrowser, LinkedInBrowser
from scripts.compass_worker.client import CompassClient
from scripts.compass_worker.linkedin import LinkedInCollector, SearchRoutingAdapter
from scripts.compass_worker.linkedin_pace import Pacer
from scripts.compass_worker.linkedin_signin import LinkedInSignin
from scripts.compass_worker.runner import WorkerRunner
from tests.python.linkedin_reader_stand_in import ACCOUNT, JOB_ID, RESULT_IDS, ScriptedChrome, test_reader
from tests.python.test_browser_lifecycle import provider
from tests.python.test_linkedin_collector import SyntheticScanBackend, Ticker

ROOT = Path(__file__).resolve().parents[2]
CONTRACT = ROOT / "tests" / "fixtures" / "linkedin-contract"
UPDATE_CONTRACT = os.environ.get("COMPASS_UPDATE_LINKEDIN_CONTRACT") == "1"
WORKER_TOKEN = "synthetic-worker-token"
CLAIM_TOKEN = "synthetic-claim-token"
TASK_ID = "synthetic-linkedin-task"
LEASE = "2099-01-01T00:00:00Z"
PACE_SEED = 20260511
# What the provider stand-in reports a hosted browser used.
PROVIDER_USAGE = {"browserCost": "0.015625", "proxyCost": "0.0078125", "proxyUsedMb": 2.5}
# The time of day the deadline test starts at. Any fixed moment would do.
WALL_START = datetime(2026, 9, 14, 9, 0, tzinfo=timezone.utc).timestamp()


def settled(value):
    """The one value in what the worker sends that differs from run to run, made fixed.

    ``startSeconds`` is how long the provider really took to start the hosted
    browser. Everything else is exact: the reader runs on a test clock with a
    fixed random sequence, and the worker's waits are counted, not waited.
    """
    if isinstance(value, dict):
        return {key: (0.0 if key == "startSeconds" and isinstance(item, (int, float)) and not isinstance(item, bool)
                      else settled(item)) for key, item in value.items()}
    if isinstance(value, list):
        return [settled(item) for item in value]
    return value


class AppStandIn:
    """A local HTTP server in place of the app. It keeps every call it is sent, in order.

    A task call is kept as ``{"call": "progress" | "complete" | "fail" | ...,
    "arguments": <the request body without the claim token>}`` and a tool call
    as ``{"call": <tool name>, "arguments": <the tool's arguments>}``: what the
    real app would have received. Renewals are answered and not kept.
    """

    def __init__(self, task, backend=None):
        self.task = task
        self.backend = backend or SyntheticScanBackend()
        self.calls: list[dict] = []
        # Tool names and task calls the app cannot take just now: answered with 503.
        self.unreachable: set[str] = set()
        # Called with (name, arguments) when a call arrives, before it is answered.
        self.on_call = None
        self.on_claim = None
        self.problems: list[str] = []
        self.claimed = False
        self.url = None

    def of(self, name):
        return [call for call in self.calls if call["call"] == name]

    def last(self, name):
        found = self.of(name)
        if not found:
            raise AssertionError(f"The worker never sent {name}: " + ", ".join(call["call"] for call in self.calls))
        return found[-1]

    def stops(self, reason=None):
        return [call for call in self.of("record_linkedin_scan_stop")
                if reason is None or call["arguments"].get("reason") == reason]

    def _keep(self, name, arguments):
        self.calls.append({"call": name, "arguments": arguments})
        if self.on_call:
            self.on_call(name, arguments)

    def answer(self, path, body, bearer):
        if path == "/api/worker/tasks/claim":
            if bearer != WORKER_TOKEN:
                self.problems.append("claim without the worker's token")
            if self.claimed:
                return {"task": None}, 200
            self.claimed = True
            if self.on_claim:
                self.on_claim()
            return {"task": self.task, "claim_token": CLAIM_TOKEN, "lease_expires_at": LEASE,
                    "heartbeat_interval_seconds": 30}, 200
        if path == "/api/worker/mcp":
            # The task's own token, never the worker's long-lived one.
            if bearer != CLAIM_TOKEN:
                self.problems.append("tool call without the task's token")
            name, arguments = body["params"]["name"], body["params"]["arguments"]
            self._keep(name, arguments)
            if name in self.unreachable:
                return {"error": "unavailable"}, 503
            own = {key: value for key, value in arguments.items() if key not in {"task_id", "attempt"}}
            if name == "open_linkedin_signin":
                value = {"window_seconds": 600}
            elif name == "finish_linkedin_signin":
                value = {"outcome": own.get("outcome")}
            else:
                value = self.backend.call(name, **own)
            return {"jsonrpc": "2.0", "id": body["id"],
                    "result": {"content": [{"type": "text", "text": json.dumps(value)}]}}, 200
        found = re.fullmatch(r"/api/worker/tasks/([^/]+)/(renew|progress|complete|fail|watchlist)", path)
        if not found or found.group(1) != self.task["id"] or bearer != WORKER_TOKEN or body.get("claim_token") != CLAIM_TOKEN:
            self.problems.append("unexpected request: " + path)
            return {"error": "unexpected"}, 404
        call = found.group(2)
        if call == "renew":
            return {"status": "running", "lease_expires_at": LEASE}, 200
        self._keep(call, {key: value for key, value in body.items() if key != "claim_token"})
        if call in self.unreachable:
            return {"error": "unavailable"}, 503
        return ({"remaining": 0} if call == "watchlist" else {}), 200

    def __enter__(self):
        app = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                try:
                    body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
                    bearer = (self.headers.get("Authorization") or "").removeprefix("Bearer ")
                    value, status = app.answer(self.path.split("?")[0], body, bearer)
                except Exception as error:  # A stand-in that broke must fail the test, not hang it.
                    app.problems.append(f"{type(error).__name__}: {error}")
                    value, status = {"error": "stand-in failed"}, 500
                payload = json.dumps(value).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        return self

    def __exit__(self, kind, *_rest):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        if kind is None and self.problems:
            raise AssertionError("The app stand-in: " + "; ".join(self.problems))


def reading_task(*, attempt=1, pace=None, checkpoint=None):
    """A search that reads LinkedIn only, as the app hands it to a worker."""
    return {"id": TASK_ID, "kind": "search", "executor": "hermes", "attemptCount": attempt,
            "payload": {"candidateId": "candidate-1", "sources": ["linkedin"],
                        "budgets": {"maxPages": 10, "maxDetailFetches": 30, "maxDurationSeconds": 300},
                        "linkedinAccount": {"expectedName": ACCOUNT},
                        "linkedinPace": {"maxResultPages": 10, "maxJobPages": 20, "maxSeconds": 300, **(pace or {})}},
            "checkpoint": checkpoint or {}}


class NoAssistant:
    def run(self, *_args):
        raise AssertionError("A search that reads LinkedIn only starts no assistant")


class SessionCase(unittest.TestCase):
    maxDiff = None

    def contract(self, name, calls):
        """Compares what the worker sent with the contract file, or writes the file when asked to."""
        value = settled(json.loads(json.dumps(calls)))
        path = CONTRACT / f"{name}.json"
        if UPDATE_CONTRACT:
            CONTRACT.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")
            return
        self.assertTrue(path.exists(), f"{path.name} is missing: regenerate with COMPASS_UPDATE_LINKEDIN_CONTRACT=1")
        self.assertEqual(value, json.loads(path.read_text(encoding="utf-8")),
                         f"What the worker sends no longer matches {path.name}. If the change is meant, regenerate "
                         "the file with COMPASS_UPDATE_LINKEDIN_CONTRACT=1 and tell the app side.")

    def local_reader(self, chrome, kind=LinkedInBrowser):
        """The worker's reader on a browser of its own computer: here, the scripted one."""
        self.readers = []

        def factory(control=None, **options):
            reader = kind(endpoint=chrome.endpoint, control=control, block_media=options.get("block_media", False))
            self.readers.append(reader)
            return reader
        return factory

    def hosted_reader(self, kind=LinkedInBrowser):
        """The worker's reader on a hosted browser: the real provider client, against the local provider stand-in."""
        self.readers = []

        def factory(control=None, **options):
            cloud = CloudBrowser("synthetic-key", "profile-123", country="zz", minutes=options.get("minutes", 25),
                                 allow_resizing=options.get("allow_resizing", False))
            # Never the real provider.
            self.assertTrue(cloud.api_url.startswith("http://127.0.0.1:"), cloud.api_url)
            reader = kind(cloud=cloud, control=control, block_media=options.get("block_media", False))
            self.readers.append(reader)
            return reader
        return factory

    def work(self, app, browser_factory, *, wall_clock=None, before=None):
        """One run of the worker: it claims the stand-in's task and carries it out. Returns the runner and its exit code."""
        ticker = self.ticker = getattr(self, "ticker", None) or Ticker()
        routing = SearchRoutingAdapter(
            app.url, NoAssistant(),
            signin=LinkedInSignin(app.url, browser_factory=browser_factory, clock=ticker.clock, sleep=ticker.sleep))
        routing.collector = LinkedInCollector(
            app.url, browser_factory=browser_factory, clock=ticker.clock,
            pacer_factory=lambda allowance: Pacer(allowance, rng=random.Random(PACE_SEED), sleep=ticker.sleep,
                                                  clock=ticker.clock),
            **({"wall_clock": wall_clock} if wall_clock else {}))
        worker = WorkerRunner(CompassClient(app.url, WORKER_TOKEN), {"hermes": routing})
        if before:
            before(worker)
        environment = {key: value for key, value in os.environ.items() if not key.startswith("COMPASS_LINKEDIN_")}
        with patch.dict(os.environ, environment, clear=True):
            code = worker.run(once=True)
        return worker, code

    def unread_job(self, app):
        """Every role on the result page is known to the app but one, whose description is still to read."""
        app.backend.full_snapshots.update(job_id for job_id in RESULT_IDS if job_id != JOB_ID)

    def record(self, call):
        """The reading's record in a final call: in the result of ``complete``, in the checkpoint of ``fail``."""
        arguments = call["arguments"]
        if call["call"] == "complete":
            return arguments["result"]["pace"]
        return arguments["checkpoint"]["linkedin_collection_result"]["pace"]


class ReadingSessionTest(SessionCase):
    """Readings, from the page to the app."""

    def test_a_finished_reading_says_what_it_read_and_that_its_browser_stopped(self):
        with ScriptedChrome() as chrome, test_reader(), \
                provider("normal", session={"cdpUrl": chrome.endpoint}, usage=PROVIDER_USAGE) as events, \
                AppStandIn(reading_task()) as app:
            self.unread_job(app)
            _worker, code = self.work(app, self.hosted_reader())
            left = chrome.state()
        self.assertEqual(code, 0)
        self.assertEqual(events, ["allocated", "stop_requested"])
        self.assertEqual(app.of("fail"), [])
        done, progress = app.last("complete"), app.last("progress")
        record = self.record(done)
        # What the provider said the browser used, once it had confirmed the stop.
        usage = done["arguments"]["result"]["browser_usage"]
        self.assertEqual({key: usage[key] for key in ("id", "status", *PROVIDER_USAGE)},
                         {"id": "session-123", "status": "stopped", **PROVIDER_USAGE})
        self.assertEqual(done["arguments"]["result"]["browser_cost"]["measured_total_usd"], 0.0234375)
        self.assertEqual((record["stopReason"], record["trouble"]), ("finished", None))
        self.assertEqual((record["resultPages"], record["jobPages"], record["jobsFromList"]), (1, 1, 1))
        self.assertEqual((record["browserOpened"], record["browserClosed"], record["finalCheck"]), (True, True, "clear"))
        self.assertEqual(record["connection"]["mode"], "managed")
        self.assertEqual(record["connection"]["country"], "zz")
        self.assertIs(record["connection"]["addressStable"], True)
        self.assertEqual(record["left"], {"jobPages": 0, "searches": 0})
        self.assertEqual(done["arguments"]["result"]["status"], "succeeded")
        self.assertIs(progress["arguments"]["checkpoint"]["linkedin_collection"]["collected"], True)
        self.assertNotIn("pace", json.dumps(progress["arguments"]))
        # The one role was read where a person reads it: opened from the list, with one click.
        self.assertEqual(record["onPage"]["clicks"], 1)
        self.assertEqual((left["loads"], left["targets"], left["closes"]), (1, 0, 1))
        self.assertEqual(app.stops(), [])
        self.contract("finished-reading", [progress, done])

    def test_a_reading_ends_at_the_moment_the_app_said_it_must(self):
        # The app allowed 300 seconds but said the reading must be over 110
        # seconds after it was handed out. Each page takes a minute here.
        ticker = self.ticker = Ticker()

        class MinutePerPage(LinkedInBrowser):
            def command(self, op, **arguments):
                answer = super().command(op, **arguments)
                if op in {"search", "details"}:
                    ticker.now += 60
                return answer

        deadline = datetime.fromtimestamp(WALL_START + 110, tz=timezone.utc).isoformat().replace("+00:00", "Z")
        with ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task(pace={"deadlineAt": deadline})) as app:
            self.unread_job(app)
            _worker, code = self.work(app, self.local_reader(chrome, MinutePerPage),
                                      wall_clock=lambda: WALL_START + ticker.now)
            left = chrome.state()
        self.assertEqual(code, 0)
        done, progress = app.last("complete"), app.last("progress")
        record = self.record(done)
        # One result page fitted before the moment named; the job page did not, and was not opened.
        self.assertEqual((record["stopReason"], record["trouble"]), ("time_allowance", None))
        self.assertEqual((record["resultPages"], record["jobPages"]), (1, 0))
        self.assertEqual(record["left"], {"jobPages": 1, "searches": 0})
        self.assertLessEqual(record["seconds"], 110)
        self.assertEqual(record["allowance"]["seconds"], 300)
        self.assertEqual((record["browserOpened"], record["browserClosed"], record["finalCheck"]), (True, True, "clear"))
        self.assertEqual(record["connection"]["mode"], "local")
        self.assertEqual(done["arguments"]["result"]["status"], "partial")
        self.assertIs(done["arguments"]["result"]["resume_required"], True)
        stops = app.stops("time_budget")
        self.assertEqual(len(stops), 1)
        self.assertNotIn("trouble", stops[0]["arguments"])
        self.assertEqual((left["loads"], left["targets"], left["closes"]), (1, 0, 1))
        self.contract("deadline-reading", [stops[0], progress, done])

    def test_a_refusal_after_the_last_page_is_told_while_the_tab_is_still_open(self):
        seen = {}

        def refusing(chrome):
            class RefusedAtTheEnd(LinkedInBrowser):
                def acknowledge(self):
                    # LinkedIn refuses a request of the page after the reader's last answer.
                    seen["input_before"] = chrome.state()["input"]
                    chrome.refuse()
                    return super().acknowledge()
            return RefusedAtTheEnd

        with ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task()) as app:
            self.unread_job(app)

            def told(name, arguments):
                if name == "record_linkedin_scan_stop" and arguments.get("reason") == "source_backoff":
                    seen["when_told"] = chrome.state()
            app.on_call = told
            _worker, code = self.work(app, self.local_reader(chrome, refusing(chrome)))
            left = chrome.state()
        self.assertEqual(code, 0)
        stops = app.stops("source_backoff")
        self.assertEqual(len(stops), 1)
        self.assertEqual({key: stops[0]["arguments"][key] for key in ("track", "reason", "trouble")},
                         {"track": "fresh", "reason": "source_backoff", "trouble": "refused"})
        # Told at once: the reader's tab was still open, and nothing had been asked to close it.
        self.assertEqual((seen["when_told"]["targets"], seen["when_told"]["closes"]), (1, 0))
        done = app.last("complete")
        self.assertGreater(app.calls.index(done), app.calls.index(stops[0]))
        record = self.record(done)
        self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                         ("source_backoff", "refused", "trouble"))
        self.assertEqual(record["responses"]["refused"], 1)
        self.assertEqual((record["resultPages"], record["jobPages"]), (1, 1))
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, True))
        self.assertEqual(done["arguments"]["result"]["block_reason"], "source_backoff")
        self.assertIs(done["arguments"]["result"]["gap_recorded"], True)
        self.assertIs(done["arguments"]["result"]["resume_required"], False)
        # Nothing was pressed, scrolled or opened once LinkedIn had refused.
        self.assertEqual(left["input"], seen["input_before"])
        self.assertEqual((left["loads"], left["targets"], left["closes"]), (1, 0, 1))
        self.contract("refusal-after-last-page", [stops[0], done])

    def test_a_check_after_the_last_page_is_told_while_the_tab_is_still_open(self):
        seen = {}

        def checking(chrome):
            class CheckAtTheEnd(LinkedInBrowser):
                def acknowledge(self):
                    # The page turns into a check after the reader's last answer.
                    seen["input_before"] = chrome.state()["input"]
                    chrome.show_check()
                    return super().acknowledge()
            return CheckAtTheEnd

        with ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task()) as app:
            self.unread_job(app)

            def told(name, arguments):
                if name == "record_linkedin_scan_stop" and "when_told" not in seen:
                    seen["when_told"] = chrome.state()
            app.on_call = told
            _worker, code = self.work(app, self.local_reader(chrome, checking(chrome)))
            left = chrome.state()
        self.assertEqual(code, 0)
        stops = app.stops("authentication_required")
        # Every track this reading had open is told, the one being read first.
        self.assertEqual([stop["arguments"]["track"] for stop in stops], ["fresh", "backfill"])
        self.assertEqual({stop["arguments"]["trouble"] for stop in stops}, {"challenge"})
        self.assertEqual((seen["when_told"]["targets"], seen["when_told"]["closes"]), (1, 0))
        # The owner has to sign in again; the search itself is not held for that.
        self.assertEqual(app.of("fail"), [])
        done = app.last("complete")
        record = self.record(done)
        self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                         ("authentication_required", "challenge", "trouble"))
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, True))
        self.assertEqual(done["arguments"]["result"]["status"], "partial")
        self.assertEqual(left["input"], seen["input_before"])
        self.assertEqual((left["loads"], left["targets"], left["closes"]), (1, 0, 1))
        # Nothing of the account or the page is sent beyond the fixed evidence fields.
        self.assertNotIn(ACCOUNT, json.dumps(app.calls))

    def test_a_check_the_app_could_not_be_told_about_at_once_is_in_the_final_call(self):
        # The first result page is a check, and the app cannot take a stop call just then.
        with ScriptedChrome(kind="check") as chrome, test_reader(), AppStandIn(reading_task()) as app:
            self.unread_job(app)
            app.unreachable.add("record_linkedin_scan_stop")
            _worker, code = self.work(app, self.local_reader(chrome))
            left = chrome.state()
        self.assertEqual(code, 0)
        # Tried for both tracks when the check was seen, and once more for both before the end.
        attempts = app.stops("authentication_required")
        self.assertEqual([stop["arguments"]["track"] for stop in attempts], ["fresh", "backfill", "fresh", "backfill"])
        self.assertEqual({stop["arguments"]["trouble"] for stop in attempts}, {"challenge"})
        self.assertEqual(app.of("complete"), [])
        failed = app.last("fail")
        self.assertIs(failed["arguments"]["waiting_for_user"], True)
        self.assertIs(failed["arguments"]["retryable"], False)
        result = failed["arguments"]["checkpoint"]["linkedin_collection_result"]
        self.assertIs(result["gap_recorded"], False)
        self.assertEqual(result["block_reason"], "authentication_required")
        record = self.record(failed)
        self.assertEqual((record["stopReason"], record["trouble"]), ("authentication_required", "challenge"))
        self.assertEqual((record["resultPages"], record["jobPages"]), (1, 0))
        self.assertEqual((record["browserOpened"], record["browserClosed"], record["finalCheck"]), (True, True, "trouble"))
        # The check page was loaded and nothing on it was touched.
        self.assertEqual((left["loads"], left["input"], left["targets"], left["closes"]), (1, 0, 0, 1))
        self.contract("challenge-final-checkpoint", failed)

    def test_a_hosted_browser_that_did_not_confirm_its_stop_is_said_to_be_open(self):
        with ScriptedChrome() as chrome, test_reader(), \
                provider("stop_pending", session={"cdpUrl": chrome.endpoint}, usage=PROVIDER_USAGE) as events, \
                AppStandIn(reading_task()) as app:
            self.unread_job(app)
            _worker, code = self.work(app, self.hosted_reader())
        self.assertEqual(code, 0)
        self.assertEqual(events, ["allocated", "stop_requested"])
        # The reading itself went well: its page and its job were recorded as read.
        self.assertEqual(len(app.of("record_linkedin_scan_page")), 1)
        self.assertEqual(len(app.of("record_linkedin_scan_details")), 1)
        self.assertEqual(app.of("complete"), [])
        failed = app.last("fail")
        self.assertIs(failed["arguments"]["waiting_for_user"], True)
        self.assertIs(failed["arguments"]["retryable"], False)
        checkpoint = failed["arguments"]["checkpoint"]
        self.assertEqual(checkpoint["linkedin_collection_result"]["browser_id"], "session-123")
        self.assertIn({"reason": "cloud_lifecycle_uncertain", "browserId": "session-123"},
                      checkpoint["linkedin_collection"]["stops"])
        record = self.record(failed)
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, False))
        self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                         ("browser_unavailable", None, "clear"))
        # The provider still called the browser active, so nothing it reported
        # is passed on as what a stopped browser used.
        self.assertNotEqual(checkpoint["linkedin_collection_result"]["browser_usage"].get("status"), "stopped")
        self.assertIsNone(checkpoint["linkedin_collection_result"]["browser_cost"]["measured_total_usd"])
        self.assertEqual((record["resultPages"], record["jobPages"]), (1, 1))
        stops = app.stops("browser_unavailable")
        self.assertEqual(sorted(stop["arguments"]["track"] for stop in stops), ["backfill", "fresh"])
        self.assertTrue(all("trouble" not in stop["arguments"] for stop in stops))
        self.contract("uncertain-shutdown", [*stops, failed])

    def test_a_tab_that_did_not_confirm_it_closed_is_said_to_be_open(self):
        # The browser never answers the request to close the tab.
        with ScriptedChrome() as chrome, test_reader(COMPASS_TEST_CDP_TIMEOUT_MS="400"), \
                AppStandIn(reading_task()) as app:
            self.unread_job(app)
            chrome.do("hold", methods=["Target.closeTarget"])
            _worker, code = self.work(app, self.local_reader(chrome))
            left = chrome.state()
        self.assertEqual(code, 0)
        self.assertEqual(left["targets"], 1)
        record = self.record(app.last("complete"))
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, False))
        self.assertEqual((record["stopReason"], record["finalCheck"]), ("finished", "clear"))
        self.assertIs(self.readers[0].tab_closed, False)

    def test_a_reader_that_died_has_nothing_to_add_and_the_record_says_so(self):
        class DiesBeforeTheEnd(LinkedInBrowser):
            def acknowledge(self):
                self.process.kill()
                self.process.wait(timeout=5)
                return super().acknowledge()

        with ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task()) as app:
            self.unread_job(app)
            _worker, code = self.work(app, self.local_reader(chrome, DiesBeforeTheEnd))
            left = chrome.state()
        self.assertEqual(code, 0)
        # Its tab is still in the browser: nothing closed it.
        self.assertEqual((left["targets"], left["closes"]), (1, 0))
        record = self.record(app.last("complete"))
        self.assertEqual(record["finalCheck"], "reader_gone")
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, False))
        self.assertEqual((record["resultPages"], record["jobPages"]), (1, 1))


class StoppedWorkerTest(SessionCase):
    """A worker told to stop while its reader is in the middle of a page."""

    def stop_at_the_first_input(self, chrome, seen):
        """Tells the worker to stop (as SIGTERM does) once the reader has sent the page its first pointer or wheel event."""
        def before(worker):
            def watch():
                for _ in range(600):
                    if chrome.state()["input"] >= 1:
                        seen["stopped"] = True
                        worker.request_stop(15)
                        return
                    time.sleep(0.02)
            self.watcher = threading.Thread(target=watch, daemon=True)
            self.watcher.start()
        return before

    def test_the_reader_stops_where_it_is_answers_the_last_question_and_closes_its_tab(self):
        seen = {}
        with ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task()) as app:
            self.unread_job(app)
            # The browser never answers the reader's first pointer or wheel
            # event, so the reader is in the middle of the page when the worker is stopped.
            chrome.do("hold", methods=["Input.dispatchMouseEvent"])
            worker, code = self.work(app, self.local_reader(chrome), before=self.stop_at_the_first_input(chrome, seen))
            self.watcher.join(timeout=5)
            left = chrome.state()
        self.assertTrue(seen.get("stopped"))
        self.assertEqual(code, 0)
        self.assertEqual(worker.shutdown_diagnostics()["outcome"], "interruption_finalized")
        # The one event that was on its way, and nothing after the worker was stopped.
        self.assertEqual((left["input"], left["loads"]), (1, 1))
        self.assertEqual((left["targets"], left["closes"]), (0, 1))
        reader = self.readers[0]
        self.assertEqual((reader.final_check, reader.tab_closed), ("clear", True))
        failed = app.last("fail")
        self.assertIs(failed["arguments"]["retryable"], True)
        self.assertEqual(failed["arguments"]["checkpoint"]["worker_shutdown"], {"signal_number": 15, "cleanup_confirmed": True})
        record = self.record(failed)
        self.assertEqual((record["stopReason"], record["trouble"]), ("cancelled", None))
        self.assertEqual((record["browserOpened"], record["browserClosed"], record["finalCheck"]), (True, True, "clear"))
        self.assertEqual((record["resultPages"], record["jobPages"]), (1, 0))
        self.assertEqual(app.stops(), [])

    def test_trouble_the_reader_saw_meanwhile_still_reaches_the_app(self):
        seen = {}

        def refusing(chrome):
            class RefusedAfterTheStop(LinkedInBrowser):
                def acknowledge(self):
                    # LinkedIn refuses a request of the page the reader had been on.
                    chrome.refuse()
                    return super().acknowledge()
            return RefusedAfterTheStop

        with ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task()) as app:
            self.unread_job(app)
            chrome.do("hold", methods=["Input.dispatchMouseEvent"])

            def told(name, arguments):
                if name == "record_linkedin_scan_stop":
                    seen["when_told"] = chrome.state()
            app.on_call = told
            worker, code = self.work(app, self.local_reader(chrome, refusing(chrome)),
                                     before=self.stop_at_the_first_input(chrome, seen))
            self.watcher.join(timeout=5)
            left = chrome.state()
        self.assertEqual(code, 0)
        self.assertEqual(worker.shutdown_diagnostics()["outcome"], "interruption_finalized")
        # A stopped worker still holds its task, and the refusal is its to report: at once, with the tab still open.
        stops = app.stops()
        self.assertEqual([(stop["arguments"]["track"], stop["arguments"]["reason"], stop["arguments"]["trouble"])
                          for stop in stops], [("fresh", "source_backoff", "refused")])
        self.assertEqual((seen["when_told"]["targets"], seen["when_told"]["closes"]), (1, 0))
        record = self.record(app.last("fail"))
        self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                         ("source_backoff", "refused", "trouble"))
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, True))
        self.assertEqual((left["input"], left["loads"], left["targets"], left["closes"]), (1, 1, 0, 1))


# What the app keeps of attempt 1's reading, as it would come back in the
# checkpoint of the task when it is taken up again: the reduced record, marked
# with the attempt it belongs to.
FIRST_ATTEMPT_RECORD = {
    "schemaVersion": 1, "attempt": 1, "resultPages": 2, "jobPages": 3, "seconds": 120,
    "stopReason": "time_allowance", "trouble": None, "browserOpened": True, "browserClosed": True,
    "jobsFromList": 3, "jobsByAddress": 0, "allowance": {"resultPages": 10, "jobPages": 20, "seconds": 300},
    "left": {"jobPages": 4, "searches": 1}, "responses": {"pages": 5, "slow": 0, "refused": 0, "errors": 0},
    "trafficMb": 12.5, "costUsd": 0.05,
}
FIRST_ATTEMPT_CHECKPOINT = {
    "linkedin_collection": {"attempt": 1, "collected": True, "activePhase": "daily_1d",
                            "counters": {"pages": 2, "details": 3}, "pace": FIRST_ATTEMPT_RECORD},
    "linkedin_collection_result": {"status": "partial", "collection": {"pages": 2, "details": 3},
                                   "pace": FIRST_ATTEMPT_RECORD},
    "pace": FIRST_ATTEMPT_RECORD,
}


def reading_records(value):
    """Every reading record anywhere in what was sent."""
    found = []
    if isinstance(value, dict):
        for key, item in value.items():
            if key == "pace" and isinstance(item, dict):
                found.append(item)
            found.extend(reading_records(item))
    elif isinstance(value, list):
        for item in value:
            found.extend(reading_records(item))
    return found


class SecondAttemptTest(SessionCase):
    """A task taken up again never sends the earlier attempt's reading back as its own."""

    def no_browser(self, **_options):
        raise AssertionError("This attempt opens no browser")

    def test_an_attempt_stopped_before_it_began_sends_no_reading_record(self):
        with AppStandIn(reading_task(attempt=2, checkpoint=FIRST_ATTEMPT_CHECKPOINT)) as app:
            # The worker is told to stop just as it receives the task.
            worker, code = self.work(app, self.no_browser, before=lambda worker: setattr(
                app, "on_claim", lambda: worker.request_stop(15)))
        self.assertEqual(code, 0)
        self.assertEqual(worker.shutdown_diagnostics()["outcome"], "interruption_finalized")
        failed = app.last("fail")
        self.assertIs(failed["arguments"]["retryable"], True)
        checkpoint = failed["arguments"]["checkpoint"]
        self.assertEqual(checkpoint["worker_shutdown"], {"signal_number": 15, "cleanup_confirmed": True})
        # What the earlier attempt left is kept, except its reading record, wherever it was.
        self.assertEqual(reading_records(failed), [])
        self.assertEqual(checkpoint["linkedin_collection"]["counters"], {"pages": 2, "details": 3})
        self.assertEqual(checkpoint["linkedin_collection_result"]["collection"], {"pages": 2, "details": 3})
        self.assertEqual([call["call"] for call in app.calls], ["fail"])
        self.contract("shutdown-checkpoint-second-attempt", failed)

    def test_an_attempt_stopped_before_its_first_page_sends_only_its_own_record(self):
        with AppStandIn(reading_task(attempt=2, checkpoint=FIRST_ATTEMPT_CHECKPOINT)) as app:
            holder = {}

            def stop_once_started(name, _arguments):
                # The worker is told to stop while the reading is being prepared.
                if name == "get_task_context":
                    holder["worker"].request_stop(15)
            app.on_call = stop_once_started
            worker, code = self.work(app, self.no_browser, before=lambda worker: holder.update(worker=worker))
        self.assertEqual(code, 0)
        self.assertEqual(worker.shutdown_diagnostics()["outcome"], "interruption_finalized")
        failed = app.last("fail")
        records = reading_records(failed)
        # One record, this attempt's: nothing read, no browser started.
        self.assertEqual(len(records), 1)
        record = self.record(failed)
        self.assertNotIn("attempt", record)
        self.assertEqual((record["resultPages"], record["jobPages"], record["seconds"]), (0, 0, 0))
        self.assertEqual((record["browserOpened"], record["stopReason"], record["trouble"]), (False, "cancelled", None))
        self.assertEqual(record["finalCheck"], "not_needed")
        self.assertEqual(failed["arguments"]["checkpoint"]["linkedin_collection"]["attempt"], 2)
        self.assertNotIn("trafficMb", json.dumps(failed))
        self.contract("shutdown-checkpoint-second-attempt-own-record", failed)


class SigninSessionTest(SessionCase):
    """A sign-in names the connection it was made over, from the session's own record."""

    def signin_task(self):
        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        return {"id": TASK_ID, "kind": "linkedin_signin", "executor": "hermes", "attemptCount": 1,
                "startedAt": now, "payload": {"windowSeconds": 600}, "checkpoint": {}}

    def finished(self, app):
        call = app.last("finish_linkedin_signin")
        self.assertEqual(len(app.of("finish_linkedin_signin")), 1)
        return call

    def test_a_sign_in_names_the_connection_it_was_made_over(self):
        with ScriptedChrome() as chrome, test_reader(), \
                provider("normal", session={"cdpUrl": chrome.endpoint,
                                            "liveUrl": "https://live.synthetic.invalid/view?session=fixture"}) as events, \
                AppStandIn(self.signin_task()) as app:
            _worker, code = self.work(app, self.hosted_reader())
            hosted = self.finished(app)
            opened = app.last("open_linkedin_signin")
        self.assertEqual(code, 0)
        self.assertEqual(events, ["allocated", "stop_requested"])
        self.assertEqual({key: hosted["arguments"][key] for key in ("outcome", "account_name", "connection")},
                         {"outcome": "connected", "account_name": ACCOUNT, "connection": "zz"})
        self.assertNotIn("connection_country", hosted["arguments"])
        # The live view link goes to that one tool and nowhere else.
        self.assertTrue(opened["arguments"]["live_url"].startswith("https://live.synthetic.invalid/"))
        self.assertEqual(json.dumps(app.calls).count("live.synthetic.invalid"), 1)

        with ScriptedChrome() as chrome, test_reader(), AppStandIn(self.signin_task()) as app:
            _worker, code = self.work(app, self.local_reader(chrome))
            local = self.finished(app)
        self.assertEqual(code, 0)
        self.assertEqual({key: local["arguments"][key] for key in ("outcome", "account_name", "connection")},
                         {"outcome": "connected", "account_name": ACCOUNT, "connection": "local"})
        self.contract("signin-connected", [hosted, local])


if __name__ == "__main__":
    unittest.main()
