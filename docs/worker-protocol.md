# Worker protocol v1

This document defines the stable HTTP boundary between one Job Seeker deployment and its workers. JSON field names at the boundary use camel case inside task payloads, including `candidateId`. Internal Python code may use snake case.

## Credentials and authority

Four credential roles remain separate:

| Credential | Accepted at | Authority |
| --- | --- | --- |
| Worker credential | `/api/worker/tasks/claim` | Claim work registered for one executor and its requested compatible kinds. It is reusable and never enters model context. |
| Attempt capability (`claim_token`) | One task's renew/progress/fail/complete routes and `/api/worker/mcp` | Operate only the current task, attempt, worker, and unexpired lease. Replaced or expired tokens cannot write. |
| Scheduler credential | `/api/worker/schedule/tick` | Evaluate the configured schedule and enqueue due work. It cannot claim or execute tasks. |
| Owner MCP credential | `/api/mcp` | Interactive owner operations. New installations use `OWNER_MCP_TOKEN`; `HERMES_API_TOKEN` is a migration alias. It is never a worker, scheduler, or attempt token. |

Use `Authorization: Bearer <token>`. Tokens may be supplied to the portable worker directly or through a protected `*_FILE`. Redirects are refused so credentials are not replayed to another URL. Non-loopback application URLs require HTTPS.

## Claim

`POST /api/worker/tasks/claim`

```json
{"kinds":["question","linkedin_evaluate"]}
```

`kinds` is optional. When present it must be a nonempty subset of `search`, `question`, `linkedin_evaluate`, and `cv_tailor`. An app older than CV tailoring rejects a whole claim that names `cv_tailor`, so upgrade the app and run its migrations before upgrading workers, whose default kind lists now include it. The app also filters by the executor bound to the worker credential. A worker that sends an explicit list without `cv_tailor` never receives CV tailoring; those requests wait for a worker that does.

Idle response:

```json
{"task":null}
```

A worker the app has paused receives no task until the owner resumes it. Its idle response says why:

```json
{"task":null,"worker_paused":{"reason":"usage_limit","paused_at":"2030-01-01T11:58:00.000Z"}}
```

Claim response:

```json
{
  "task": {
    "id": "opaque-task-id",
    "kind": "question",
    "executor": "api",
    "attemptCount": 1,
    "payload": {"candidateId":"candidate-01"},
    "checkpoint": {}
  },
  "claim_token": "opaque-attempt-capability",
  "lease_expires_at": "2030-01-01T12:00:00.000Z",
  "heartbeat_interval_seconds": 30
}
```

The app atomically changes one eligible queued task to running before returning the capability. An executor must not start an external runtime before this durable claim. A Hermes card is optional bookkeeping created after claim; it is not the app task or the ownership boundary.

## Watchlist sites before the model starts

`POST /api/worker/tasks/{task_id}/watchlist`

```json
{"claim_token":"opaque-attempt-capability"}
```

A `search` task whose `payload.sources` includes `watchlist` carries `payload.watchlist.dueSiteIds`: the IDs of the Watchlist sites that were due when the search was queued (a new site at once, a daily site once per local day, a weekly site seven days after its last good check; failed checks do not count; LinkedIn links are skipped; at most 40, least recently tried first). The list is frozen with the search, so a retry checks the same sites. Addresses stay in the app: the model sees a site's address only when the app hands that site to it in `sites_to_read`.

Before running the model, trusted worker code calls this operation with the attempt capability. The app itself reads the full public job list of each due site on Greenhouse, Lever or Ashby, recognised by its address or by a careers page that links to or embeds such a board, through the same guards as `verify_public_source`: HTTPS on a public DNS name, pinned addresses, same-host redirects, a deadline and a size limit. It records one check per site and every role it saw, and marks the other sites for the assistant (at most eight per search; the rest are recorded as waiting for the next search). An address that does not resolve, or that the guards refuse, is recorded as failed and never handed to the model. A check is `complete` only when every board the site links to (at most three are read) was read and every entry parsed; a partial read keeps the roles it found but is never called a full list and never retires a role. The job systems are built into `src/lib/watchlist-sources.ts`, not a setting. The model never reads those lists.

Each call stops starting new reads after about ten seconds and returns counts without addresses:

```json
{"full_list_checked":2,"partly_read":0,"failed":0,"assistant_sites":1,"deferred":0,"remaining":0}
```

The worker repeats the call while `remaining` is above zero. An app without this route answers 404; the worker logs it and continues, and the due sites end as not checked. Upgrade the app before workers, as for any new operation.

## Lease renewal and cancellation

`POST /api/worker/tasks/{task_id}/renew`

```json
{"claim_token":"opaque-attempt-capability"}
```

Success currently returns `{"lease_expires_at":"..."}`. Cancellation or replacement makes the claim invalid and renewal is rejected; additive future responses may also return a cancelled status or `cancel_requested: true`, which requires execution to stop. The worker enforces the last confirmed deadline with a monotonic clock and a five-second safety margin; a response arriving after that deadline cannot revive authority. HTTP 401, 403, 404, 409, 410, and 422 permanently cancel the local attempt. Transient renewal errors may be retried only while the last confirmed lease remains valid.

Adapters poll `control.cancelled`, terminate owned child processes, and attest cleanup through trusted adapter code. Model text cannot attest cleanup. If cleanup is unconfirmed, the worker exits nonzero and does not submit a terminal write. LinkedIn cloud sessions and Hermes native children have provider-specific positive cleanup checks.

## Progress

`POST /api/worker/tasks/{task_id}/progress`

```json
{
  "claim_token":"opaque-attempt-capability",
  "checkpoint":{"cursor":"opaque-source-cursor"},
  "external_ref":"optional-runtime-reference",
  "message":"Bounded status text"
}
```

All fields except `claim_token` are optional. Checkpoints must be JSON objects and should contain only resumable state, measured usage, and opaque identifiers. They must not contain credentials, cookies, authorization headers, or private paths. Progress writes are fenced by task, attempt, worker, lease, and token.

## Completion

`POST /api/worker/tasks/{task_id}/complete`

```json
{
  "claim_token":"opaque-attempt-capability",
  "result":{"summary":"Completed the bounded task."}
}
```

Completion is idempotent only for the same task attempt, worker, token, and byte-equivalent logical result hash. A replay with different data is rejected. The worker validates JSON finiteness, a 200 kB request-body limit, and a 100,000 UTF-16-unit summary limit before sending. A `linkedin_evaluate` task can complete only after the linked snapshot has a fresh terminal evaluation persisted through task MCP.

The Codex CLI adapter's strict model-output schema is an internal transport. Its free-form `details` and `checkpoint` fields are JSON-encoded strings so every schema object can have closed, fully required properties. Trusted adapter code decodes and validates those strings before constructing the object-valued progress, completion, or failure body defined here. The encoded strings never cross the app protocol boundary.

## Failure and waiting for a person

`POST /api/worker/tasks/{task_id}/fail`

```json
{
  "claim_token":"opaque-attempt-capability",
  "error":"Bounded safe error",
  "retryable":true,
  "waiting_for_user":false,
  "checkpoint":{}
}
```

The default policy allows three total attempts. Retryable ordinary failure and expired-lease recovery requeue immediately until the cap. `waiting_for_user: true` does not retry automatically. A human Retry action grants a new three-attempt budget.

With `waiting_for_user: true`, a worker may add `"pause_worker": "usage_limit"` or `"pause_worker": "login_required"` when its own provider access is exhausted or signed out, so every later task would fail the same way. In the same transaction the app holds the task and pauses that worker: later claims by the same worker credential return no task, and queued work keeps its executor and waits. The owner resumes the worker from **Activity → Tasks** or the owner MCP `resume_agent_worker` tool, then retries the held task. `pause_worker` without `waiting_for_user` is rejected. Other workers are unaffected. Terminal calls are not automatically replayed after an ambiguous network failure; the worker first reads durable state or leaves the attempt for lease recovery.

LinkedIn browser recovery has separate bounds: 60 and 300 second no-progress delays, at most three consecutive no-progress failures, and at most 20 sessions in one task failure-recovery history. Continuation children retain spend and progress checks. The current protocol does not claim a single count bound across every successful continuation child.

## Task MCP

`GET|POST /api/worker/mcp` accepts only the current attempt capability. Every tool call includes `task_id` and `attempt`. The server rechecks running status, worker, attempt, token, and lease. Core tools are:

- `get_task_context` and `get_task_context_section` for versioned policy, request, CV, evidence, and checkpoint context;
- `verify_public_source` then `save_job` for a direct public employer/ATS vacancy;
- LinkedIn lookup, ingest, scan-page, detail, and stop receipts for the deterministic connector;
- `complete_linkedin_evaluation` for one policy-fenced stored snapshot decision;
- `save_cv_tailoring` for a `cv_tailor` task's proposal;
- `record_watchlist_site` and `record_watchlist_decisions` for a search with Watchlist sites.

### Watchlist sites

A search with the `watchlist` source gets a `watchlist` context section: `roles_to_screen` (at most 80 undecided roles still listed at their site's latest good check, oldest first, each with `role_id`, site, title, place and link), `roles_waiting_for_later_searches`, `sites_to_read` (sites the app marked for the assistant) and `prepared` (false until the worker step has finished). The model reads each site in `sites_to_read` directly and reports it once with `record_watchlist_site`: outcome `checked` with up to 300 roles it saw (title, link, place) and a one-sentence note, or `failed` with a short reason. The reply names the roles that are new to the site. The model screens roles by title and place first, saves those that fit through `verify_public_source` and `save_job` (the search's maximum new jobs applies), and records each decision with `record_watchlist_decisions`: `saved` with the job ID `save_job` returned for that role, which must carry the role's own vacancy link or, when `save_job` returned it to this search, the role's own title; or `not_fit` with a short reason. A role that is already decided keeps its first decision; undecided roles wait for the next search. A role whose vacancy link is already a saved job is linked to it by the app, so a role on two sources is saved once; roles the assistant reported without a link are never linked that way.

The app derives each site's outcome. When a search completes, finally fails, is cancelled or loses its final lease, a frozen site with no check from it is recorded as `not_checked` (or `deferred` when there was no room for it), and a completed search's result gets an app-derived `watchlist_coverage` (due, full lists read, lists read in part, read by the assistant, failed, not checked, waiting for the next search, new roles, saved, not fit, still to look at). A retried search tries again the sites whose earlier attempt failed or did not reach them. Only full-list sites are read completely; a site the assistant read may miss roles. `verify_public_source` and `save_job` accept a search with the `watchlist` source as they do with `public`. Ashby job pages are drawn in the browser, so for an Ashby job page the server inspects the posting in the page's own data block from the same direct fetch; only a listed posting whose deadline has not passed carries an apply signal.

### CV tailoring

**Tailor my CV** on a role queues a `cv_tailor` task with the executor assigned to searches and questions. Its request has purpose `cv_tailoring`; the role, Home's failed row and Retry read that request. The payload names `jobId` and `cvVariantId`: the role's Best CV, or the first CV by name when the role names none. Its context holds only that role (`related_jobs`) and that one CV (`cvs`); other CVs, strategy and feedback are left out.

`save_cv_tailoring` takes `summary_md`, `changes` (each `id`, `section`, `current`, `proposed`, `rationale`; at most 20) and, when there are no changes, a `reason` that completes "found nothing to change: …". The server refuses a change whose `current` wording is not found exactly once in the CV, or that overlaps another change. On success it copies the CV into the proposal in the same transaction. Accepted wording is applied to that copy, never to the CV variant, and the copy stays out of CV tabs, `list_cv_variants`, Best CV and evaluation context. Once a request has a saved result, any later save (identical content, or a later attempt after the worker stopped) returns `already_saved` and keeps the first result; a `note` says when the content differed. The worker should then complete the task. The save also answers the request in the same transaction, and later task failures, cancellations or lease expiries leave that request answered. A completion without a saved result counts as a failed attempt and is retried; the request's `responseMd` and `payload.outcome` (`proposed` or `no_changes`) come from the server-recorded result, not the worker's summary.

Requests from the earlier button ran as ordinary questions. Migration 0021 gives them purpose `cv_tailoring` and marks any still waiting or running as failed, so the owner can retry them as tailoring or dismiss them.

Large contexts return a section manifest. A client must fetch every applicable JSON chunk with the same `context_version`; a version conflict requires reloading from the start.

The backend checks live policy hash, source permission, minimum score, company/work-mode rules, current public-source receipts, and fuller LinkedIn source facts. Some semantic public gates still rely on the model's evidence attestation. A schema-valid response is not proof of correct eligibility.

## Worker contact and assistant status

The app records the most recent authenticated contact timestamp per `worker_id` across authenticated worker endpoints (`/api/worker/tasks/claim`, `/api/worker/tasks/{task_id}`, `/api/worker/tasks/{task_id}/{renew,progress,complete,fail}`, `/api/worker/mcp`, and `/api/worker/health` with a worker credential), throttled to at most about once per minute. Contact recording is best-effort, bounded by a short timeout, and runs in its own short transaction outside task claim/update transactions so contact-storage failures or lock contention never fail or block worker operations or `/api/worker/health`. No new worker endpoint, payload field, or worker-package change is required.

Home and Activity derive assistant availability from these contact timestamps alongside configured executors, active pauses, running leases, and scheduled-search occurrences:

- Every configured executor must have at least one usable worker before the assistant is reported as ready; if one configured executor has a connected worker while another lacks any registered worker, the status names the missing executor rather than reporting ready.
- Offline and paused availability are evaluated per configured executor: an executor is reported as offline only when none of its registered workers has contacted the app in the last 15 minutes, and as paused only when it has no usable unpaused online worker. A paused worker that continues polling remains paused rather than offline.
- A running task whose lease has already expired is presented read-only as interrupted (and its linked request as waiting) until `expireLeases` recovers it on the next claim.
- A scheduled search is reported as missed once an hour has passed after its due time without a matching `agent_schedule_occurrences` row or a subsequent successful search; offline takes precedence over a missed search.

## Compatibility

Protocol version 1 permits additive response fields. Workers ignore unknown task fields, reject unknown task kinds they did not advertise, and fail closed on missing identity, capability, lease, or required context. New required request fields, changed meanings, or removed fields require a new protocol version. Health and verification output should record the app protocol version and installed worker package version.

Public web model search is currently exploratory. It has no completeness denominator and does not advance a configured-source watermark. Watchlist sites on Greenhouse, Lever and Ashby are the only sources read as complete lists, one list per due check; other Watchlist sites are read by the assistant and may miss roles. Durable per-source cursors, overlap windows, and incremental completeness for other sources remain future work; no adapter may report them as implemented.
