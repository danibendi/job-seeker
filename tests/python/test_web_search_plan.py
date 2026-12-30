"""The worker's side of a web search plan: what it reads from the CLI, reports and stops."""

from __future__ import annotations

import json
import os
import stat
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from scripts.compass_worker import codex
from scripts.compass_worker.client import ApiError, TaskClaim
from scripts.compass_worker.codex import CodexAdapter, _EventLog
from scripts.compass_worker.runner import LeaseKeeper


class _App:
    """The app as the adapter sees it, keeping every report it accepted."""

    cancelled = False
    reason = None

    def __init__(self, start: dict[str, object] | None, lose: int = 0, slow: float = 0) -> None:
        self.reply = start
        self.lose = lose
        self.slow = slow
        self.reports: list[dict[str, object]] = []

    def report_progress(self, **_kwargs: object) -> bool:
        return True

    def web_search(self, update: dict[str, object]) -> dict[str, object] | None:
        if update["event"] == "start":
            self.reports.append(update)
            return self.reply
        time.sleep(self.slow)
        if self.lose:
            self.lose -= 1
            # Lost on the way, or an app that no longer knows the plan: neither took it in.
            return None if self.lose % 2 else {"state": "unsupported"}
        self.reports.append(update)
        return {"state": "planned"}

    def seen(self, field: str) -> list[object]:
        return [item for report in self.reports for item in report.get(field, [])]  # type: ignore[attr-defined]


def _claim(sources: list[str], budgets: dict[str, int] | None = None) -> TaskClaim:
    return TaskClaim(
        task={"id": "task-1", "kind": "search", "executor": "codex", "attemptCount": 1,
              "payload": {"sources": sources, "budgets": budgets or {}}},
        claim_token="task-capability", lease_expires_at=None, heartbeat_interval_seconds=30,
    )


# As `codex exec --json` prints them. 0.171.0 leaves out call_id and gives other ids.
def _search_0_171(queries: list[str]) -> dict[str, object]:
    action = {"type": "search", "query": queries[0], "queries": queries} if len(queries) > 1 else {"type": "search", "query": queries[0]}
    return {"type": "item.completed", "item": {"id": "exec-0a1b", "type": "web_search", "query": queries[0], "action": action, "results": []}}


def _search_0_177(queries: list[str]) -> dict[str, object]:
    return {"type": "item.completed", "item": {"id": "item_3", "call_id": "ws_1", "type": "web_search", "query": queries[0], "action": {"type": "search", "queries": queries}}}


def _action(action: dict[str, object], **item: object) -> dict[str, object]:
    return {"type": "item.completed", "item": {"id": "item_4", "type": "web_search", "query": "", "action": action, **item}}


class WebEventTest(unittest.TestCase):
    def _log(self, *events: dict[str, object]) -> _EventLog:
        log = _EventLog()
        log.feed(b"".join(json.dumps(event).encode() + b"\n" for event in events))
        return log

    def test_every_query_of_a_finished_call_counts_in_both_supported_versions(self) -> None:
        for shape in (_search_0_171, _search_0_177):
            with self.subTest(shape=shape.__name__):
                started = {"type": "item.started", "item": {"id": "x", "type": "web_search", "query": "", "action": {"type": "other"}}}
                log = self._log(started, shape(["one"]), shape(["two", "three"]), _action({"type": "open_page", "url": "https://careers.northstar-loom.example/7"}))
                self.assertEqual(log.searches, [("one", False), ("two", False), ("three", False)])
                self.assertEqual(log.pages, ["https://careers.northstar-loom.example/7"])
                self.assertEqual((log.failed_web_calls, log.web_unreadable), (0, False))
                self.assertEqual(log.tool_calls["web_search"], 3)

    def test_a_failed_call_is_no_search_and_a_find_in_page_is_nothing(self) -> None:
        log = self._log(_action({"type": "other"}), _action({"type": "find_in_page", "url": "https://a.example", "pattern": "x"}))
        self.assertEqual((log.searches, log.pages, log.failed_web_calls, log.web_unreadable), ([], [], 1, False))

    def test_a_call_that_failed_is_a_blocked_search_or_no_page_at_all(self) -> None:
        log = self._log(
            _action({"type": "search", "query": "one"}, status="failed"), _action({"type": "search"}, error="refused"),
            _action({"type": "open_page", "url": "https://a.example/1"}, status="failed", error="timeout", results=[]),
        )
        self.assertEqual((log.searches, log.pages, log.failed_web_calls), ([("one", True)], [], 1))

    def test_pages_opened_before_the_first_search_belong_to_the_watchlist(self) -> None:
        pages = [_action({"type": "open_page", "url": f"https://a.example/{number}"}) for number in range(4)]
        log = self._log(*pages[:3], _search_0_177(["one"]), *pages)
        self.assertEqual((len(log.pages), log.postings), (4, 1))

    def test_pages_are_read_from_the_results_of_a_call(self) -> None:
        def call(action: dict[str, object], *results: tuple[str, str | None]) -> dict[str, object]:
            event = _action(action)
            event["item"]["results"] = [{"type": "text_result", "ref_id": ref, "title": "x", **({"url": url} if url else {})} for ref, url in results]  # type: ignore[index]
            return event

        first, second, third = (f"https://careers.northstar-loom.example/{number}" for number in range(3))
        log = self._log(
            # A search's own results are not pages it opened.
            call({"type": "search", "query": "one"}, ("turn0search0", first), ("turn0search1", second)),
            # One call can open several; one that did not load has no address.
            call({"type": "open_page", "url": first}, ("turn1view0", first), ("turn1view1", second), ("turn1view2", None)),
            # Opened by its place in an earlier result, or looked through again.
            call({"type": "other"}, ("turn2view0", third)),
            call({"type": "find_in_page", "pattern": "Apply"}, ("turn3view0", third)),
            call({"type": "open_page", "url": "https://gone.example/1"}, ("turn4view0", None)),
            call({"type": "other"}, ("turn5view0", None)),
        )
        self.assertEqual(log.searches, [("one", False)])
        self.assertEqual(log.pages, [first, second, third])
        self.assertEqual((log.failed_web_calls, log.web_unreadable), (0, False))

    def test_a_version_that_does_not_say_what_it_searched_for_is_noticed(self) -> None:
        recorded = {"type": "item.completed", "item": {"type": "mcp_tool_call", "server": "compass", "tool": "record_web_search", "status": "completed"}}
        page = _action({"type": "open_page", "url": "https://a.example"})
        self.assertTrue(self._log(_action({"type": "lookup"}), page).web_unreadable)
        self.assertTrue(self._log(recorded).web_unreadable)
        self.assertFalse(self._log(_search_0_177(["one"]), _action({"type": "lookup"}), recorded).web_unreadable)
        self.assertFalse(self._log(page).web_unreadable)


class WebPlanTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        for name in ("_WEB_REPORT_RETRY_SECONDS", "_WEB_REPORT_PAUSE_SECONDS"):
            patch = mock.patch.object(codex, name, 0)
            patch.start()
            self.addCleanup(patch.stop)

    def _adapter(self, *events: dict[str, object], then: str = "", timeout: int = 20, answer: dict[str, object] | None = None) -> CodexAdapter:
        answer = {"status": "succeeded", "summary": "Done", "details": "{}", "artifacts": [], "checkpoint": "null", "retryable": False, **(answer or {})}
        path = self.root / "stand-in-codex"
        path.write_text(
            "#!/usr/bin/env python3\nimport json, sys, time\nsys.stdin.read()\n"
            + "".join(f"print({json.dumps(json.dumps(event))}, flush=True)\n" for event in events) + then + "\n"
            + "open(sys.argv[sys.argv.index('--output-last-message') + 1], 'w').write(json.dumps(json.loads(" + repr(json.dumps(answer)) + ")))\n",
            encoding="utf-8",
        )
        path.chmod(path.stat().st_mode | stat.S_IXUSR)
        return CodexAdapter("https://jobs.example", codex_bin=str(path), timeout_seconds=timeout, source_env={"PATH": os.environ["PATH"]})

    def test_the_plan_starts_with_this_searchs_limits_and_hears_everything_once(self) -> None:
        app = _App({"state": "planned", "searches": 4, "searches_left": 12}, lose=2)
        adapter = self._adapter(_search_0_177(["one", "two"]), _action({"type": "open_page", "url": "https://a.example/1"}), _action({"type": "other"}), _search_0_171(["three"]))
        result = adapter.run(_claim(["public"], {"maxPages": 20, "maxDetailFetches": 30, "maxDurationSeconds": 15}), app)
        self.assertEqual((result.status, result.summary), ("succeeded", "Done"))
        self.assertEqual(app.reports[0], {"event": "start", "time_limit_seconds": 15, "max_searches": 20, "max_postings": 30})
        self.assertEqual(app.seen("searches"), [{"n": 1, "query": "one"}, {"n": 2, "query": "two"}, {"n": 3, "query": "three"}])
        self.assertEqual(app.seen("pages"), ["https://a.example/1"])
        self.assertEqual({key: app.reports[-1][key] for key in ("total_searches", "opened_postings", "failed_calls")}, {"total_searches": 3, "opened_postings": 1, "failed_calls": 1})

    def test_nothing_the_assistant_adds_to_its_answer_keeps_search_words_or_links(self) -> None:
        words = "Service Designer OR UX Lead hybrid London careers apply"
        for status in ("succeeded", "failed", "waiting_for_user"):
            with self.subTest(status=status):
                answer = {
                    "status": status, "summary": f"Saved one role. I searched “{words.replace(' OR ', '  or ')}” and passed over [this one](https://a.example/2), https://a.example/3.",
                    "details": json.dumps({"queries": [words]}), "checkpoint": json.dumps({"last": words}),
                    "artifacts": [{"kind": "page", "id": None, "url": "https://a.example/2", "label": "Passed over"}],
                }
                result = self._adapter(_search_0_177([words]), answer=answer).run(_claim(["public"]), _App({"state": "planned", "searches": 4, "searches_left": 12}))
                self.assertEqual((result.status, result.summary), (status, "Saved one role. I searched … and passed over this one,"))
                self.assertEqual({*result.result, *(result.checkpoint or {})}, {"worker_run"})
                self.assertNotIn("London", json.dumps([result.result, result.checkpoint]))

    def test_more_searches_than_allowed_end_the_run_without_failing_it(self) -> None:
        app = _App({"state": "planned", "searches": 4, "searches_left": 2})
        result = self._adapter(_search_0_177(["one"]), _search_0_177(["two", "three", "four"]), then="time.sleep(60)").run(_claim(["public"]), app)
        self.assertEqual((result.status, result.result["stopped"]), ("succeeded", "search_limit"))
        self.assertNotIn("status", result.result)
        self.assertEqual(len(app.seen("searches")), 4)
        self.assertEqual(app.reports[-1]["stopped"], "search_limit")

    def test_a_slow_app_does_not_hold_up_a_limit(self) -> None:
        for name, limit, stopped in (("searches", 20, "search_limit"), ("time", 2, "time_limit")):
            with self.subTest(name=name):
                app = _App({"state": "planned", "searches": 4, "searches_left": 1 if name == "searches" else 12}, slow=3)
                late = f"time.sleep({1 if name == 'searches' else 2.5}); print({json.dumps(json.dumps(_search_0_177(['late'])))}, flush=True); time.sleep(60)"
                result = self._adapter(_search_0_177(["one", "two"]), then=late, timeout=limit).run(_claim(["public"]), app)
                self.assertEqual(result.result["stopped"], stopped)
                self.assertEqual([search["query"] for search in app.seen("searches")], ["one", "two"])  # type: ignore[index]

    def test_far_more_postings_than_allowed_end_the_run(self) -> None:
        pages = [_action({"type": "open_page", "url": f"https://a.example/{number}"}) for number in range(14)]
        for left, stopped in ((4, None), (3, "posting_limit")):
            app = _App({"state": "planned", "searches": 4, "searches_left": 4, "postings_left": left})
            result = self._adapter(_search_0_177(["one"]), *pages, then="time.sleep(1)").run(_claim(["public"]), app)
            self.assertEqual((result.status, result.result.get("stopped")), ("succeeded", stopped))

    def test_a_limit_used_up_beforehand_starts_no_assistant_unless_the_watchlist_needs_one(self) -> None:
        for limit in ("time_limit", "search_limit", "posting_limit", "vacancy_limit"):
            used_up = {"state": "planned", "searches": 4, "searches_left": 0, "stop": limit}
            missing = CodexAdapter("https://jobs.example", codex_bin=str(self.root / "absent"), timeout_seconds=5, source_env={"PATH": os.environ["PATH"]})
            result = missing.run(_claim(["public"]), _App(used_up))
            self.assertEqual((result.status, result.result["stopped"]), ("succeeded", limit))
            self.assertEqual(self._adapter().run(_claim(["public", "watchlist"]), _App(used_up)).summary, "Done")

    def test_opening_pages_does_not_use_up_searches(self) -> None:
        app = _App({"state": "planned", "searches": 1, "searches_left": 1})
        pages = [_action({"type": "open_page", "url": f"https://a.example/{number}"}) for number in range(5)]
        result = self._adapter(_search_0_177(["one"]), *pages).run(_claim(["public"]), app)
        self.assertEqual((result.status, result.summary, len(app.seen("pages"))), ("succeeded", "Done", 5))

    def test_the_time_limit_ends_a_planned_search_as_partly_done(self) -> None:
        app = _App({"state": "planned", "searches": 4, "searches_left": 12})
        result = self._adapter(_search_0_177(["one"]), then="time.sleep(60)", timeout=1).run(_claim(["public"]), app)
        self.assertEqual((result.status, result.result["status"], result.result["stopped"]), ("succeeded", "partial", "time_limit"))
        self.assertEqual((len(app.seen("searches")), app.reports[-1]["stopped"]), (1, "time_limit"))
        # Without a plan the time limit fails the attempt, as before.
        before = self._adapter(then="time.sleep(60)", timeout=1).run(_claim(["watchlist"]), _App(None))
        self.assertEqual((before.status, before.retryable), ("failed", True))

    def test_an_unsupported_version_is_reported_and_logged_without_its_searches(self) -> None:
        app = _App({"state": "planned", "searches": 1, "searches_left": 12})
        with self.assertLogs(codex.LOGGER, "WARNING") as logs:
            self._adapter(_action({"type": "lookup", "words": "private words"})).run(_claim(["public"]), app)
        self.assertIs(app.reports[-1]["unreadable"], True)
        self.assertIn("did not report any live web search", logs.output[0])
        self.assertNotIn("private words", "".join(logs.output))

    def test_nothing_to_search_for_starts_no_assistant_unless_the_watchlist_needs_one(self) -> None:
        skipped = {"state": "skipped", "reason": "no_roles", "message": "Web search skipped: no target roles set."}
        missing = CodexAdapter("https://jobs.example", codex_bin=str(self.root / "absent"), timeout_seconds=5, source_env={"PATH": os.environ["PATH"]})
        result = missing.run(_claim(["public"]), _App(skipped))
        self.assertEqual((result.status, result.summary), ("succeeded", skipped["message"]))
        self.assertEqual(self._adapter().run(_claim(["public", "watchlist"]), _App(skipped)).summary, "Done")

    def test_an_app_from_before_plans_is_searched_as_before(self) -> None:
        app = _App({"state": "unsupported"})
        with self.assertLogs(codex.LOGGER, "WARNING"):
            result = self._adapter(_search_0_177(["one"])).run(_claim(["public"]), app)
        self.assertEqual((result.summary, len(app.reports)), ("Done", 1))

    def test_a_plan_that_cannot_be_made_is_retried_later_and_starts_no_assistant(self) -> None:
        result = self._adapter(then="raise SystemExit('must not run')").run(_claim(["public"]), _App(None))
        self.assertEqual((result.status, result.retryable), ("failed", True))


class WebReportLeaseTest(unittest.TestCase):
    def test_only_lost_authority_ends_the_attempt(self) -> None:
        for status, reply, cancelled in ((404, {"state": "unsupported"}, False), (400, None, False), (503, None, False), (403, None, True), (409, None, True)):
            with self.subTest(status=status):
                client = mock.Mock()
                client.web_search.side_effect = ApiError("refused", status=status)
                keeper = LeaseKeeper(client, TaskClaim(task={"id": "task-1"}, claim_token="token", lease_expires_at="2999-01-01T00:00:00+00:00", heartbeat_interval_seconds=30))
                self.assertEqual(keeper.web_use, {})
                self.assertEqual(keeper.web_search({"event": "progress", "searches": [{"n": 1, "query": "private words"}], "total_searches": 14}), reply)
                self.assertIs(keeper.cancelled, cancelled)
                # The terminal write repeats the counts, so none of them depends on this report.
                self.assertEqual(keeper.web_use, {"web_search": {"event": "stop", "total_searches": 14}})


if __name__ == "__main__":
    unittest.main()
