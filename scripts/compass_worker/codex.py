"""Codex CLI adapter for Compass worker tasks."""

from __future__ import annotations

import json
import logging
import os
import re
import selectors
import signal
import subprocess
import tempfile
import threading
import time
from collections import Counter, deque
from pathlib import Path
from typing import Any, Mapping, NamedTuple
from urllib.parse import urlparse

from .client import TaskClaim, linkedin_stage_finished, encode_json_body, join_app_path, normalize_app_url
from .evaluation import ModelEffortProfile
from .model_view import (
    LINKEDIN_INACTIVE_INSTRUCTION,
    linkedin_active_for_model,
    model_checkpoint,
    model_payload,
)
from .runner import AdapterResult, TaskControl

LOGGER = logging.getLogger("compass_worker")
REPO_ROOT = Path(__file__).resolve().parents[2]
_RESOURCES = Path(__file__).with_name("resources")
DEFAULT_SCHEMA = _RESOURCES / "task-result.schema.json"
DEFAULT_INSTRUCTIONS = _RESOURCES / "worker-instructions.md"
_MAX_EVENT_OUTPUT_BYTES = 10_000_000
_MAX_EVENT_LINE_BYTES = 1_000_000
_MAX_STDERR_TAIL_BYTES = 32_000
_PROCESS_TERMINATE_GRACE_SECONDS = 5.0
_VERSION_PROBE_SECONDS = 10.0
# One report to the app: bounded lists of what the CLI said it searched and opened.
# The app takes texts of 4,000 UTF-16 units, and refuses a whole report for one longer.
_MAX_REPORT_UNITS = 4_000
# The app takes 200,000 bytes in all. Searches and pages each get half of this.
_MAX_REPORT_BYTES = 180_000
_WEB_REPORT_ITEMS = 40
_WEB_REPORT_TRIES = 3
_WEB_REPORT_RETRY_SECONDS = 1.0
_WEB_REPORT_PAUSE_SECONDS = 5.0
_WEB_REPORT_POLL_SECONDS = 0.1
# Pages one role and place may still open once the limit on postings is near:
# five vacancies, each with at most one other address to try.
_LAST_SEARCH_PAGES = 10
_RESULT_KEYS = {"status", "summary", "details", "artifacts", "checkpoint", "retryable"}
_ARTIFACT_KEYS = {"kind", "id", "url", "label"}
TASK_KINDS = ("search", "question", "linkedin_evaluate", "cv_tailor", "search_review")
# Kinds that run on another kind's model setting: CV tailoring and a search
# review are owner conversations like a question, so they use the question model.
PROFILE_KIND = {"cv_tailor": "question", "search_review": "question"}

# Codex features that give a task more reach than its task MCP capability and,
# for public search, live web search. The worker never needs a shell, ChatGPT
# connectors, plugins, hooks, memories, image tools, browser/computer control
# or sub-agents. Code mode stays enabled: Codex 0.171 routes MCP tool calls
# through it, and without it the task tools are unreachable. A feature that a
# future CLI removes is still accepted as a no-op; an unknown name is reported
# as a CLI incompatibility rather than silently widening access.
DISABLED_FEATURES = (
    "apps",
    "browser_use",
    "browser_use_external",
    "computer_use",
    "goals",
    "hooks",
    "image_generation",
    "in_app_browser",
    "memories",
    "multi_agent",
    "multi_agent_v2",
    "plugins",
    "remote_plugin",
    "shell_snapshot",
    "shell_tool",
    "skill_mcp_dependency_install",
    "skill_search",
    "sleep_tool",
    "tool_suggest",
    "unified_exec",
    "view_image",
)

_SAFE_ENV_NAMES = {
    "CODEX_HOME",
    "HOME",
    "LANG",
    "LC_ALL",
    "PATH",
    "SSL_CERT_DIR",
    "SSL_CERT_FILE",
    "TERM",
    "TMPDIR",
    "TZ",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
}

# Bounded categories derived from Codex error events and its diagnostic stream.
# Raw messages, prompts and events never leave the adapter.
_FAILURE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    # Ordered by specificity. Failures attributable to a named MCP server are
    # checked before generic authorization text, so a 401 from the app's task
    # endpoint or the browser is never mistaken for a lost ChatGPT sign-in.
    ("usage_limit", re.compile(
        r"usage limit|usage_limit|purchase more credits|upgrade to (plus|pro)|"
        r"insufficient_quota|exceeded your current quota", re.I)),
    ("cli_incompatible", re.compile(
        r"unknown feature flag|unknown configuration field|unexpected argument|"
        r"unrecognized (option|argument|subcommand)|error loading config", re.I)),
    ("task_tools_unavailable", re.compile(
        r"mcp servers? failed to initialize: compass|compass: handshaking|"
        r"mcp client for [`'\"]?compass|mcp_servers\.compass", re.I)),
    ("browser_unavailable", re.compile(
        r"mcp servers? failed to initialize: browser|browser: handshaking|"
        r"mcp client for [`'\"]?browser|mcp_servers\.browser", re.I)),
    ("model_unavailable", re.compile(
        r"model\b.{0,80}\b(is not supported|not supported when|does not exist|not found|"
        r"is not available|unavailable)|model_not_found|unsupported model", re.I)),
    ("login_required", re.compile(
        r"\b401\b|unauthori[sz]ed|not logged in|log ?in again|sign ?in again|"
        r"codex login|refresh token|token (has )?expired|could not be refreshed|"
        r"authentication (is )?required", re.I)),
    ("rate_limited", re.compile(r"\b429\b|rate.?limit|too many requests", re.I)),
    ("network", re.compile(
        r"stream disconnected|error sending request|connection (refused|reset|closed)|"
        r"timed out|dns error|network is unreachable|temporarily unavailable|"
        r"\b50[234]\b|service unavailable", re.I)),
)

_FAILURE_OUTCOMES: dict[str, tuple[str, bool, str | None, str]] = {
    # category: (status, retryable, worker pause reason, owner-facing summary)
    "usage_limit": (
        "waiting_for_user", False, "usage_limit",
        "Codex stopped because the ChatGPT subscription usage limit was reached. "
        "This worker is paused and takes no new tasks. Resume the worker when access returns, then retry this task.",
    ),
    "login_required": (
        "waiting_for_user", False, "login_required",
        "Codex stopped because the worker's ChatGPT sign-in is missing or expired. "
        "This worker is paused and takes no new tasks. Sign in again on the worker host, resume the worker, then retry this task.",
    ),
    "cli_incompatible": (
        "failed", False, None,
        "This Codex CLI version rejected the worker's fixed settings. Update the worker package or Codex, then retry.",
    ),
    "model_unavailable": (
        "failed", False, None,
        "Codex could not use the configured model with this account. Change the worker's model setting, then retry.",
    ),
    "task_tools_unavailable": (
        "failed", True, None,
        "Codex could not connect to Job Seeker's task tools.",
    ),
    "browser_unavailable": (
        "failed", True, None,
        "Codex could not reach the configured browser for LinkedIn collection.",
    ),
    "rate_limited": (
        "failed", True, None,
        "Codex was briefly rate limited by the model provider.",
    ),
    "network": (
        "failed", True, None,
        "Codex lost its connection to the model provider.",
    ),
}


def _toml_string(value: str) -> str:
    return json.dumps(value, ensure_ascii=True)


# The diagnostic stream mixes the provider, MCP clients and teardown logs, so a
# bare 401 there may come from the task endpoint or the browser. Only explicit
# sign-in wording counts as a lost ChatGPT sign-in from that stream.
_DIAGNOSTIC_LOGIN = re.compile(
    r"not logged in|log ?in again|sign ?in again|codex login|refresh token|"
    r"token (has )?expired|could not be refreshed|authentication (is )?required", re.I)


def classify_codex_failure(messages: list[str], diagnostics: str = "") -> str | None:
    """Map Codex error text to one bounded category, never returning the text."""

    # Turn errors arrive as JSON events. Newest first: a failed turn ends with
    # its terminal error, and an earlier transient error must not mask it.
    for text in reversed(messages):
        for category, pattern in _FAILURE_PATTERNS:
            if text and pattern.search(text):
                return category
    # Failures before a turn (configuration, MCP startup) appear only in the
    # diagnostic stream. Read it whole, most specific category first, so a
    # multi-line error keeps its context and trailing teardown lines do not
    # override it.
    if diagnostics:
        for category, pattern in _FAILURE_PATTERNS:
            if (_DIAGNOSTIC_LOGIN if category == "login_required" else pattern).search(diagnostics):
                return category
    return None


class _WebCall(NamedTuple):
    """One live search. Its query is empty when the CLI did not say what it was."""

    query: str
    failed: bool
    # The plan the assistant had read when the call began.
    plan: int | None


def _fits_a_report(text: str) -> bool:
    return len(text.encode("utf-16-le", "surrogatepass")) <= 2 * _MAX_REPORT_UNITS


def _report_batch(items: list[Any]) -> list[Any]:
    """The first of these that fit one report, counted as they are sent. The rest goes in the next."""
    room = _MAX_REPORT_BYTES // 2
    batch: list[Any] = []
    for item in items[:_WEB_REPORT_ITEMS]:
        room -= len(json.dumps(item)) + 1
        if room < 0:
            break
        batch.append(item)
    return batch


class _EventLog:
    """Incrementally read Codex JSONL events while keeping only bounded facts."""

    def __init__(self) -> None:
        self._pending = b""
        self._skipping_line = False
        self.usage: Counter[str] = Counter()
        self.tool_calls: Counter[str] = Counter()
        self.tool_failures = 0
        self.errors: deque[str] = deque(maxlen=8)
        # What the CLI said about its web use, for the app's web search report.
        # Never logged and never part of the run record. Only ever appended to:
        # another thread reports them while this one reads on.
        self.web_calls: list[_WebCall] = []
        # Pages opened since the first live search; the Watchlist's come before it.
        self.pages: list[str] = []
        # Finished web calls in a form this worker does not know.
        self.unknown_web_calls = 0
        # A search was too long to tell the app its words.
        self.unsent_words = False
        # Searches the assistant recorded as done, whatever the CLI said about them.
        self.recorded_searches = 0
        # The web search plan the assistant has read last, and the one each running web call began under.
        self.plan: int | None = None
        self._begun: dict[str, int | None] = {}

    def feed(self, chunk: bytes) -> None:
        data = self._pending + chunk
        lines = data.split(b"\n")
        self._pending = lines.pop()
        for line in lines:
            if self._skipping_line:
                self._skipping_line = False
                continue
            self._line(line)
        if len(self._pending) > _MAX_EVENT_LINE_BYTES:
            self._pending = b""
            self._skipping_line = True

    def finish(self) -> None:
        if self._pending and not self._skipping_line:
            self._line(self._pending)
        self._pending = b""

    def _line(self, line: bytes) -> None:
        try:
            event = json.loads(line)
        except (UnicodeDecodeError, ValueError, RecursionError):
            return
        if not isinstance(event, dict):
            return
        kind = event.get("type")
        if kind == "turn.completed" and isinstance(event.get("usage"), dict):
            for key, value in event["usage"].items():
                if isinstance(key, str) and len(key) <= 60 and type(value) is int and value >= 0:
                    self.usage[key] += value
        elif kind == "error" and isinstance(event.get("message"), str):
            self.errors.append(event["message"][:1_000])
        elif kind == "turn.failed" and isinstance(event.get("error"), dict):
            message = event["error"].get("message")
            if isinstance(message, str):
                self.errors.append(message[:1_000])
        elif kind == "item.started" and isinstance(event.get("item"), dict):
            item = event["item"]
            if item.get("type") == "web_search" and isinstance(item.get("id"), str) and len(self._begun) < 1_000:
                self._begun[item["id"]] = self.plan
        elif kind == "item.completed" and isinstance(event.get("item"), dict):
            item = event["item"]
            item_type = item.get("type")
            if item_type == "mcp_tool_call":
                server, tool = item.get("server"), item.get("tool")
                name = (
                    f"{server}.{tool}"
                    if isinstance(server, str) and isinstance(tool, str)
                    and re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", f"{server}.{tool}")
                    else "mcp"
                )
                self.tool_calls[name] += 1
                if item.get("status") == "failed" or item.get("error"):
                    self.tool_failures += 1
                elif name == "compass.get_task_context":
                    self.plan = self._plan_read(item) or self.plan
                elif name == "compass.record_web_search":
                    recorded = item.get("arguments")
                    self.recorded_searches += not (isinstance(recorded, dict) and recorded.get("outcome") == "blocked")
            elif item_type == "web_search":
                self.tool_calls["web_search"] += 1
                self._web_call(item)
            elif isinstance(item_type, str) and item_type not in {"agent_message", "reasoning", "error", "todo_list"}:
                self.tool_calls[item_type[:60]] += 1

    @staticmethod
    def _plan_read(item: Mapping[str, Any]) -> int | None:
        """The number of the web search plan in a task context, as the assistant received it."""
        result = item.get("result")
        parts = result.get("content") if isinstance(result, dict) else None
        for part in parts if isinstance(parts, list) else []:
            try:
                context = json.loads(part["text"])
            except (KeyError, TypeError, ValueError, RecursionError):
                continue
            plan = context.get("webSearchPlan") if isinstance(context, dict) else None
            if isinstance(plan, int) and not isinstance(plan, bool) and plan > 0:
                return plan
        return None

    def _web_call(self, item: Mapping[str, Any]) -> None:
        """Read one finished web call: a search, a page opened, or neither.

        Seen in Codex 0.171.0 and 0.177.3. One call can hold several searches,
        each counted, and open several pages. ``action`` names the first thing
        a call did; ``results`` lists every page it opened, with an address
        only when the page loaded. ``other`` is a page opened from an earlier
        result. One that names no page was never seen: it brought nothing back,
        and counts as a search that failed, so no order of events makes a
        refused search free.
        """
        action = item.get("action")
        kind = action.get("type") if isinstance(action, dict) else None
        failed = bool(item.get("error")) or item.get("status") == "failed"
        plan = self._begun.pop(str(item.get("id")), self.plan)
        results = item.get("results")
        views = [
            result.get("url") for result in results
            if isinstance(result, dict) and re.fullmatch(r"turn\d+view\d+", str(result.get("ref_id")))
        ] if isinstance(results, list) else []
        if kind == "search":
            queries = action.get("queries")
            if not isinstance(queries, list):
                queries = [action.get("query")]
            found = [query for query in queries if isinstance(query, str) and query.strip()]
            for index, query in enumerate(found):
                if not _fits_a_report(query):
                    # Sent without its words. Cut short, the rest of them could stay in the answer.
                    found[index] = ""
                    self.unsent_words = True
            self.web_calls.extend(_WebCall(query, failed, plan) for query in found)
            if not found:
                # Counted all the same, so that a retry does not get it back.
                self.web_calls.append(_WebCall("", failed, plan))
                self.unknown_web_calls += not failed
        elif kind == "open_page":
            if not views:
                views = [action.get("url")]
        elif kind == "other":
            if failed or not views:
                self.web_calls.append(_WebCall("", True, plan))
        elif kind != "find_in_page":
            self.unknown_web_calls += 1
        for url in views:
            # The Watchlist's pages are opened before the first search.
            if failed or not self.web_calls or not isinstance(url, str) or not url.strip():
                continue
            page = url if _fits_a_report(url) else url[:_MAX_REPORT_UNITS // 2]
            if page not in self.pages:
                self.pages.append(page)

    @property
    def web_unreadable(self) -> bool:
        """The CLI never said what it searched for, though it used the web or the assistant recorded a search that ran."""
        return not any(call.query for call in self.web_calls) and bool(self.unknown_web_calls or self.recorded_searches)


class _WebPlan:
    """The app's web search plan for one run, seen from the worker.

    The app decides which role and place pairs count as checked, and needs to
    know which live searches really happened. The assistant cannot vouch for
    that itself, so this worker reports what the CLI said it did. Reports go out
    on a thread of their own: a slow app never delays ending a CLI that ran past
    a limit.
    """

    def __init__(self, control: TaskControl, events: _EventLog, searches_left: int, postings_left: int | None) -> None:
        self._control = control
        self._events = events
        self._searches_left = searches_left
        self._postings_left = postings_left
        self._calls_sent = 0
        self._pages_sent = 0
        # Whether the app knows the words of every search it was told of.
        self._words_known = False
        self._closed = threading.Event()
        self._thread = threading.Thread(target=self._report_while_running, name="web-search-report", daemon=True)
        self._thread.start()

    @property
    def limit_passed(self) -> str | None:
        """The limit the CLI ran past, seen only once a call has finished.

        The app stops handing out searches when a limit is reached. This ends a
        CLI that goes on regardless, so the last search may still open its pages.
        """
        if len(self._events.web_calls) > self._searches_left:
            return "search_limit"
        if self._postings_left is not None and len(self._events.pages) > self._postings_left + _LAST_SEARCH_PAGES:
            return "posting_limit"
        return None

    @property
    def words_known(self) -> bool:
        """Whether the app has every call and knows its words, so that it can take them out of an answer."""
        calls = len(self._events.web_calls)
        return not calls or (self._words_known and calls <= self._calls_sent)

    def _pending(self) -> bool:
        return len(self._events.web_calls) > self._calls_sent or len(self._events.pages) > self._pages_sent

    def _send(self, event: str, **extra: Any) -> bool:
        first = self._calls_sent
        calls = _report_batch([
            {"n": first + index + 1, "query": call.query, "plan": call.plan, **({"failed": True} if call.failed else {})}
            for index, call in enumerate(self._events.web_calls[first:first + _WEB_REPORT_ITEMS])
        ])
        pages = _report_batch(self._events.pages[self._pages_sent:self._pages_sent + _WEB_REPORT_ITEMS])
        reply = self._control.web_search({  # type: ignore[attr-defined]
            "event": event,
            "searches": calls,
            "total_searches": len(self._events.web_calls),
            "pages": pages,
            "pages_before": self._pages_sent,
            "opened_postings": len(self._events.pages),
            **extra,
        })
        # An app that knew the plan a moment ago and now does not has not taken it in.
        if reply is None or reply.get("state") == "unsupported":
            return False
        self._calls_sent += len(calls)
        self._pages_sent += len(pages)
        self._words_known = reply.get("words_known") is True
        return True

    def _report_while_running(self) -> None:
        """Send what is new. What does not arrive is kept and sent again after a pause."""
        pause = _WEB_REPORT_POLL_SECONDS
        while not self._closed.wait(pause):
            pause = _WEB_REPORT_POLL_SECONDS
            if self._pending() and not self._send("progress"):
                pause = _WEB_REPORT_PAUSE_SECONDS

    def close(self) -> None:
        """End the reports sent while the CLI runs. Safe to call again."""
        self._closed.set()
        self._thread.join()

    def finish(self, stopped: str | None = None) -> None:
        """The last report, before the task's own terminal write, which repeats the count of searches."""
        self.close()
        extra: dict[str, Any] = {}
        if stopped:
            extra["stopped"] = stopped
        if self._events.web_unreadable:
            extra["unreadable"] = True
        ended = False
        for attempt in range(_WEB_REPORT_TRIES):
            # The reason goes first: the terminal write repeats it even when no report arrives.
            # Always sent, as the assistant may have named a refused search since the last report.
            ended = ended or self._send("stop", **extra)
            while ended and self._pending() and self._send("progress"):
                pass
            if ended and not self._pending():
                return
            if self._control.cancelled or attempt == _WEB_REPORT_TRIES - 1:
                break
            time.sleep(_WEB_REPORT_RETRY_SECONDS)
        if self._control.cancelled and not self._pending():
            return
        LOGGER.warning("The app did not receive the last report of this search's web use; those searches will show as not confirmed")


class CodexAdapter:
    def __init__(
        self,
        app_url: str,
        *,
        codex_bin: str = "codex",
        workspace: str | Path | None = None,
        schema_path: str | Path = DEFAULT_SCHEMA,
        instructions_path: str | Path = DEFAULT_INSTRUCTIONS,
        timeout_seconds: float = 1_800,
        sandbox: str = "read-only",
        model: str | None = None,
        reasoning_effort: str | None = None,
        kind_profiles: Mapping[str, ModelEffortProfile] | None = None,
        codex_home: str | Path | None = None,
        browser_mcp_url: str | None = None,
        browser_mcp_token: str | None = None,
        browser_mcp_enabled_tools: tuple[str, ...] = (),
        source_env: Mapping[str, str] | None = None,
    ):
        if sandbox not in {"read-only", "workspace-write", "danger-full-access"}:
            raise ValueError("Invalid Codex sandbox")
        self.app_url = normalize_app_url(app_url)
        self.codex_bin = codex_bin
        # Without an explicit workspace every task runs in its own empty
        # temporary directory, so no repository or host file is the task root.
        self.workspace = Path(workspace).resolve() if workspace is not None else None
        self.schema_path = Path(schema_path).resolve()
        self.instructions_path = Path(instructions_path).resolve()
        self.timeout_seconds = max(1.0, float(timeout_seconds))
        self.sandbox = sandbox
        self.default_profile = ModelEffortProfile(model=model, reasoning=reasoning_effort)
        self.kind_profiles = dict(kind_profiles or {})
        if any(kind not in TASK_KINDS for kind in self.kind_profiles):
            raise ValueError("Codex model profiles must name question, search, linkedin_evaluate, cv_tailor, or search_review")
        self.codex_home = Path(codex_home).expanduser().resolve() if codex_home else None
        self.browser_mcp_url = self._validate_browser_mcp(
            browser_mcp_url, browser_mcp_enabled_tools
        )
        self.browser_mcp_token = browser_mcp_token
        self.browser_mcp_enabled_tools = browser_mcp_enabled_tools
        self.source_env = dict(os.environ if source_env is None else source_env)
        # Relative executables, PATH entries and an inherited CODEX_HOME resolve
        # against the configured workspace when one is set, as in earlier
        # releases, and otherwise against the directory the worker started in;
        # never against the per-task temporary directory.
        self._launch_directory = Path.cwd()
        self.cli_version: str | None = None

    @staticmethod
    def _validate_browser_mcp(url: str | None, tools: tuple[str, ...]) -> str | None:
        if url is None:
            if tools:
                raise ValueError("Browser MCP tools require COMPASS_CODEX_BROWSER_MCP_URL")
            return None
        parsed = urlparse(url)
        host = (parsed.hostname or "").lower()
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("Browser MCP URL must be absolute HTTP(S)")
        if parsed.scheme != "https" and host not in {"localhost", "127.0.0.1", "::1"}:
            raise ValueError("Browser MCP URL must use HTTPS except on loopback")
        if parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError("Browser MCP URL must not contain credentials, a query, or a fragment")
        if not tools:
            raise ValueError("Browser MCP requires an explicit enabled-tools allowlist")
        return url

    def _validate_result_schema(self) -> None:
        try:
            configured_schema = json.loads(self.schema_path.read_bytes())
            fixed_schema = json.loads(DEFAULT_SCHEMA.read_bytes())
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            raise ValueError("Codex result schema must contain valid JSON") from None
        if configured_schema != fixed_schema:
            raise ValueError("Codex result schema must match the fixed worker result contract")

    def _resolution_root(self) -> Path:
        return self.workspace or self._launch_directory

    def _resolved_executable(self) -> Path | None:
        executable = self.codex_bin
        root = self._resolution_root()
        if os.path.sep in executable:
            candidate = Path(executable)
            if not candidate.is_absolute():
                candidate = root / candidate
            return candidate if candidate.is_file() and os.access(candidate, os.X_OK) else None
        path_value = self.source_env.get("PATH", os.defpath)
        for part in path_value.split(os.pathsep):
            directory = Path(part or ".")
            if not directory.is_absolute():
                directory = root / directory
            candidate = directory / executable
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return candidate
        return None

    def check(self) -> None:
        if self.workspace is not None and not self.workspace.is_dir():
            raise ValueError(f"Codex workspace does not exist: {self.workspace}")
        if self.codex_home is not None and not self.codex_home.is_dir():
            raise ValueError(f"Codex home does not exist: {self.codex_home}")
        for path in (self.schema_path, self.instructions_path):
            if not path.is_file():
                raise ValueError(f"Required Codex worker file does not exist: {path}")
        self._validate_result_schema()
        if self._resolved_executable() is None:
            if os.path.sep in self.codex_bin:
                raise ValueError(f"Codex executable is not runnable: {self.codex_bin}")
            raise ValueError(f"Codex executable was not found on PATH: {self.codex_bin}")

    def probe_version(self) -> str | None:
        """Record the CLI version for run evidence. check() never runs the CLI."""

        executable = self._resolved_executable()
        if executable is None:
            return None
        try:
            completed = subprocess.run(
                [str(executable), "--version"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                cwd=self._resolution_root(),
                env=self._base_env(),
                timeout=_VERSION_PROBE_SECONDS,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        match = re.search(rb"(\d+\.\d+\.\d+[0-9A-Za-z.+-]{0,40})", completed.stdout[:4_096])
        self.cli_version = match.group(1).decode("ascii") if completed.returncode == 0 and match else None
        return self.cli_version

    def profile_for(self, kind: object) -> ModelEffortProfile:
        selected = None
        if isinstance(kind, str):
            selected = self.kind_profiles.get(kind) or self.kind_profiles.get(PROFILE_KIND.get(kind, kind))
        if selected is None:
            return self.default_profile
        return ModelEffortProfile(
            model=selected.model or self.default_profile.model,
            reasoning=selected.reasoning or self.default_profile.reasoning,
        )

    @staticmethod
    def _sources(task: Mapping[str, Any]) -> set[str]:
        payload = task.get("payload")
        sources = payload.get("sources") if isinstance(payload, dict) else None
        return {item for item in sources if isinstance(item, str)} if isinstance(sources, list) else set()

    def _web_search_mode(self, task: Mapping[str, Any]) -> str:
        # Watchlist sites the app cannot read as a full list are opened by the model.
        sources = self._sources(task)
        return "live" if task.get("kind") == "search" and ("public" in sources or "watchlist" in sources) else "disabled"

    def _uses_browser(self, task: Mapping[str, Any]) -> bool:
        # Only LinkedIn collection needs a browser. Questions, evaluations of
        # stored evidence and public-web search must not depend on its health.
        return bool(self.browser_mcp_url and linkedin_active_for_model(task))

    def _task_timeout(self, task: dict[str, Any]) -> float:
        values = [self.timeout_seconds]
        payload = task.get("payload")
        if isinstance(payload, dict):
            direct = payload.get("timeout_seconds")
            limits = payload.get("limits")
            limited = limits.get("time_seconds") if isinstance(limits, dict) else None
            budgets = payload.get("budgets")
            budget_time = None
            if isinstance(budgets, dict):
                for key in ("maxDurationSeconds", "timeSeconds", "timeoutSeconds", "maxRuntimeSeconds"):
                    if key in budgets:
                        budget_time = budgets[key]
                        break
            for value in (direct, limited, budget_time):
                if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
                    values.append(float(value))
        return max(1.0, min(values))

    _LINKEDIN_COLLECTION_SENTENCE = "For LinkedIn collection, use only the configured signed-in browser connector. "

    def _prompt(self, claim: TaskClaim) -> str:
        instructions = self.instructions_path.read_text(encoding="utf-8")
        # The model sees only the sources active for this run (model_view);
        # the claim itself keeps what the search asked for.
        if not linkedin_active_for_model(claim.task):
            # The worker's fixed code reads LinkedIn before this stage; the
            # assistant gets no LinkedIn collection instructions or browser.
            instructions = instructions.replace(self._LINKEDIN_COLLECTION_SENTENCE, "")
            attempt = claim.task.get("attemptCount", claim.task.get("attempt_count"))
            # The worker's own rule (client.linkedin_stage_finished): a LinkedIn
            # stage recorded for this attempt, or one the app kept from an
            # earlier attempt for a retry of the public stage.
            if claim.task.get("kind") == "search" and linkedin_stage_finished(claim.task, attempt):
                instructions += ("\n\nThe worker's LinkedIn stage has run for this search. Its result, "
                                 "including any LinkedIn sign-in the owner must renew, is recorded and shown "
                                 "to the owner by the app. It is not a reason to return waiting_for_user; "
                                 "report only the rest of this search.")
            if claim.task.get("kind") == "search":
                instructions = instructions.rstrip() + "\n\n" + LINKEDIN_INACTIVE_INSTRUCTION
        task_context = {
            "task_id": claim.id,
            "kind": claim.task.get("kind"),
            "payload": model_payload(claim.task),
            "checkpoint": model_checkpoint(claim.task),
            "attempt": claim.task.get("attemptCount", claim.task.get("attempt_count")),
        }
        return (
            instructions.rstrip()
            + "\n\n<compass_task_data>\n"
            + json.dumps(task_context, ensure_ascii=False, indent=2)
            + "\n</compass_task_data>\n"
        )

    def _base_env(self) -> dict[str, str]:
        child = {name: self.source_env[name] for name in _SAFE_ENV_NAMES if name in self.source_env}
        child.setdefault("PATH", os.defpath)
        if self.codex_home is not None:
            child["CODEX_HOME"] = str(self.codex_home)
        elif child.get("CODEX_HOME") and not os.path.isabs(child["CODEX_HOME"]):
            child["CODEX_HOME"] = str(self._resolution_root() / child["CODEX_HOME"])
        return child

    def _child_env(self, claim: TaskClaim) -> dict[str, str]:
        child = self._base_env()
        child["COMPASS_APP_URL"] = self.app_url.rstrip("/")
        child["COMPASS_TASK_ID"] = claim.id
        child["COMPASS_TASK_ATTEMPT"] = str(
            claim.task.get("attemptCount", claim.task.get("attempt_count", 1))
        )
        child["COMPASS_TASK_TOKEN"] = claim.claim_token
        if self.browser_mcp_token and self._uses_browser(claim.task):
            child["COMPASS_CODEX_BROWSER_MCP_TOKEN"] = self.browser_mcp_token
        return child

    def _argv(self, output_path: Path, task: Mapping[str, Any], workspace: Path) -> list[str]:
        mcp_url = join_app_path(self.app_url, "/api/worker/mcp")
        profile = self.profile_for(task.get("kind"))
        # Launch the resolved absolute executable: the child's working directory
        # may be a per-task temporary directory, where a relative path or PATH
        # entry would point somewhere else.
        executable = self._resolved_executable()
        argv = [
            str(executable) if executable is not None else self.codex_bin,
            "exec",
            "--ignore-user-config",
            "--ignore-rules",
            "--ephemeral",
            "--skip-git-repo-check",
            "--json",
            "--color",
            "never",
            "--sandbox",
            self.sandbox,
        ]
        for feature in DISABLED_FEATURES:
            argv.extend(["--disable", feature])
        argv.extend([
            "-c",
            'approval_policy="never"',
            "-c",
            'shell_environment_policy.inherit="none"',
            "-c",
            "include_apps_instructions=false",
            "-c",
            f"web_search={_toml_string(self._web_search_mode(task))}",
            "-c",
            f"mcp_servers.compass.url={_toml_string(mcp_url)}",
            "-c",
            'mcp_servers.compass.bearer_token_env_var="COMPASS_TASK_TOKEN"',
            "-c",
            "mcp_servers.compass.required=true",
            "-c",
            'mcp_servers.compass.default_tools_approval_mode="approve"',
        ])
        if profile.reasoning:
            argv.extend(["-c", f"model_reasoning_effort={_toml_string(profile.reasoning)}"])
        argv.extend([
            "--output-schema",
            str(self.schema_path),
            "--output-last-message",
            str(output_path),
            "--cd",
            str(workspace),
        ])
        if profile.model:
            argv.extend(["--model", profile.model])
        if self._uses_browser(task):
            argv.extend(
                [
                    "-c",
                    f"mcp_servers.browser.url={_toml_string(self.browser_mcp_url or '')}",
                    "-c",
                    "mcp_servers.browser.required=true",
                    "-c",
                    'mcp_servers.browser.default_tools_approval_mode="approve"',
                    "-c",
                    "mcp_servers.browser.enabled_tools="
                    + json.dumps(list(self.browser_mcp_enabled_tools)),
                ]
            )
            if self.browser_mcp_token:
                argv.extend(
                    [
                        "-c",
                        'mcp_servers.browser.bearer_token_env_var="COMPASS_CODEX_BROWSER_MCP_TOKEN"',
                    ]
                )
        argv.append("-")
        return argv

    @staticmethod
    def _process_group_exists(process: subprocess.Popen[bytes]) -> bool:
        try:
            os.killpg(process.pid, 0)
        except ProcessLookupError:
            return False
        return True

    @classmethod
    def _terminate_group(cls, process: subprocess.Popen[bytes]) -> None:
        # The session can outlive its leader. Always signal the process group,
        # including after the direct child has already exited and been reaped.
        process.poll()
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        deadline = time.monotonic() + _PROCESS_TERMINATE_GRACE_SECONDS
        while cls._process_group_exists(process) and time.monotonic() < deadline:
            process.poll()
            time.sleep(0.05)
        if cls._process_group_exists(process):
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if process.poll() is None:
            process.wait(timeout=5)

    @staticmethod
    def _drain(stream: Any, events: _EventLog) -> None:
        """Read what a stopped CLI had already written, within one bounded buffer."""
        for _ in range(64):
            try:
                chunk = os.read(stream.fileno(), 65_536)
            except BlockingIOError:
                return
            if not chunk:
                return
            events.feed(chunk)

    @staticmethod
    def _parse_result(path: Path) -> AdapterResult:
        try:
            with path.open("rb") as handle:
                raw = handle.read(1_000_001)
            if len(raw) > 1_000_000:
                return AdapterResult(status="failed", summary="Codex structured result exceeded 1 MB", retryable=False)
            value = json.loads(raw)
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            return AdapterResult(status="failed", summary="Codex did not return a valid structured result", retryable=True)
        except (ValueError, OverflowError, RecursionError):
            return AdapterResult(status="failed", summary="Codex returned invalid JSON result data", retryable=False)
        if not isinstance(value, dict):
            return AdapterResult(status="failed", summary="Codex returned an invalid result object", retryable=True)
        status = value.get("status")
        summary = value.get("summary")
        details_wire = value.get("details")
        artifacts = value.get("artifacts")
        checkpoint_wire = value.get("checkpoint")
        retryable = value.get("retryable")
        artifacts_valid = isinstance(artifacts, list) and all(
            isinstance(artifact, dict)
            and set(artifact) == _ARTIFACT_KEYS
            and isinstance(artifact.get("kind"), str)
            and all(
                artifact[key] is None or isinstance(artifact[key], str)
                for key in _ARTIFACT_KEYS - {"kind"}
            )
            for artifact in artifacts
        )
        if not (
            set(value) == _RESULT_KEYS
            and isinstance(status, str)
            and status in {"succeeded", "waiting_for_user", "failed"}
            and isinstance(summary, str)
            and 1 <= len(summary) <= 2_000
            and summary.strip()
            and isinstance(details_wire, str)
            and artifacts_valid
            and isinstance(checkpoint_wire, str)
            and isinstance(retryable, bool)
        ):
            finding = (
                "non-boolean retryable flag"
                if "retryable" in value and not isinstance(retryable, bool)
                else "result outside the worker schema"
            )
            return AdapterResult(
                status="failed",
                summary=f"Codex returned a {finding}",
                retryable=False,
            )
        try:
            details = json.loads(details_wire)
            checkpoint = json.loads(checkpoint_wire)
            if not isinstance(details, dict):
                raise TypeError("details is not an object")
            if checkpoint is not None and not isinstance(checkpoint, dict):
                raise TypeError("checkpoint is not an object or null")
            # Python's decoder accepts NaN/Infinity and can overflow a valid
            # numeric literal (1e999) to infinity. Validate the decoded wire
            # strings before they cross into the app-facing result contract.
            encode_json_body({"details": details, "checkpoint": checkpoint})
        except (
            json.JSONDecodeError,
            TypeError,
            ValueError,
            OverflowError,
            RecursionError,
        ):
            return AdapterResult(
                status="failed",
                summary="Codex returned invalid JSON result data",
                retryable=False,
            )
        normalized_artifacts = [
            {key: item for key, item in artifact.items() if item is not None}
            for artifact in artifacts
        ]
        return AdapterResult(
            status=status,
            summary=summary,
            result={"details": details, "artifacts": normalized_artifacts},
            checkpoint=checkpoint,
            retryable=retryable,
        )

    def _run_record(
        self,
        task: Mapping[str, Any],
        events: _EventLog,
        elapsed: float,
        outcome: str,
        failure_category: str | None,
    ) -> dict[str, Any]:
        profile = self.profile_for(task.get("kind"))
        record: dict[str, Any] = {
            "executor": "codex",
            "codex_cli_version": self.cli_version,
            "model": profile.model or "codex-default",
            "reasoning_effort": profile.reasoning or "codex-default",
            "web_search": self._web_search_mode(task),
            "browser": self._uses_browser(task),
            "elapsed_seconds": round(elapsed, 1),
            "usage": dict(sorted(events.usage.items())),
            "tool_calls": dict(sorted(events.tool_calls.most_common(30))),
            "tool_failures": events.tool_failures,
            "outcome": outcome,
        }
        if failure_category:
            record["failure_category"] = failure_category
        return record

    def _finish(
        self,
        result: AdapterResult,
        task: Mapping[str, Any],
        events: _EventLog,
        started: float,
        failure_category: str | None = None,
    ) -> AdapterResult:
        record = self._run_record(
            task, events, time.monotonic() - started, result.status, failure_category
        )
        if result.status == "succeeded":
            result.result = {**result.result, "worker_run": record}
        else:
            result.checkpoint = {**(result.checkpoint or {}), "worker_run": record}
        return result

    @staticmethod
    def _budget(task: Mapping[str, Any], name: str) -> int | None:
        payload = task.get("payload")
        budgets = payload.get("budgets") if isinstance(payload, dict) else None
        value = budgets.get(name) if isinstance(budgets, dict) else None
        return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None

    def _start_web_plan(self, claim: TaskClaim, control: TaskControl, time_limit: float) -> dict[str, Any] | None:
        """Have the app plan this search's web part, or None when it has no plan to follow."""
        if claim.task.get("kind") != "search" or "public" not in self._sources(claim.task):
            return None
        report = getattr(control, "web_search", None)
        if report is None:
            return None
        start = {"event": "start", "time_limit_seconds": int(time_limit)}
        for name, budget in (("max_searches", "maxPages"), ("max_postings", "maxDetailFetches")):
            value = self._budget(claim.task, budget)
            if value is not None:
                start[name] = min(value, 1_000 if name == "max_searches" else 10_000)
        for attempt in range(_WEB_REPORT_TRIES):
            reply = report(start)
            if reply is not None:
                if reply.get("state") == "unsupported":
                    LOGGER.warning("The app does not plan web searches; upgrade the app first")
                return reply if reply.get("state") in {"planned", "skipped"} else None
            if control.cancelled:
                break
            if attempt < _WEB_REPORT_TRIES - 1:
                time.sleep(_WEB_REPORT_RETRY_SECONDS)
        return {"state": "unavailable"}

    def skip_web_search(self, claim: TaskClaim, control: TaskControl, limit: str) -> None:
        """Record a web part that never began because a limit was used up before it."""
        reply = self._start_web_plan(claim, control, 0)
        if reply and reply.get("state") == "planned":
            control.web_search({"event": "stop", "stopped": limit})  # type: ignore[attr-defined]

    def _check_web_reporting(self, events: _EventLog) -> None:
        if events.web_unreadable:
            LOGGER.warning(
                "Codex %s did not report any live web search, so the app cannot confirm the ones the assistant recorded. "
                "Check that this worker supports that Codex version (docs/agents.md)",
                self.cli_version or "(unknown version)",
            )
        elif events.unknown_web_calls:
            LOGGER.warning(
                "Codex %s used the web in a way this worker does not know, so the assistant's answer was left out. "
                "Check that this worker supports that Codex version (docs/agents.md)",
                self.cli_version or "(unknown version)",
            )

    def run(self, claim: TaskClaim, control: TaskControl) -> AdapterResult:
        try:
            self._validate_result_schema()
        except ValueError as error:
            return AdapterResult(status="failed", summary=str(error), retryable=False)
        timeout = self._task_timeout(claim.task)
        started = time.monotonic()
        events = _EventLog()
        reply = self._start_web_plan(claim, control, timeout)
        if reply is None:
            return self._run_cli(claim, control, timeout, started, events, None)
        # Watchlist work the app left for an assistant.
        watchlist = "watchlist" in self._sources(claim.task) and reply.get("watchlist_waits") is not False
        if reply["state"] == "unavailable":
            return AdapterResult(
                status="failed",
                summary=control.reason or "The app could not prepare this search's web searches.",
                retryable=not control.cancelled,
            )
        if reply["state"] == "skipped" and not watchlist:
            # Nothing to search for and no other source: no assistant is started.
            return AdapterResult(status="succeeded", summary=str(reply.get("message") or "Web search skipped."))
        if reply["state"] == "skipped":
            return self._without_web_words(self._run_cli(claim, control, timeout, started, events, None), events, not events.web_calls)
        stop = reply.get("stop")
        if isinstance(stop, str) and stop and not watchlist:
            # A limit is used up, which the app has noted, or nothing is left to search: no assistant is started.
            return self._limit_result(stop)

        def left(name: str) -> int | None:
            value = reply.get(name)
            return value if isinstance(value, int) and not isinstance(value, bool) else None

        events.plan = left("plan")
        plan = _WebPlan(control, events, left("searches_left") or 0, left("postings_left"))
        try:
            result = self._run_cli(claim, control, timeout, started, events, plan)
        finally:
            plan.close()
        self._check_web_reporting(events)
        return self._without_web_words(result, events, plan.words_known)

    @staticmethod
    def _without_web_words(result: AdapterResult, events: _EventLog, words_known: bool) -> AdapterResult:
        """Keep only what this worker says itself and the assistant's answer.

        A web search's report holds targets and counts. The app takes the words
        searched for and links out of the answer, which needs all of those
        words: an answer is left out when the app may not know them all.
        """
        record = result.result.get("worker_run") or (result.checkpoint or {}).get("worker_run") or {}
        if not record.get("failure_category") and (not words_known or events.unsent_words or events.unknown_web_calls or events.web_unreadable):
            result.summary = "The search finished." if result.status == "succeeded" else "The search stopped before it was finished."
        result.result = {key: value for key, value in result.result.items() if key in {"status", "stopped", "worker_run"}}
        if result.checkpoint is not None:
            result.checkpoint = {key: value for key, value in result.checkpoint.items() if key == "worker_run"}
        return result

    @staticmethod
    def _limit_result(limit: str) -> AdapterResult:
        """A search cut short keeps what it saved and ends as partly done, not as a failure to repeat."""
        if limit == "time_limit":
            return AdapterResult(
                status="succeeded",
                summary="The search reached its time limit before it finished. Everything saved until then is kept.",
                result={"status": "partial", "stopped": limit},
            )
        if limit == "plan_finished":
            return AdapterResult(status="succeeded", summary="Every planned web search had already run. Everything it saved is kept.")
        # Whether anything is left over is the app's to say: every planned search may be done.
        used = {
            "search_limit": "used all the web searches it is allowed",
            "posting_limit": "opened all the job postings it is allowed",
        }.get(limit, "saved all the jobs it is allowed")
        return AdapterResult(
            status="succeeded",
            summary=f"The search {used}. Everything saved until then is kept.",
            result={"stopped": limit},
        )

    def _run_cli(
        self,
        claim: TaskClaim,
        control: TaskControl,
        timeout: float,
        started: float,
        events: _EventLog,
        plan: _WebPlan | None,
    ) -> AdapterResult:
        with tempfile.TemporaryDirectory(prefix="compass-codex-") as directory:
            temp_dir = Path(directory)
            output_path = temp_dir / "result.json"
            prompt_path = temp_dir / "prompt.txt"
            workspace = self.workspace
            if workspace is None:
                workspace = temp_dir / "workspace"
                workspace.mkdir(mode=0o700)
            prompt_path.write_text(self._prompt(claim), encoding="utf-8")
            if control.cancelled:
                return AdapterResult(
                    status="failed",
                    summary=control.reason or "Task was cancelled",
                    retryable=False,
                )
            with prompt_path.open("rb") as prompt_file:
                argv = self._argv(output_path, claim.task, workspace)
                env = self._child_env(claim)
                if control.cancelled:
                    return AdapterResult(
                        status="failed",
                        summary=control.reason or "Task was cancelled",
                        retryable=False,
                    )
                try:
                    process = subprocess.Popen(
                        argv,
                        stdin=prompt_file,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        cwd=workspace,
                        env=env,
                        start_new_session=True,
                    )
                except OSError:
                    return self._finish(
                        AdapterResult(
                            status="failed",
                            summary="Codex could not be started on the worker host.",
                            retryable=True,
                        ),
                        claim.task,
                        events,
                        started,
                        "launch_failed",
                    )
                stderr_tail = bytearray()
                event_bytes = 0
                selector: selectors.BaseSelector | None = None
                # Cleanup covers the process from the moment it exists, so a
                # failure while setting up the reader still ends the group.
                try:
                    assert process.stdout is not None and process.stderr is not None
                    selector = selectors.DefaultSelector()
                    for stream in (process.stdout, process.stderr):
                        os.set_blocking(stream.fileno(), False)
                        selector.register(stream, selectors.EVENT_READ)
                    open_streams = 2
                    stop_reason: str | None = None
                    limit: str | None = None
                    while True:
                        if control.cancelled:
                            stop_reason = control.reason or "Task was cancelled"
                            break
                        if time.monotonic() - started >= timeout:
                            stop_reason = f"Codex task exceeded its {int(timeout)} second time limit"
                            limit = "time_limit"
                            break
                        if open_streams:
                            ready = selector.select(timeout=0.05)
                        else:
                            ready = []
                            time.sleep(0.05)
                        for key, _mask in ready:
                            try:
                                chunk = os.read(key.fileobj.fileno(), 65_536)  # type: ignore[union-attr]
                            except BlockingIOError:
                                continue
                            if not chunk:
                                selector.unregister(key.fileobj)
                                open_streams -= 1
                                continue
                            if key.fileobj is process.stderr:
                                stderr_tail.extend(chunk)
                                del stderr_tail[:-_MAX_STDERR_TAIL_BYTES]
                                continue
                            event_bytes += len(chunk)
                            if event_bytes > _MAX_EVENT_OUTPUT_BYTES:
                                stop_reason = (
                                    "Codex event output exceeded its "
                                    f"{_MAX_EVENT_OUTPUT_BYTES // 1_000_000} MB limit"
                                )
                                break
                            events.feed(chunk)
                        if plan is not None and stop_reason is None and (limit := plan.limit_passed) is not None:
                            stop_reason = "Codex used the web more than this search allows"
                        if stop_reason is not None:
                            break
                        # A descendant may keep the pipes open after the CLI
                        # exits; the group is terminated below, so stop reading
                        # once the leader has exited and nothing is buffered.
                        if not ready and process.poll() is not None:
                            break
                    if stop_reason is not None:
                        category = (
                            None if control.cancelled
                            else "timeout" if limit == "time_limit"
                            else limit or "output_limit"
                        )
                        if plan is not None:
                            # The CLI is ended first, so a slow app cannot keep it running, and its last output read, so nothing it did goes unreported.
                            self._terminate_group(process)
                            self._drain(process.stdout, events)
                            events.finish()
                            plan.finish(stopped=None if control.cancelled else limit)
                            if limit is not None and not control.cancelled:
                                return self._finish(self._limit_result(limit), claim.task, events, started, category)
                        return self._finish(
                            AdapterResult(
                                status="failed",
                                summary=stop_reason,
                                retryable=not control.cancelled,
                            ),
                            claim.task,
                            events,
                            started,
                            category,
                        )
                    return_code = process.wait()
                finally:
                    if selector is not None:
                        selector.close()
                    self._terminate_group(process)
                    for pipe in (process.stdout, process.stderr):
                        if pipe is not None:
                            pipe.close()
                events.finish()
                if plan is not None:
                    plan.finish()
            if return_code != 0:
                category = classify_codex_failure(
                    list(events.errors), stderr_tail.decode("utf-8", "replace")
                )
                if category in _FAILURE_OUTCOMES:
                    status, retryable, pause, summary = _FAILURE_OUTCOMES[category]
                    return self._finish(
                        AdapterResult(
                            status=status,
                            summary=summary,
                            retryable=retryable,
                            pause_worker=pause,
                        ),
                        claim.task,
                        events,
                        started,
                        category,
                    )
                return self._finish(
                    AdapterResult(
                        status="failed",
                        summary=f"Codex exited with status {return_code}",
                        retryable=True,
                    ),
                    claim.task,
                    events,
                    started,
                    "codex_exit",
                )
            parsed = self._parse_result(output_path)
            category = None
            if parsed.status == "failed" and not parsed.result:
                category = "invalid_result"
            return self._finish(parsed, claim.task, events, started, category)
