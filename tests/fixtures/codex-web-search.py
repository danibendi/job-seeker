#!/usr/bin/env python3
"""Stand-in for the Codex CLI that follows a web search plan without a model call.

It reads the task through the worker's task tools, prints the events a real
`codex exec --json` run prints for its web use, and saves and records what the
fictional web (fictional-web.mjs, loaded into the app) returns. Link this file
under one of these names and point COMPASS_CODEX_BIN at the link:

- ``codex-web-search-full``: one live search for each role and place.
- ``codex-web-search-quiet``: the same, but nothing it finds fits.
- ``codex-web-search-blocked``: the second search is refused.
- ``codex-web-search-slow``: does half, then hangs until the worker stops it.
- ``codex-web-search-batched``: puts 14 queries into its first web call.
- ``codex-web-search-silent``: does not say what it searched for, as a Codex
  version the worker does not support would.
"""

import json
import os
import re
import sys
import time
import urllib.request

if "--version" in sys.argv:
    print("codex-cli 0.0.0-web-search-stand-in")
    raise SystemExit(0)

sys.stdin.read()
MODE = os.path.basename(sys.argv[0]).rsplit("-", 1)[-1]
IDENTITY = {"task_id": os.environ["COMPASS_TASK_ID"], "attempt": int(os.environ["COMPASS_TASK_ATTEMPT"])}


def emit(event):
    print(json.dumps(event), flush=True)


def web_call(action):
    call = {"id": f"item_{time.monotonic_ns()}", "type": "web_search", "query": action.get("query", ""), "action": action}
    emit({"type": "item.started", "item": {**call, "action": {"type": "other"}}})
    emit({"type": "item.completed", "item": call})


def tool(name, **arguments):
    """Call one task tool. A refusal comes back as (None, its message)."""
    request = urllib.request.Request(
        os.environ["COMPASS_APP_URL"] + "/api/worker/mcp",
        data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": {**IDENTITY, **arguments}}}).encode(),
        headers={"Authorization": "Bearer " + os.environ["COMPASS_TASK_TOKEN"], "Content-Type": "application/json", "Accept": "application/json, text/event-stream"},
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        raw = response.read().decode()
    envelope = json.loads(raw) if raw.lstrip().startswith("{") else next(json.loads(line[6:]) for line in raw.splitlines() if line.startswith("data: "))
    reply = envelope.get("result") or {}
    text = "".join(part.get("text", "") for part in reply.get("content", []))
    refused = "error" in envelope or reply.get("isError")
    emit({"type": "item.completed", "item": {"type": "mcp_tool_call", "server": "compass", "tool": name, "arguments": {**IDENTITY, **arguments}, "result": {"content": [{"type": "text", "text": text}], "structured_content": None}, "status": "failed" if refused else "completed"}})
    return (None, text or str(envelope.get("error"))) if refused else (json.loads(text), None)


def context():
    """The whole task context, put together from its sections when it comes in parts."""
    loaded, error = tool("get_task_context")
    if loaded is None:
        raise SystemExit(f"get_task_context: {error}")
    if loaded.get("context_mode") != "sectioned":
        return loaded.get("policyHash"), loaded.get("web_search"), loaded.get("watchlist")
    parts = {}
    for name in {"web_search", "watchlist"} & {section["name"] for section in loaded["sections"]}:
        text, cursor = "", 0
        while cursor is not None:
            chunk, error = tool("get_task_context_section", context_version=loaded["context_version"], section=name, cursor=cursor)
            if chunk is None:
                raise SystemExit(f"{name}: {error}")
            text, cursor = text + chunk["data_json_chunk"], chunk["next_cursor"]
        parts[name] = json.loads(text)
    return loaded["policyHash"], parts.get("web_search"), parts.get("watchlist")


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def results(role, city, remote):
    """Five vacancies for any role and place, one of them also returned for the other way of working."""
    name, near = slug(role), slug(city)
    fit = "paper-moon-cloud" if remote else "northstar-loom"
    listed = [
        (fit, f"{name}-{near}", "saved"),
        ("harbor-finch", f"senior-{name}-{near}", "location"),
        ("cedar-kite-health", f"{name}-{near}--closed", "closed"),
        ("blue-oak-robotics", f"{name}-{near}-{'remote' if remote else 'studio'}", "location" if remote else "fit"),
        ("mossline-analytics", f"{name}-{near}-{'home' if remote else 'office'}--thin", "unverified"),
    ]
    return [{
        "link": f"https://careers.{company}.example/jobs/{path}", "company": company.replace("-", " ").title(),
        "title": path.split("--")[0].replace("-", " ").title(), "place": city, "verdict": verdict,
    } for company, path, verdict in listed]


def save(vacancy, remote, policy_hash):
    receipt, _ = tool("verify_public_source", url=vacancy["link"], expected_title=vacancy["title"], expected_company=vacancy["company"])
    if receipt is None:
        return None, "unverified"
    saved, error = tool("save_job", job={
        "company": vacancy["company"], "title": vacancy["title"], "url": vacancy["link"], "source": "Employer website", "location": vacancy["place"],
        "work_mode": "remote" if remote else "hybrid", "description_md": "A fictional vacancy.", "fit_score": 90, "fit_analysis_md": "A fictional match.",
        "policy_hash": policy_hash,
        "policy_evidence": {"location_eligible": True, "language_eligible": True, "role_eligible": True, "exclusions_clear": True, "explanation": "Fictional evidence that matches every rule."},
        "source_verification": {
            "server_receipt_id": receipt["server_receipt_id"], "retrieval_method": "direct_live_fetch", "checked_at": receipt["checked_at"], "direct_employer_url": receipt["final_url"],
            "http_status": 200, "direct_employer": True, "full_vacancy_page": True, "vacancy_open": True, "closing_date": None, "evidence_summary": "The fictional page shows an open vacancy.",
        },
    })
    if saved is None:
        print(error, file=sys.stderr)
        return None, "other"
    return saved, None


def judge(vacancy, remote, policy_hash):
    shown = {key: vacancy[key] for key in ("link", "company", "title", "place")}
    if MODE == "quiet" and vacancy["verdict"] == "saved":
        return {**shown, "decision": "skipped", "reason": "fit"}
    if vacancy["verdict"] in {"saved", "closed", "unverified"}:
        web_call({"type": "open_page", "url": vacancy["link"]})
    if vacancy["verdict"] != "saved":
        return {**shown, "decision": "skipped", "reason": vacancy["verdict"]}
    saved, reason = save(vacancy, remote, policy_hash)
    if saved is None:
        return {**shown, "decision": "skipped", "reason": reason}
    return {**shown, "decision": "already_known" if saved["outcome"] == "already_known" else "saved", "job_id": saved["job_id"]}


def read_watchlist(watchlist, policy_hash):
    """Each site lists the vacancy the web search for the first planned role also finds."""
    for site in watchlist["sites_to_read"]:
        host = re.sub(r"^https?://", "", site["url"]).split("/")[0]
        found = [vacancy for vacancy in results(FIRST_ROLE, FIRST_CITY, False) if host in vacancy["link"] and vacancy["verdict"] == "saved"]
        web_call({"type": "open_page", "url": site["url"]})
        reply, error = tool("record_watchlist_site", site_id=site["site_id"], outcome="checked", note="The page lists its open roles.", roles=[{"title": v["title"], "url": v["link"], "location": v["place"]} for v in found])
        for role in (reply or {}).get("new_roles", []):
            saved, _ = save(next(v for v in found if v["title"] == role["title"]), False, policy_hash)
            tool("record_watchlist_decisions", decisions=[{"role_id": role["role_id"], "decision": "saved", "job_id": saved["job_id"]} if saved else {"role_id": role["role_id"], "decision": "not_fit", "reason": "Could not be confirmed"}])


emit({"type": "thread.started", "thread_id": "stand-in"})
emit({"type": "turn.started"})
POLICY_HASH, PLAN, WATCHLIST = context()
searches = (PLAN or {}).get("searches") or []
FIRST_ROLE = searches[0]["role"] if searches else "Design Program Manager"
FIRST_CITY = searches[0]["place"].split(",")[0] if searches else "London"
if WATCHLIST:
    read_watchlist(WATCHLIST, POLICY_HASH)
if MODE == "batched" and searches:
    web_call({"type": "search", "queries": [f"{search['role']} {search['place']} vacancies {number}" for number, search in enumerate((searches * 14)[:14])]})
    time.sleep(120)

planned, search, number, saved_total = len(searches), searches[0] if searches else None, 0, 0
while search:
    if MODE == "slow" and number >= max(1, planned // 2):
        time.sleep(3_600)
    remote = search["work"] == "remote"
    city = search["place"].split(",")[0]
    query = f"{search['role']} {'remote' if remote else ' '.join(search['work'])} vacancies {search['place']}"
    time.sleep(1)
    blocked = MODE == "blocked" and number == 1
    if blocked:
        web_call({"type": "other"})
    elif MODE == "silent":
        web_call({"type": "lookup"})
    else:
        web_call({"type": "search", "query": query})
    time.sleep(1)
    vacancies = [] if blocked else [judge(vacancy, remote, POLICY_HASH) for vacancy in results(search["role"], city, remote)]
    saved_total += sum(vacancy["decision"] == "saved" for vacancy in vacancies)
    reply, error = tool("record_web_search", search_id=search["search_id"], query=query, outcome="blocked" if blocked else "results", vacancies=vacancies)
    if reply is None:
        print(error, file=sys.stderr)
        break
    number, search = number + 1, reply["next_search"]

emit({"type": "turn.completed", "usage": {"input_tokens": 0, "cached_input_tokens": 0, "output_tokens": 0}})
with open(sys.argv[sys.argv.index("--output-last-message") + 1], "w", encoding="utf-8") as handle:
    json.dump({
        "status": "succeeded", "summary": f"Saved {saved_total} new roles." if saved_total else "Nothing new fits today.",
        "details": "{}", "artifacts": [], "checkpoint": "null", "retryable": False,
    }, handle)
