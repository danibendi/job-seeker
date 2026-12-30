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
import signal
import threading
import time
import unittest
from unittest.mock import patch

from scripts.compass_worker import browser as browser_module
from scripts.compass_worker.browser import CloudBrowser, LinkedInBrowser
from scripts.compass_worker.client import CompassClient
from scripts.compass_worker.linkedin import LinkedInCollector, SearchRoutingAdapter
from scripts.compass_worker.linkedin_pace import Pacer
from scripts.compass_worker.linkedin_signin import LinkedInSignin
from scripts.compass_worker.runner import AdapterResult, WorkerRunner
from tests.python.linkedin_reader_stand_in import (
    ACCOUNT, JOB_ID, NEW_SESSION, RESULT_IDS, ScriptedChrome, check_address, no_look_answered, page_becomes, refusal,
    test_reader,
)
from tests.python.test_browser_lifecycle import MANAGED, provider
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

    def hosted_reader(self, kind=LinkedInBrowser, country="zz"):
        """The worker's reader on a hosted browser: the real provider client, against the local provider stand-in."""
        self.readers = []

        def factory(control=None, **options):
            cloud = CloudBrowser("synthetic-key", "profile-123", country=country, minutes=options.get("minutes", 25),
                                 allow_resizing=options.get("allow_resizing", False))
            # Never the real provider.
            self.assertTrue(cloud.api_url.startswith("http://127.0.0.1:"), cloud.api_url)
            reader = kind(cloud=cloud, control=control, block_media=options.get("block_media", False))
            self.readers.append(reader)
            return reader
        return factory

    def work(self, app, browser_factory, *, wall_clock=None, before=None, assistant=None):
        """One run of the worker: it claims the stand-in's task and carries it out. Returns the runner and its exit code."""
        ticker = self.ticker = getattr(self, "ticker", None) or Ticker()
        routing = SearchRoutingAdapter(
            app.url, assistant or NoAssistant(), clock=ticker.clock,
            signin=LinkedInSignin(app.url, browser_factory=browser_factory, clock=ticker.clock, sleep=ticker.sleep,
                                  **({"wall_clock": wall_clock} if wall_clock else {})))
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

    def told(self, app):
        """Every stop the app was told of, in order, as (track, reason, trouble)."""
        return [(stop["arguments"]["track"], stop["arguments"]["reason"], stop["arguments"].get("trouble"))
                for stop in app.stops()]


class ReadingSessionTest(SessionCase):
    """Readings, from the page to the app."""

    def test_a_failed_public_stage_hands_over_the_completed_reading_once(self):
        class PublicStage:
            def run(self, claim, control):
                self.task = claim.task
                return AdapterResult(status="failed", summary="Synthetic public failure", retryable=True)

        public = PublicStage()
        task = reading_task()
        task["payload"]["sources"].append("public")
        with ScriptedChrome() as chrome, test_reader(), AppStandIn(task) as app:
            self.unread_job(app)
            self.work(app, self.local_reader(chrome), assistant=public)
        progress, failure = app.last("progress"), app.last("fail")
        checkpoint = progress["arguments"]["checkpoint"]
        self.assertTrue(checkpoint["linkedin_collection"]["collected"])
        self.assertTrue(failure["arguments"]["retryable"])
        self.assertEqual(public.task["payload"]["sources"], ["public"])
        self.contract("public-stage-failed", [progress, failure])

        # A retried search keeps the public budget and gets no browser.
        retry = reading_task(attempt=2, checkpoint=checkpoint)
        payload = retry["payload"]
        payload.pop("linkedinAccount")
        payload.pop("linkedinPace")
        payload.update(sources=["public"], requestedSources=["linkedin", "public"], linkedinCompletedAttempt=1)
        with AppStandIn(retry) as again:
            self.work(again, lambda **_: self.fail("opened a browser again"), assistant=public)
        self.assertEqual(public.task["payload"]["budgets"], checkpoint["public_search_remaining_budget"]["remaining"])
        self.assertEqual(again.of("get_linkedin_scan_state"), [])
        self.assertEqual(again.of("progress"), [])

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
        self.assertIn({"reason": "cloud_lifecycle_uncertain"},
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
        self.assertEqual((record["stopReason"], record["finalCheck"]), ("finished", "unanswered"))
        self.assertIs(self.readers[0].tab_closed, False)
        self.contract("tab-open", app.last("complete"))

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
        done = app.last("complete")
        record = self.record(done)
        self.assertEqual(record["finalCheck"], "reader_gone")
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, False))
        self.assertEqual((record["resultPages"], record["jobPages"]), (1, 1))
        # Everything else went well: the reading itself reports no trouble.
        self.assertEqual((record["stopReason"], record["trouble"]), ("finished", None))
        self.assertEqual(done["arguments"]["result"]["status"], "succeeded")
        self.assertEqual(app.stops(), [])
        self.contract("reader-gone", [done])

    def test_a_reader_that_died_while_its_tab_closed_is_not_called_clear(self):
        class DiesWhileClosing(LinkedInBrowser):
            def __exit__(self, *arguments):
                # The last question was answered and clear; then the reader is gone.
                self.process.kill()
                self.process.wait(timeout=5)
                return super().__exit__(*arguments)

        with ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task()) as app:
            self.unread_job(app)
            _worker, code = self.work(app, self.local_reader(chrome, DiesWhileClosing))
        self.assertEqual(code, 0)
        record = self.record(app.last("complete"))
        self.assertEqual(record["finalCheck"], "reader_gone")
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, False))

    def test_a_last_connection_report_that_contradicts_the_requirement_is_in_the_record(self):
        other_address = {**MANAGED, "exitIp": "203.0.113.99"}
        reports = {
            # (the provider's report read before the browser stops, held, addressStable)
            "not home-type": ({**MANAGED, "mode": "direct"}, False, False),
            "another country": ({**MANAGED, "country": "yy"}, False, False),
            "another address, same country": (other_address, True, False),
            "a report that could not be read": (503, None, None),
        }
        for name, (last, held, stable) in reports.items():
            with self.subTest(last_report=name):
                self.ticker = Ticker()
                with ScriptedChrome() as chrome, test_reader(), \
                        provider("normal", proxy=[MANAGED, last], session={"cdpUrl": chrome.endpoint},
                                 usage=PROVIDER_USAGE) as events, \
                        AppStandIn(reading_task()) as app:
                    self.unread_job(app)
                    _worker, code = self.work(app, self.hosted_reader())
                self.assertEqual(code, 0)
                self.assertEqual(events, ["allocated", "stop_requested"])
                done = app.last("complete")
                record = self.record(done)
                self.assertIs(record["connection"]["held"], held)
                self.assertIs(record["connection"]["addressStable"], stable)
                # The record keeps the connection the reading was started on, and never an address.
                self.assertEqual((record["connection"]["mode"], record["connection"]["country"]), ("managed", "zz"))
                self.assertNotIn("203.0.113", json.dumps(app.calls))
                # The reading itself went well; what follows from the report is the app's to decide.
                self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                                 ("finished", None, "clear"))
                self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, True))
                if name == "not home-type":
                    self.contract("connection-not-held", [done])


REFUSED_THEN_CHECKED = [("fresh", "source_backoff", "refused"), ("fresh", "authentication_required", "challenge"),
                        ("backfill", "authentication_required", "challenge")]


class WorstTroubleSessionTest(SessionCase):
    """The worst trouble a reading meets decides how it ends, from the page to the app."""

    def check_at_the_last_question(self, chrome, seen):
        class CheckAtTheEnd(LinkedInBrowser):
            def acknowledge(self):
                # After the refusal that ended the reading, the page goes to a check.
                seen["input_before"] = chrome.state()["input"]
                chrome.go_to_check()
                return super().acknowledge()
        return CheckAtTheEnd

    def refused_then_checked(self, *, reachable=True, in_one_answer=False):
        seen = {"told": []}
        with ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task()) as app:
            self.unread_job(app)
            if not reachable:
                app.unreachable.add("record_linkedin_scan_stop")
            # LinkedIn refuses a request of the page while the reader is on
            # it, at the reader's third pointer or wheel event.
            chrome.when("Input.dispatchMouseEvent", refusal(), *([check_address()] if in_one_answer else []), nth=3)

            def told(name, _arguments):
                if name == "record_linkedin_scan_stop":
                    seen["told"].append(chrome.state())
            app.on_call = told
            kind = LinkedInBrowser if in_one_answer else self.check_at_the_last_question(chrome, seen)
            _worker, code = self.work(app, self.local_reader(chrome, kind))
            seen["left"] = chrome.state()
        self.assertEqual(code, 0)
        return app, seen

    def test_a_refusal_and_then_a_check_are_both_told_and_the_check_decides(self):
        app, seen = self.refused_then_checked()
        self.assertEqual(self.told(app), REFUSED_THEN_CHECKED)
        # Each was told at once: the reader's tab was still open, and nothing had been asked to close it.
        self.assertEqual({(state["targets"], state["closes"]) for state in seen["told"]}, {(1, 0)})
        # The owner has to sign in again; the search itself is not held for that.
        self.assertEqual(app.of("fail"), [])
        done = app.last("complete")
        record = self.record(done)
        self.assertEqual((record["stopReason"], record["trouble"], record["earlierTrouble"], record["finalCheck"]),
                         ("authentication_required", "challenge", "refused", "trouble"))
        self.assertEqual(record["responses"]["refused"], 1)
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, True))
        self.assertEqual(done["arguments"]["result"]["block_reason"], "authentication_required")
        self.assertIs(done["arguments"]["result"]["gap_recorded"], True)
        # The event that was on its way when LinkedIn refused, and nothing after it.
        self.assertEqual(seen["left"]["input"], 3)
        self.assertEqual(seen["input_before"], 3)
        self.assertEqual((seen["left"]["loads"], seen["left"]["targets"], seen["left"]["closes"]), (1, 0, 1))
        self.assertNotIn(ACCOUNT, json.dumps(app.calls))
        self.contract("refusal-then-check", [*app.stops(), done])

    def test_a_refusal_and_a_check_in_one_answer_are_both_told(self):
        app, seen = self.refused_then_checked(in_one_answer=True)
        self.assertEqual(self.told(app), REFUSED_THEN_CHECKED)
        self.assertEqual({(state["targets"], state["closes"]) for state in seen["told"]}, {(1, 0)})
        record = self.record(app.last("complete"))
        self.assertEqual((record["stopReason"], record["trouble"], record["earlierTrouble"], record["finalCheck"]),
                         ("authentication_required", "challenge", "refused", "trouble"))
        self.assertEqual(record["responses"]["refused"], 1)
        self.assertEqual(seen["left"]["input"], 3)

    def test_a_session_lost_after_a_refusal_is_told_as_well_and_decides(self):
        # LinkedIn refuses a request while the page is read; the reader does
        # nothing more there. By the worker's last question the browser is no
        # longer in the account's session (its cookie is gone), or only once
        # the question is over, while the tab closes. The owner has to sign
        # in again either way, and the app is told so beside the refusal.
        for moment in ("the last question", "closing"):
            with self.subTest(lost_by=moment):
                seen = {}
                with ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task()) as app:
                    self.unread_job(app)
                    chrome.when("Input.dispatchMouseEvent", refusal(), nth=3)

                    class SignedOutAtTheEnd(LinkedInBrowser):
                        def acknowledge(self):
                            if moment == "the last question":
                                chrome.remove_cookie()
                            answer = super().acknowledge()
                            seen["after_the_question"] = self.final_check
                            if moment == "closing":
                                chrome.remove_cookie()
                            return answer

                    _worker, code = self.work(app, self.local_reader(chrome, SignedOutAtTheEnd))
                    left = chrome.state()
                self.assertEqual(code, 0)
                self.assertEqual(self.told(app), [("fresh", "source_backoff", "refused"),
                                                  ("fresh", "authentication_required", "signed_out"),
                                                  ("backfill", "authentication_required", "signed_out")])
                record = self.record(app.last("complete"))
                self.assertEqual((record["stopReason"], record["trouble"], record["earlierTrouble"], record["finalCheck"]),
                                 ("authentication_required", "signed_out", "refused", "trouble"))
                self.assertEqual(seen["after_the_question"], "trouble")
                self.assertEqual(record["responses"]["refused"], 1)
                # The event that was on its way when LinkedIn refused, and nothing after it.
                self.assertEqual((left["input"], left["loads"], left["targets"], left["closes"]), (3, 1, 0, 1))

    def test_a_refusal_and_then_a_check_the_app_could_not_be_told_about_are_in_the_final_call(self):
        app, _seen = self.refused_then_checked(reachable=False)
        # Tried when each was seen, and once more before the end.
        self.assertEqual(self.told(app)[:3], REFUSED_THEN_CHECKED)
        self.assertEqual(app.of("complete"), [])
        failed = app.last("fail")
        self.assertIs(failed["arguments"]["waiting_for_user"], True)
        self.assertIs(failed["arguments"]["retryable"], False)
        result = failed["arguments"]["checkpoint"]["linkedin_collection_result"]
        self.assertIs(result["gap_recorded"], False)
        self.assertEqual(result["block_reason"], "authentication_required")
        record = self.record(failed)
        self.assertEqual((record["stopReason"], record["trouble"], record["earlierTrouble"], record["finalCheck"]),
                         ("authentication_required", "challenge", "refused", "trouble"))
        self.assertEqual(record["responses"]["refused"], 1)
        self.contract("refusal-then-check-final-only", failed)

    def closing(self, *then):
        """A finished reading during whose closing something happens: when the reader asks the browser to close its tab."""
        seen = {"told": []}
        with ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task()) as app:
            self.unread_job(app)
            chrome.when("Target.closeTarget", *then)

            def told(name, _arguments):
                if name == "record_linkedin_scan_stop":
                    seen["told"].append(chrome.state())
            app.on_call = told
            _worker, code = self.work(app, self.local_reader(chrome))
            seen["left"] = chrome.state()
        self.assertEqual(code, 0)
        seen["reader"] = self.readers[0]
        return app, seen

    def test_a_refusal_first_seen_while_the_tab_closed_reaches_the_app(self):
        app, seen = self.closing(refusal())
        self.assertEqual(self.told(app), [("fresh", "source_backoff", "refused")])
        done = app.last("complete")
        self.assertGreater(app.calls.index(done), app.calls.index(app.stops()[0]))
        record = self.record(done)
        # The last question was answered and showed nothing; the refusal came after it.
        self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                         ("source_backoff", "refused", "trouble"))
        self.assertNotIn("earlierTrouble", record)
        self.assertEqual(record["responses"]["refused"], 1)
        # The page and its job had been read and recorded before it.
        self.assertEqual((record["resultPages"], record["jobPages"]), (1, 1))
        self.assertEqual(len(app.of("record_linkedin_scan_details")), 1)
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, True))
        self.assertEqual(done["arguments"]["result"]["block_reason"], "source_backoff")
        self.assertIs(done["arguments"]["result"]["gap_recorded"], True)
        self.assertEqual((seen["left"]["targets"], seen["left"]["closes"]), (0, 1))
        self.contract("trouble-while-closing", [*app.stops(), done])

    def test_a_check_first_seen_while_the_tab_closed_reaches_the_app(self):
        app, _seen = self.closing(check_address())
        self.assertEqual(self.told(app), [("fresh", "authentication_required", "challenge"),
                                          ("backfill", "authentication_required", "challenge")])
        record = self.record(app.last("complete"))
        self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                         ("authentication_required", "challenge", "trouble"))
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, True))

    def test_a_refusal_and_a_check_while_the_tab_closed_are_both_told(self):
        app, _seen = self.closing(refusal(), check_address())
        self.assertEqual(self.told(app), REFUSED_THEN_CHECKED)
        record = self.record(app.last("complete"))
        self.assertEqual((record["stopReason"], record["trouble"], record["earlierTrouble"], record["finalCheck"]),
                         ("authentication_required", "challenge", "refused", "trouble"))

    def test_server_errors_while_the_tab_closed_are_counted(self):
        # One alone changes nothing, as during the reading; it is counted.
        app, _seen = self.closing(refusal(status=500))
        record = self.record(app.last("complete"))
        self.assertEqual(record["responses"]["errors"], 1)
        self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]), ("finished", None, "clear"))
        self.assertEqual(app.stops(), [])
        # Two end the reading on them, whenever they came: the app is told, and the record says so.
        app, _seen = self.closing(refusal(status=500), refusal(status=503))
        record = self.record(app.last("complete"))
        self.assertEqual(record["responses"]["errors"], 2)
        self.assertEqual(self.told(app), [("fresh", "source_backoff", "errors")])
        self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                         ("source_backoff", "errors", "trouble"))


class ReaderRulesReachTheAppTest(SessionCase):
    """What the reader refuses to do, as the app hears of it."""

    def reading(self, *, site=None, prepare=None, kind=LinkedInBrowser, reader=None):
        with ScriptedChrome(**(site or {})) as chrome, test_reader(**(reader or {})), AppStandIn(reading_task()) as app:
            self.unread_job(app)
            if prepare:
                prepare(chrome)
            _worker, code = self.work(app, self.local_reader(chrome, kind))
            left = chrome.state()
        self.assertEqual(code, 0)
        return app, left

    def test_another_account_is_refused_before_anything_is_read(self):
        app, left = self.reading(site={"account": "Blake Sample"})
        self.assertEqual(self.told(app), [("fresh", "authentication_required", "different_account"),
                                          ("backfill", "authentication_required", "different_account")])
        record = self.record(app.last("complete"))
        self.assertEqual((record["stopReason"], record["trouble"]), ("authentication_required", "different_account"))
        # The reader itself compared the name: no wheel turn and no click on a
        # role went to the other account, and no result page was read.
        self.assertEqual(left["wheel"], 0)
        self.assertEqual(record["onPage"]["clicks"], 0)
        self.assertEqual(app.of("record_linkedin_scan_page"), [])
        self.assertEqual(app.of("ingest_linkedin_batch"), [])
        # The other name reaches nobody.
        self.assertNotIn("Blake Sample", json.dumps(app.calls))

    def test_no_cookie_opens_no_page_even_on_the_first_command(self):
        app, left = self.reading(site={"cookie": None})
        self.assertEqual((left["input"], left["loads"]), (0, 0))
        self.assertEqual(self.record(app.last("complete"))["trouble"], "signed_out")

    def test_a_refused_page_without_navigation_is_not_a_sign_out(self):
        app, left = self.reading(site={"kind": "translated"}, prepare=lambda chrome: chrome.when(
            "Page.navigate", {"do": "refusePage", "status": 429}))
        self.assertEqual(self.told(app), [("fresh", "source_backoff", "refused")])
        record = self.record(app.last("complete"))
        self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                         ("source_backoff", "refused", "trouble"))
        self.assertNotIn("earlierTrouble", record)
        self.assertEqual((left["input"], left["loads"], left["targets"]), (0, 1, 0))

    def test_sign_out_cannot_hide_a_later_check_or_refusal(self):
        for moment in ("last question", "closing", "refusal", "both"):
            with self.subTest(moment=moment), ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task()) as app:
                self.unread_job(app)
                chrome.when("Input.dispatchMouseEvent", page_becomes(cookie=None), nth=3)
                class Reader(LinkedInBrowser):
                    def acknowledge(self):
                        if moment == "last question":
                            chrome.show_check()
                        return super().acknowledge()
                if moment != "last question":
                    chrome.when("Target.closeTarget", *([refusal()] if moment != "closing" else []),
                                *([check_address()] if moment != "refusal" else []))
                self.work(app, self.local_reader(chrome, Reader))
                record = self.record(app.last("complete"))
                self.assertEqual(record["trouble"], "signed_out" if moment == "refusal" else "challenge")
                self.assertEqual(chrome.state()["input"], 3)
                self.assertEqual(record["finalCheck"], "trouble")
                if moment in ("refusal", "both"):
                    self.assertEqual(record["earlierTrouble"], "refused")
                    self.assertEqual(self.told(app).count(("fresh", "source_backoff", "refused")), 1)
                    if moment == "refusal":
                        self.contract("sign-out-then-refusal", [*app.stops(), app.last("complete")])

    def test_losing_the_navigation_as_the_tab_closes_is_a_sign_out(self):
        with ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task()) as app:
            self.unread_job(app)
            class Reader(LinkedInBrowser):
                def acknowledge(self):
                    answer = super().acknowledge()
                    chrome.do("set", values={"shown": "translated"})
                    return answer
            self.work(app, self.local_reader(chrome, Reader))
            record = self.record(app.last("complete"))
            self.assertEqual((record["trouble"], record["finalCheck"]), ("signed_out", "trouble"))

    def test_a_session_cookie_that_goes_mid_read_ends_the_reading_as_a_sign_out(self):
        app, left = self.reading(prepare=lambda chrome: chrome.when(
            "Input.dispatchMouseEvent", page_becomes(cookie=None), nth=3))
        self.assertEqual(self.told(app), [("fresh", "authentication_required", "signed_out"),
                                          ("backfill", "authentication_required", "signed_out")])
        record = self.record(app.last("complete"))
        self.assertEqual((record["stopReason"], record["trouble"]), ("authentication_required", "signed_out"))
        # The event that was on its way, and nothing after it; nothing of that page is kept.
        self.assertEqual(left["input"], 3)
        self.assertEqual(app.of("record_linkedin_scan_page"), [])
        self.assertEqual(app.of("ingest_linkedin_batch"), [])

    def test_a_page_whose_state_cannot_be_established_ends_the_reading_and_says_nobody_answered(self):
        # From the reader's third pointer or wheel event on, the page no longer answers a look at it.
        # (A look is waited for a tenth of a second here, and looked for again a few times.)
        app, left = self.reading(reader={"COMPASS_TEST_CDP_TIMEOUT_MS": "100"}, prepare=lambda chrome: chrome.when(
            "Input.dispatchMouseEvent", no_look_answered(), nth=3))
        self.assertEqual(self.told(app), [("fresh", "source_backoff", "errors")])
        record = self.record(app.last("complete"))
        self.assertEqual((record["stopReason"], record["trouble"]), ("source_backoff", "errors"))
        # The last question could not be answered either: the app ends the day on that.
        self.assertEqual(record["finalCheck"], "unanswered")
        # Nothing was sent to a page nobody could see.
        self.assertEqual(left["input"], 3)
        self.assertEqual(app.of("record_linkedin_scan_page"), [])

    def last_look(self, *, unanswered_from=None, answered_again=False, prepare=None):
        """A reading whose page stops answering looks at the end, or answers them again by then.

        ``unanswered_from`` is "the last question" (the page is silent from
        just before the worker asks it), "the last question only" (and answers
        again once that question is over), or "closing" (from just after its
        answer, before the reader is told to close its tab).
        """
        def kind(chrome):
            class Reader(LinkedInBrowser):
                def acknowledge(self):
                    if unanswered_from in ("the last question", "the last question only"):
                        chrome.looks_answered(False)
                    if answered_again:
                        chrome.looks_answered(True)
                    answer = super().acknowledge()
                    if unanswered_from == "closing":
                        chrome.looks_answered(False)
                    if unanswered_from == "the last question only":
                        chrome.looks_answered(True)
                    return answer
            return Reader

        # A look is waited for a tenth of a second here, and looked for again a few times.
        with ScriptedChrome() as chrome, test_reader(COMPASS_TEST_CDP_TIMEOUT_MS="100"), AppStandIn(reading_task()) as app:
            self.unread_job(app)
            if prepare:
                prepare(chrome)
            _worker, code = self.work(app, self.local_reader(chrome, kind(chrome)))
            left = chrome.state()
        self.assertEqual(code, 0)
        return app, left

    def test_a_last_look_nobody_answered_is_never_called_clear(self):
        # The reading itself went well. Then the page stops answering: at the
        # worker's last question, or only afterwards, for the look the reader
        # takes before it closes its tab. Either way nobody can say nothing
        # was wrong at the end, and the record says so; the app ends the day on it.
        # A page that answers again while the tab closes does not make up for
        # the question nobody answered.
        for moment in ("the last question", "the last question only", "closing"):
            with self.subTest(unanswered_from=moment):
                app, left = self.last_look(unanswered_from=moment)
                record = self.record(app.last("complete"))
                self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                                 ("finished", None, "unanswered"))
                self.assertEqual(app.stops(), [])
                # The page and its job had been read; the tab was still closed, and confirmed.
                self.assertEqual((record["resultPages"], record["jobPages"]), (1, 1))
                self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, True))
                self.assertEqual((left["targets"], left["closes"]), (0, 1))
                reader = self.readers[0]
                self.assertEqual(reader.final_check, "unanswered")

    def test_a_reader_that_does_not_answer_the_last_question_in_time_is_never_called_clear(self):
        # The reader hangs when the worker asks its last question, and goes on
        # again afterwards: it then answers closing its tab, and confirms it.
        # The question nobody answered in time stays unanswered.
        class Hangs(LinkedInBrowser):
            def acknowledge(self):
                os.kill(self.process.pid, signal.SIGSTOP)
                try:
                    # The worker's wait for the answer, shortened for the test.
                    with patch.object(browser_module, "ACKNOWLEDGE_SECONDS", 0.4):
                        return super().acknowledge()
                finally:
                    os.kill(self.process.pid, signal.SIGCONT)

        with ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task()) as app:
            self.unread_job(app)
            _worker, code = self.work(app, self.local_reader(chrome, Hangs))
            left = chrome.state()
        self.assertEqual(code, 0)
        record = self.record(app.last("complete"))
        self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]), ("finished", None, "unanswered"))
        self.assertEqual(app.stops(), [])
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, True))
        self.assertEqual((left["targets"], left["closes"]), (0, 1))

    def test_a_page_nobody_could_make_out_that_answers_again_at_the_end_is_trouble_that_was_seen(self):
        # The page stopped answering looks part-way through (the reading ended
        # on that, with nothing more sent), and answers again by the last
        # question: the look was answered, shows no check, and the trouble is
        # the one already told. That is "trouble", not "nobody answered".
        app, left = self.last_look(answered_again=True, prepare=lambda chrome: chrome.when(
            "Input.dispatchMouseEvent", no_look_answered(), nth=3))
        self.assertEqual(self.told(app), [("fresh", "source_backoff", "errors")])
        record = self.record(app.last("complete"))
        self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                         ("source_backoff", "errors", "trouble"))
        self.assertEqual(left["input"], 3)

    def errors_at(self, *, during=0, between=0, at_the_end=0, while_closing=0):
        def kind(chrome):
            class Errors(LinkedInBrowser):
                def command(self, op, **arguments):
                    if op == "details":
                        # Between two commands: after the result page's answer, before the job is opened.
                        for _ in range(between):
                            chrome.server_error()
                    return super().command(op, **arguments)

                def acknowledge(self):
                    for _ in range(at_the_end):
                        chrome.server_error(status=503)
                    return super().acknowledge()
            return Errors

        with ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task()) as app:
            self.unread_job(app)
            if during:
                chrome.when("Input.dispatchMouseEvent", *[refusal(status=500)] * during, nth=3)
            if while_closing:
                chrome.when("Target.closeTarget", *[refusal(status=502)] * while_closing)
            _worker, code = self.work(app, self.local_reader(chrome, kind(chrome)))
        self.assertEqual(code, 0)
        return app

    def test_every_server_error_is_counted_wherever_it_arrives(self):
        moments = ("during", "between", "at_the_end", "while_closing")
        # One alone changes nothing, and is counted.
        for moment in moments:
            with self.subTest(one_error=moment):
                app = self.errors_at(**{moment: 1})
                record = self.record(app.last("complete"))
                self.assertEqual(record["responses"]["errors"], 1)
                self.assertEqual((record["stopReason"], record["trouble"]), ("finished", None))
                self.assertEqual(app.stops(), [])
        # Two end the reading on them: in one command, between commands, or one at each of two moments.
        pairs = [{moment: 2} for moment in moments] + [
            {first: 1, second: 1} for index, first in enumerate(moments) for second in moments[index + 1:]]
        for pair in pairs:
            with self.subTest(two_errors=pair):
                app = self.errors_at(**pair)
                record = self.record(app.last("complete"))
                self.assertEqual(record["responses"]["errors"], 2)
                self.assertEqual((record["stopReason"], record["trouble"]), ("source_backoff", "errors"))
                self.assertEqual(self.told(app), [("fresh", "source_backoff", "errors")])
                self.assertEqual(record["responses"]["refused"], 0)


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


class StoppedWhileAPageIsOnItsWayTest(StoppedWorkerTest):
    """A worker told to stop while the browser has not answered the reader's request for a page."""

    test_the_reader_stops_where_it_is_answers_the_last_question_and_closes_its_tab = None
    test_trouble_the_reader_saw_meanwhile_still_reaches_the_app = None

    def stop_once_the_page_is_asked_for(self, chrome, seen, *then):
        """Tells the worker to stop (as SIGTERM does) once the reader has asked for its first page."""
        def before(worker):
            def watch():
                for _ in range(600):
                    if chrome.state()["pages"] >= 1:
                        for step in then:
                            step()
                        seen["stopped"] = time.monotonic()
                        worker.request_stop(15)
                        return
                    time.sleep(0.02)
            self.watcher = threading.Thread(target=watch, daemon=True)
            self.watcher.start()
        return before

    def stopped(self, *then, told=None):
        seen = {}
        with ScriptedChrome() as chrome, test_reader(), AppStandIn(reading_task()) as app:
            self.unread_job(app)
            # The browser never answers the request for the result page. Left
            # alone the reader would wait half a minute for it.
            chrome.do("hold", methods=["Page.navigate"])
            if told:
                app.on_call = lambda name, _arguments: told(name, chrome)
            worker, code = self.work(app, self.local_reader(chrome),
                                     before=self.stop_once_the_page_is_asked_for(
                                         chrome, seen, *[lambda step=step: step(chrome) for step in then]))
            seen["ended"] = time.monotonic()
            self.watcher.join(timeout=5)
            seen["left"] = chrome.state()
        self.assertIn("stopped", seen)
        self.assertEqual(code, 0)
        self.assertEqual(worker.shutdown_diagnostics()["outcome"], "interruption_finalized")
        # The reader gave the page up at once: it ended well inside the time
        # the worker allows before it would kill it, and was not killed.
        self.assertLess(seen["ended"] - seen["stopped"], browser_module.ENDING_SECONDS / 2)
        reader = self.readers[0]
        self.assertIs(reader.tab_closed, True)
        self.assertEqual((seen["left"]["targets"], seen["left"]["closes"]), (0, 1))
        # The page was asked for once and nothing was sent to it.
        self.assertEqual((seen["left"]["pages"], seen["left"]["input"]), (1, 0))
        return app, seen, reader

    def test_the_page_is_given_up_at_once_and_the_tab_is_closed_with_confirmation(self):
        app, _seen, reader = self.stopped()
        self.assertEqual(reader.final_check, "clear")
        failed = app.last("fail")
        self.assertIs(failed["arguments"]["retryable"], True)
        self.assertEqual(failed["arguments"]["checkpoint"]["worker_shutdown"],
                         {"signal_number": 15, "cleanup_confirmed": True})
        record = self.record(failed)
        self.assertEqual((record["stopReason"], record["trouble"]), ("cancelled", None))
        self.assertEqual((record["browserOpened"], record["browserClosed"], record["finalCheck"]), (True, True, "clear"))
        self.assertEqual(app.stops(), [])

    def test_a_refusal_and_a_check_that_came_meanwhile_still_reach_the_app(self):
        when_told = []
        app, _seen, reader = self.stopped(
            # While the page is withheld LinkedIn refuses a request, and the tab goes to a check.
            lambda chrome: chrome.refuse(), lambda chrome: chrome.go_to_check(),
            told=lambda name, chrome: when_told.append(chrome.state()) if name == "record_linkedin_scan_stop" else None)
        self.assertEqual(self.told(app), REFUSED_THEN_CHECKED)
        # Told while the tab was still open.
        self.assertEqual({(state["targets"], state["closes"]) for state in when_told}, {(1, 0)})
        self.assertEqual(reader.final_check, "trouble")
        record = self.record(app.calls[-1])
        self.assertEqual((record["stopReason"], record["trouble"], record["earlierTrouble"], record["finalCheck"]),
                         ("authentication_required", "challenge", "refused", "trouble"))
        self.assertEqual(record["responses"]["refused"], 1)
        self.assertEqual((record["browserOpened"], record["browserClosed"]), (True, True))

    def test_a_refusal_alone_that_came_meanwhile_reaches_the_app(self):
        app, _seen, reader = self.stopped(lambda chrome: chrome.refuse())
        self.assertEqual(self.told(app), [("fresh", "source_backoff", "refused")])
        record = self.record(app.calls[-1])
        self.assertEqual((record["stopReason"], record["trouble"], record["finalCheck"]),
                         ("source_backoff", "refused", "trouble"))
        self.assertNotIn("earlierTrouble", record)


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


LIVE_VIEW = "https://live.synthetic.invalid/view?session=fixture"
NOT_FRESH = ("The worker could not confirm that LinkedIn was signed out in its browser before the sign-in, "
             "so nothing was saved. Connect again.")
# LinkedIn showed another page than its sign-in page after the session was removed.
PAGE_NOT_SHOWN = ("LinkedIn did not show its usual sign-in page after the worker removed its session, so nothing "
                  "was saved. Signing in again would most likely meet the same page: reset the browser profile the "
                  "worker uses for LinkedIn first.")


class SigninSessionTest(SessionCase):
    """A sign-in, from the page to the app: what is saved, over which connection, and what is said of the browsers."""

    def signin_task(self, *, mode=None, expires_at=None, window=600):
        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        payload = {"windowSeconds": window, **({"mode": mode} if mode else {}),
                   **({"requestExpiresAt": expires_at} if expires_at else {})}
        return {"id": TASK_ID, "kind": "linkedin_signin", "executor": "hermes", "attemptCount": 1,
                "startedAt": now, "payload": payload, "checkpoint": {}}

    def finished(self, app):
        call = app.last("finish_linkedin_signin")
        self.assertEqual(len(app.of("finish_linkedin_signin")), 1)
        return call

    def own(self, call):
        """What the call says, without the task and attempt every tool call names."""
        self.assertEqual((call["arguments"]["task_id"], call["arguments"]["attempt"]), (TASK_ID, 1))
        return {key: value for key, value in call["arguments"].items() if key not in {"task_id", "attempt"}}

    def hosted(self, chrome, mode="normal", **options):
        return provider(mode, session={"cdpUrl": chrome.endpoint, "liveUrl": LIVE_VIEW}, **options)

    def test_a_sign_in_names_the_connection_it_was_made_over(self):
        with ScriptedChrome() as chrome, test_reader(), self.hosted(chrome) as events, \
                AppStandIn(self.signin_task()) as app:
            _worker, code = self.work(app, self.hosted_reader())
            hosted = self.finished(app)
            opened = app.last("open_linkedin_signin")
        self.assertEqual(code, 0)
        self.assertEqual(events, ["allocated", "stop_requested"])
        # The hosted session swept the profile before it started, and its browser's stop was confirmed.
        self.assertEqual(self.own(hosted), {"outcome": "connected", "account_name": ACCOUNT,
                                               "connection": "zz", "browser_closed": True, "swept": True})
        self.assertNotIn("connection_country", hosted["arguments"])
        # The live view link goes to that one tool and nowhere else.
        self.assertTrue(opened["arguments"]["live_url"].startswith("https://live.synthetic.invalid/"))
        self.assertEqual(json.dumps(app.calls).count("live.synthetic.invalid"), 1)

        with ScriptedChrome() as chrome, test_reader(), AppStandIn(self.signin_task()) as app:
            _worker, code = self.work(app, self.local_reader(chrome))
            local = self.finished(app)
            left = chrome.state()
        self.assertEqual(code, 0)
        # A browser on the worker's own computer has nothing to sweep; its tab was confirmed closed.
        self.assertEqual(self.own(local), {"outcome": "connected", "account_name": ACCOUNT,
                                              "connection": "local", "browser_closed": True, "swept": False})
        self.assertEqual((left["targets"], left["closes"], left["removals"]), (0, 1, 0))
        self.contract("signin-connected", [hosted, local])

    def test_a_sign_in_that_failed_before_its_sweep_says_so(self):
        # No country is set, so nothing is asked of the provider: no sweep and no browser.
        log = []
        with ScriptedChrome() as chrome, test_reader(), self.hosted(chrome, log=log) as events, \
                AppStandIn(self.signin_task()) as app:
            _worker, code = self.work(app, self.hosted_reader(country=None))
            failed = self.finished(app)
        self.assertEqual(code, 0)
        self.assertEqual((events, log), ([], []))
        self.assertEqual(self.own(failed), {"outcome": "failed", "browser_closed": True,
                                               "swept": False})
        self.assertEqual(app.of("open_linkedin_signin"), [])
        self.contract("signin-failed-before-sweep", [failed])

    def test_a_local_sign_in_whose_tab_did_not_close_saves_the_account_and_says_so(self):
        # The browser never answers the request to close the tab.
        with ScriptedChrome() as chrome, test_reader(COMPASS_TEST_CDP_TIMEOUT_MS="400"), \
                AppStandIn(self.signin_task()) as app:
            chrome.do("hold", methods=["Target.closeTarget"])
            _worker, code = self.work(app, self.local_reader(chrome))
            local = self.finished(app)
            left = chrome.state()
        self.assertEqual(code, 0)
        self.assertEqual(left["targets"], 1)
        self.assertEqual(self.own(local), {"outcome": "connected", "account_name": ACCOUNT,
                                              "connection": "local", "browser_closed": False, "swept": False})
        self.assertIs(self.readers[0].tab_closed, False)
        self.contract("signin-local-tab-open", [local])

    def test_a_hosted_sign_in_whose_last_connection_report_contradicts_the_requirement_saves_nothing(self):
        for name, last, saved in (("not home-type", {**MANAGED, "mode": "direct"}, False),
                                  ("another country", {**MANAGED, "country": "yy"}, False),
                                  ("another address, same country", {**MANAGED, "exitIp": "203.0.113.99"}, True)):
            with self.subTest(last_report=name):
                with ScriptedChrome() as chrome, test_reader(), self.hosted(chrome, proxy=[MANAGED, last]) as events, \
                        AppStandIn(self.signin_task()) as app:
                    _worker, code = self.work(app, self.hosted_reader())
                    finished = self.finished(app)
                self.assertEqual(code, 0)
                self.assertEqual(events, ["allocated", "stop_requested"])
                if saved:
                    self.assertEqual(finished["arguments"]["outcome"], "connected")
                    self.assertEqual(finished["arguments"]["connection"], "zz")
                    continue
                # No account and no country are saved; the browser itself is confirmed gone.
                self.assertEqual(self.own(finished), {"outcome": "failed",
                                                         "browser_closed": True, "swept": True})
                # The owner is told which setting to check, and no address.
                final = app.last("fail")
                said = json.dumps(final["arguments"])
                self.assertIn("COMPASS_LINKEDIN_PROXY_COUNTRY", said)
                self.assertNotIn("203.0.113", json.dumps(app.calls))
                self.assertNotIn(ACCOUNT, said)


class FreshSigninSessionTest(SigninSessionTest):
    """A sign-in the app asked to see happen (``mode: fresh``), through the real reader."""

    test_a_sign_in_names_the_connection_it_was_made_over = None
    test_a_sign_in_that_failed_before_its_sweep_says_so = None
    test_a_local_sign_in_whose_tab_did_not_close_saves_the_account_and_says_so = None
    test_a_hosted_sign_in_whose_last_connection_report_contradicts_the_requirement_saves_nothing = None

    def assert_nothing_saved(self, app, *, swept, page=None):
        failed = self.finished(app)
        self.assertEqual(self.own(failed), {"outcome": "failed", "browser_closed": True,
                                               "swept": swept})
        # No link was ever shown, and the owner is told why.
        self.assertEqual(app.of("open_linkedin_signin"), [])
        told = app.last("fail")["arguments"]
        if page is None:
            self.assertIn(NOT_FRESH, json.dumps(told))
            self.assertNotIn("linkedin_signin_page", json.dumps(told))
        else:
            # LinkedIn showed another page: the operator is told, with what the page showed.
            self.assertIn(PAGE_NOT_SHOWN, json.dumps(told))
            self.assertEqual(told["checkpoint"]["linkedin_signin_page"], "sign_in_page_not_shown")
            facts = told["checkpoint"]["linkedin_signin_structure"]
            # The reader saw it while the sign-in page opened, and kept what it showed: nothing more is looked at.
            self.assertIs(facts["atOpening"], True)
            if page == "signed_in":
                self.assertEqual((facts["signedIn"], facts["names"], facts["page"]["kind"], facts["page"]["navigation"]),
                                 (True, 1, "jobs", True))
            else:
                self.assertEqual((facts["signedIn"], facts["page"]["kind"], facts["page"]["passwordField"]),
                                 (False, page, False))
        self.assertNotIn(ACCOUNT, json.dumps(app.calls))

    def test_the_browser_is_signed_out_first_and_the_sign_in_is_seen_to_happen(self):
        seen = {}
        # The profile still holds a session when the sign-in starts. Without it LinkedIn shows its sign-in page.
        with ScriptedChrome(needsCookie=True) as chrome, test_reader(), self.hosted(chrome) as events, \
                AppStandIn(self.signin_task(mode="fresh")) as app:
            def shown(name, _arguments):
                if name == "open_linkedin_signin":
                    seen["when_shown"] = chrome.state()
                    # The owner signs in through the live view.
                    chrome.sign_in()
            app.on_call = shown
            before = chrome.state()
            _worker, code = self.work(app, self.hosted_reader())
            finished = self.finished(app)
            left = chrome.state()
        self.assertEqual(code, 0)
        self.assertEqual(events, ["allocated", "stop_requested"])
        self.assertIs(before["signedIn"], True)
        # When the link was handed over, the browser held no LinkedIn session any more.
        self.assertEqual((seen["when_shown"]["signedIn"], seen["when_shown"]["removals"]), (False, 1))
        self.assertEqual(self.own(finished), {"outcome": "connected", "account_name": ACCOUNT,
                                                 "connection": "zz", "browser_closed": True, "swept": True})
        # Only the one cookie was removed, once; nothing was pressed or typed by the reader.
        self.assertEqual((left["removals"], left["input"]), (1, 0))
        # The cookie's text never leaves the reader.
        self.assertNotIn(NEW_SESSION, json.dumps(app.calls))
        self.contract("signin-fresh-connected", [finished])

    def test_a_profile_that_still_shows_its_account_cannot_connect_by_itself(self):
        # This site shows the account whatever the browser holds: the sign-in page never comes.
        with ScriptedChrome() as chrome, test_reader(), self.hosted(chrome) as events, \
                AppStandIn(self.signin_task(mode="fresh")) as app:
            _worker, code = self.work(app, self.hosted_reader())
            left = chrome.state()
        self.assertEqual(code, 0)
        self.assertEqual(events, ["allocated", "stop_requested"])
        self.assertEqual(left["removals"], 1)
        self.assert_nothing_saved(app, swept=True, page="signed_in")

    def test_a_profile_on_a_check_page_fails(self):
        with ScriptedChrome(kind="check") as chrome, test_reader(), self.hosted(chrome), \
                AppStandIn(self.signin_task(mode="fresh")) as app:
            _worker, code = self.work(app, self.hosted_reader())
            left = chrome.state()
        self.assertEqual(code, 0)
        self.assert_nothing_saved(app, swept=True, page="checkpoint")
        # Nothing on the check page was touched.
        self.assertEqual(left["input"], 0)

    def test_a_sign_in_address_that_first_shows_an_account_navigation_fails(self):
        # LinkedIn's sign-in address first shows a signed-in account's navigation
        # with its account button, and its form a moment later: the reader keeps
        # what it saw first, and nothing is linked or saved (30 December 2026 review).
        with ScriptedChrome(needsCookie=True, navBeforeForm=True) as chrome, test_reader(), self.hosted(chrome), \
                AppStandIn(self.signin_task(mode="fresh")) as app:
            _worker, code = self.work(app, self.hosted_reader())
            left = chrome.state()
        self.assertEqual(code, 0)
        self.assert_nothing_saved(app, swept=True, page="login")
        facts = app.last("fail")["arguments"]["checkpoint"]["linkedin_signin_structure"]
        self.assertEqual((facts["accountNavigation"], facts["page"]["navigation"], facts["page"]["forms"]), (True, True, 0))
        self.assertEqual((left["input"], left["removals"]), (0, 1))

    def test_a_cookie_removal_the_browser_did_not_confirm_fails_before_the_sign_in_page_is_opened(self):
        with ScriptedChrome(needsCookie=True, keepsCookie=True) as chrome, test_reader(), self.hosted(chrome), \
                AppStandIn(self.signin_task(mode="fresh")) as app:
            _worker, code = self.work(app, self.hosted_reader())
            left = chrome.state()
        self.assertEqual(code, 0)
        self.assert_nothing_saved(app, swept=True)
        # The sign-in page was never opened.
        self.assertEqual((left["loads"], left["signedIn"]), (0, True))

    def test_a_sign_in_seen_only_after_the_window_is_not_saved(self):
        ticker = self.ticker = Ticker()

        def slow(chrome):
            class SlowLook(LinkedInBrowser):
                def command(self, op, **arguments):
                    if op == "probe" and ticker.now >= 590:
                        # The owner signs in while this look at the page is under way, and the look takes long.
                        chrome.sign_in()
                        ticker.now += 30
                    return super().command(op, **arguments)
            return SlowLook

        with ScriptedChrome(needsCookie=True) as chrome, test_reader(), self.hosted(chrome), \
                AppStandIn(self.signin_task(mode="fresh")) as app:
            _worker, code = self.work(app, self.hosted_reader(slow(chrome)))
            finished = self.finished(app)
        self.assertEqual(code, 0)
        self.assertEqual(self.own(finished), {"outcome": "expired", "browser_closed": True,
                                                 "swept": True})
        self.assertGreaterEqual(ticker.now, 600)

    # A browser on the worker's own computer.

    def local_fresh(self, chrome, *, expires_in, signs_in_at_look=None):
        ticker = self.ticker = Ticker()
        looks = {"count": 0}

        class Watched(LinkedInBrowser):
            def command(self, op, **arguments):
                if op == "probe":
                    looks["count"] += 1
                    if looks["count"] == signs_in_at_look:
                        # The operator signs in at that computer.
                        chrome.sign_in()
                return super().command(op, **arguments)

        expires = datetime.fromtimestamp(WALL_START + expires_in, tz=timezone.utc).isoformat().replace("+00:00", "Z")
        app = AppStandIn(self.signin_task(mode="fresh", expires_at=expires))
        return app, self.local_reader(chrome, Watched), looks, ticker

    def test_a_local_fresh_sign_in_signs_the_browser_out_and_watches_its_own_tab(self):
        with ScriptedChrome(needsCookie=True) as chrome, test_reader():
            app, factory, looks, ticker = self.local_fresh(chrome, expires_in=600, signs_in_at_look=4)
            with app:
                _worker, code = self.work(app, factory, wall_clock=lambda: WALL_START + ticker.now)
                finished = self.finished(app)
                left = chrome.state()
        self.assertEqual(code, 0)
        self.assertEqual(self.own(finished), {"outcome": "connected", "account_name": ACCOUNT,
                                                 "connection": "local", "browser_closed": True, "swept": False})
        # No live view: the app was never handed a link.
        self.assertEqual(app.of("open_linkedin_signin"), [])
        self.assertEqual((left["removals"], left["targets"], left["closes"], left["input"]), (1, 0, 1, 0))

    def test_a_local_fresh_sign_in_nobody_made_expires_before_the_app_stops_waiting(self):
        with ScriptedChrome(needsCookie=True) as chrome, test_reader():
            app, factory, looks, ticker = self.local_fresh(chrome, expires_in=100)
            with app:
                _worker, code = self.work(app, factory, wall_clock=lambda: WALL_START + ticker.now)
                finished = self.finished(app)
                left = chrome.state()
        self.assertEqual(code, 0)
        self.assertEqual(self.own(finished), {"outcome": "expired", "browser_closed": True,
                                                 "swept": False})
        # It stopped watching 45 seconds before the moment the app named, and closed its tab.
        self.assertLessEqual(ticker.now, 100 - 45 + 4)
        self.assertGreaterEqual(ticker.now, 100 - 45 - 4)
        self.assertEqual((left["targets"], left["closes"], left["signedIn"]), (0, 1, False))

    def test_a_local_fresh_sign_in_first_seen_after_that_is_not_saved(self):
        with ScriptedChrome(needsCookie=True) as chrome, test_reader():
            # The first look confirms the sign-in page; thirteen more fit into the 55 seconds.
            app, factory, looks, ticker = self.local_fresh(chrome, expires_in=100, signs_in_at_look=15)
            with app:
                _worker, code = self.work(app, factory, wall_clock=lambda: WALL_START + ticker.now)
                finished = self.finished(app)
        self.assertEqual(code, 0)
        self.assertEqual(finished["arguments"]["outcome"], "expired")
        self.assertNotIn("account_name", finished["arguments"])

    def test_a_local_profile_that_still_shows_its_account_or_a_check_saves_nothing(self):
        for name, site, page in (("still signed in", {}, "signed_in"), ("a check page", {"kind": "check"}, "checkpoint"),
                                 ("removal not confirmed", {"needsCookie": True, "keepsCookie": True}, None)):
            with self.subTest(profile=name):
                with ScriptedChrome(**site) as chrome, test_reader():
                    app, factory, looks, ticker = self.local_fresh(chrome, expires_in=600)
                    with app:
                        _worker, code = self.work(app, factory, wall_clock=lambda: WALL_START + ticker.now)
                        self.assert_nothing_saved(app, swept=False, page=page)
                self.assertEqual(code, 0)


if __name__ == "__main__":
    unittest.main()
