#!/usr/bin/env python3
"""Stand-in for the Codex CLI that exercises CV tailoring without a model call.

Link this file under one of two names and point COMPASS_CODEX_BIN at the link.
The worker passes only fixed, safe variables to the CLI, so the name selects
the behaviour:

- ``codex-cv-tailoring-fail``: every attempt fails with a retryable stream
  error, as when the model service keeps disconnecting. The task fails after
  its last attempt.
- ``codex-cv-tailoring-no-changes``: saves "nothing to change" with a reason
  through the task tool, then reports success, as a real run does when the CV
  already fits the role.
"""

import json
import os
import sys
import urllib.request

if "--version" in sys.argv:
    print("codex-cli 0.0.0-cv-tailoring-stand-in")
    raise SystemExit(0)

sys.stdin.read()
name = os.path.basename(sys.argv[0])
mode = "fail" if name.endswith("-fail") else "no_changes"


def emit(event):
    print(json.dumps(event), flush=True)


emit({"type": "thread.started", "thread_id": "stand-in"})
emit({"type": "turn.started"})

if mode == "fail":
    message = "stream disconnected before completion: error sending request"
    emit({"type": "error", "message": message})
    emit({"type": "turn.failed", "error": {"message": message}})
    raise SystemExit(1)

body = {
    "jsonrpc": "2.0", "id": 1, "method": "tools/call",
    "params": {"name": "save_cv_tailoring", "arguments": {
        "task_id": os.environ["COMPASS_TASK_ID"],
        "attempt": int(os.environ["COMPASS_TASK_ATTEMPT"]),
        "summary_md": "",
        "reason": "your CV already leads with portfolio leadership",
        "changes": [],
    }},
}
request = urllib.request.Request(
    os.environ["COMPASS_APP_URL"] + "/api/worker/mcp",
    data=json.dumps(body).encode(),
    headers={
        "Authorization": "Bearer " + os.environ["COMPASS_TASK_TOKEN"],
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    },
)
with urllib.request.urlopen(request, timeout=30) as response:
    raw = response.read().decode()
# The stateless MCP server answers in JSON or a server-sent-event envelope.
if raw.lstrip().startswith("{"):
    envelope = json.loads(raw)
else:
    envelope = next(json.loads(line[6:]) for line in raw.splitlines() if line.startswith("data: "))
result = envelope.get("result")
saved = "error" not in envelope and isinstance(result, dict) and not result.get("isError")
emit({"type": "item.completed", "item": {"type": "mcp_tool_call", "server": "compass", "tool": "save_cv_tailoring", "status": "completed" if saved else "failed"}})
emit({"type": "turn.completed", "usage": {"input_tokens": 0, "cached_input_tokens": 0, "output_tokens": 0}})
output = sys.argv[sys.argv.index("--output-last-message") + 1]
with open(output, "w", encoding="utf-8") as handle:
    json.dump({
        "status": "succeeded" if saved else "failed",
        "summary": "Found nothing to change" if saved else "save_cv_tailoring was refused",
        "details": "{}", "artifacts": [], "checkpoint": "null", "retryable": False,
    }, handle)
