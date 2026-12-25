# Worker protocol v1

This document defines the stable HTTP boundary between one Job Seeker deployment and its workers. JSON field names at the boundary use camel case inside task payloads, including `candidateId`. Internal Python code may use snake case.

## Credentials and authority

Four credential roles remain separate:

| Credential | Accepted at | Authority |
| --- | --- | --- |
| Worker credential | `/api/worker/tasks/claim` | Claim work registered for one executor and its requested compatible kinds. It is reusable and never enters model context. |
| Attempt capability (`claim_token`) | One task's renew/progress/fail/complete routes and `/api/worker/mcp` | Operate only the current task, attempt, worker, and unexpired lease. Replaced or expired tokens cannot write. |
| Scheduler credential | `/api/worker/schedule/tick` | Evaluate the configured schedule and enqueue due work, and plan the day's LinkedIn reading (the response's `linkedin` is `{state, created}`, with `state` one of `off`, `not_connected`, `planned` or `queued`). It cannot claim or execute tasks. |
| Owner MCP credential | `/api/mcp` | Interactive owner operations. New installations use `OWNER_MCP_TOKEN`; `HERMES_API_TOKEN` is a migration alias. It is never a worker, scheduler, or attempt token. |

Use `Authorization: Bearer <token>`. Tokens may be supplied to the portable worker directly or through a protected `*_FILE`. Redirects are refused so credentials are not replayed to another URL. Non-loopback application URLs require HTTPS.

## Claim

`POST /api/worker/tasks/claim`

```json
{"kinds":["question","linkedin_evaluate"]}
```

`kinds` is optional. When present it must be a nonempty subset of `search`, `question`, `linkedin_evaluate`, `cv_tailor`, `search_review`, and `linkedin_signin`. An app older than a kind rejects a whole claim that names it, so upgrade the app and run its migrations before upgrading workers, whose default kind lists now include `cv_tailor` (and, for Codex, `search_review`). The app also filters by the executor bound to the worker credential. A worker that sends an explicit list without `cv_tailor` never receives CV tailoring; those requests wait for a worker that does. `search_review` is opt-in: a claim receives it only when `kinds` names it, so a worker package older than that kind never claims it. Omitting `kinds` claims every other kind except `linkedin_signin`.

`linkedin_signin` is handed only to a claim that names it; a worker that sends no list never receives one. Such a claim receives an open sign-in session before any other queued work, and also while the app has paused the worker for its model provider, because a sign-in uses no model. A sign-in request that no worker opened within its window is cancelled at the next claim.

A claimed `search` whose sources include `linkedin` reflects the owner's LinkedIn connection at claim time. Browser receipts are always verified at claim and at an owner Retry; the LinkedIn spend ceiling holds a task only at a claim that admits LinkedIn (one read of the connection decides both), so a signed-out retry still runs its public sources. The sources the search asked for are kept in `requestedSources`, and every claim (including a retry) starts from them. While connected, the payload gains `linkedinAccount`: `expectedName`, the account name saved at sign-in, which every LinkedIn page must show, and `connectedAt`, which identifies that connection. A claim that admits LinkedIn also carries `linkedinPace`: `maxResultPages`, `maxJobPages`, `maxSeconds` and `deadlineAt`, this reading's allowance under the app's reading rules (see [LinkedIn reading rules](#linkedin-reading-rules)). `deadlineAt` is an ISO 8601 UTC time, the grant time plus `maxSeconds`: the moment the reading must have ended. Otherwise LinkedIn is removed from `sources` (and `execution.sources`), and `linkedinSkipped` says why: `not_connected` or `signed_out`, or a reading rule: `busy` (another reading is running), `resting` (with `linkedinSkippedDetail` `{until, cause}`, `cause` one of `check`, `signed_out`, `refused`), `daily_done`, `read_recently` (with `linkedinSkippedDetail` `{hours}`), `outside_hours`, `month_spent` (the month's LinkedIn budget is used up), `plan_changed` (a reading the app planned that is no longer due when it is claimed) or `source_off` (LinkedIn is no longer one of the installation's search sources; this is checked at every claim, so it also covers a search queued or retried from before). A search left with no source is cancelled with that reason and opens no browser; the cancelled task keeps `linkedinSkipped` and `requestedSources` in its payload (its `sources` unchanged), so Activity's search list says why and a Retry reads LinkedIn once it is connected. An owner Retry removes `linkedinSkipped` from the payload (keeping `requestedSources` and the browser spend), so a search queued again shows no reason until its next claim decides. The direct model API runs public search only: its worker refuses any `sources` list other than `public` alone, which fails the task without a retry and before any model call. The app applies the same rule where it gives a search to an assistant. Operator → Setup refuses the API as search assistant while Watchlist sites or LinkedIn is on, a new search is not queued for it with those sources, the retry of a failed request that predates tasks queues nothing for it with those sources or with no source at all (the request stays failed and says what to change), and Operator → Tasks offers it for a queued search only when both `sources` and `requestedSources` are `public` alone (every claim starts from `requestedSources`, so a search that lost LinkedIn while signed out gets it back). A claim does not apply the rule. A search that reaches the API another way (one queued before this rule, or an owner Retry of one) is still handed to its worker, which refuses it unless the `sources` it receives are `public` alone.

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

With `waiting_for_user: true`, a worker may add `"pause_worker": "usage_limit"` or `"pause_worker": "login_required"` when its own provider access is exhausted or signed out, so every later task would fail the same way. In the same transaction the app holds the task and pauses that worker: later claims by the same worker credential return no task, and queued work keeps its executor and waits. The owner resumes the worker from **Operator → Tasks** or the owner MCP `resume_agent_worker` tool, then retries the held task. For a `usage_limit` pause only, **Resume** on Activity's status row lifts every usage-limit pause and requeues each eligible held task in one transaction; a held task the retry rules refuse (for example unconfirmed LinkedIn browser usage) stays on hold for review in **Operator → Tasks**. `pause_worker` without `waiting_for_user` is rejected. Other workers are unaffected. Terminal calls are not automatically replayed after an ambiguous network failure; the worker first reads durable state or leaves the attempt for lease recovery.

LinkedIn browser recovery has separate bounds: 60 and 300 second no-progress delays, at most three consecutive no-progress failures, and at most 20 sessions in one task failure-recovery history. A LinkedIn reading that stops at its allowance queues no continuation child: the app records `next_sitting` and the next reading carries on from the saved position. A search with LinkedIn as its only source is never retried automatically after a failure; it fails once and the next planned reading carries on. Spend is still checked against the task's ceiling (`browserBudgetsUsd` in the payload, otherwise $2 for either phase).

## Task MCP

`GET|POST /api/worker/mcp` accepts only the current attempt capability. Every tool call includes `task_id` and `attempt`. The server rechecks running status, worker, attempt, token, and lease. Core tools are:

- `get_task_context` and `get_task_context_section` for versioned policy, request, CV, evidence, and checkpoint context. A context past the size limit comes back as a manifest (`context_mode: "sectioned"`) that lists its sections and still carries `settings`, `effectivePolicy`, `policyHash` and `instructions`, which the LinkedIn collector reads before any section;
- `verify_public_source` then `save_job` for a direct public employer/ATS vacancy;
- LinkedIn lookup, ingest, scan-page, detail, and stop receipts for the deterministic connector;
- `complete_linkedin_evaluation` for one policy-fenced stored snapshot decision;
- `save_cv_tailoring` for a `cv_tailor` task's proposal;
- `submit_search_review_questions` and `submit_search_review_proposal` for a `search_review` task (see below);
- `record_watchlist_site` and `record_watchlist_decisions` for a search with Watchlist sites;
- `open_linkedin_signin` and `finish_linkedin_signin` for a `linkedin_signin` session.

### Watchlist sites

A search with the `watchlist` source gets a `watchlist` context section: `roles_to_screen` (at most 80 undecided roles still listed at their site's latest good check, oldest first, each with `role_id`, site, title, place and link), `roles_waiting_for_later_searches`, `sites_to_read` (sites the app marked for the assistant) and `prepared` (false until the worker step has finished). The model reads each site in `sites_to_read` directly and reports it once with `record_watchlist_site`: outcome `checked` with up to 300 roles it saw (title, link, place) and a one-sentence note, or `failed` with a short reason. The reply names the roles that are new to the site. The model screens roles by title and place first, saves those that fit through `verify_public_source` and `save_job` (the search's maximum new jobs applies), and records each decision with `record_watchlist_decisions`: `saved` with the job ID `save_job` returned for that role, which must carry the role's own vacancy link or, when `save_job` returned it to this search, the role's own title; or `not_fit` with a short reason. A role that is already decided keeps its first decision; undecided roles wait for the next search. A role whose vacancy link is already a saved job is linked to it by the app, so a role on two sources is saved once; roles the assistant reported without a link are never linked that way.

The app derives each site's outcome. When a search completes, finally fails, is cancelled or loses its final lease, a frozen site with no check from it is recorded as `not_checked` (or `deferred` when there was no room for it), and a completed search's result gets an app-derived `watchlist_coverage` (due, full lists read, lists read in part, read by the assistant, failed, not checked, waiting for the next search, new roles, saved, not fit, still to look at). A retried search tries again the sites whose earlier attempt failed or did not reach them. Only full-list sites are read completely; a site the assistant read may miss roles. `verify_public_source` and `save_job` accept a search with the `watchlist` source as they do with `public`. Ashby job pages are drawn in the browser, so for an Ashby job page the server inspects the posting in the page's own data block from the same direct fetch; only a listed posting (`isListed: true`) with no deadline, or one not passed, is inspected, with an apply signal the server adds. A posting the data block identifies as closed, or whose data does not say whether it is open, is refused before that inspection, whatever its description says about applying.

### LinkedIn sign-in sessions

**Connect LinkedIn** in Settings queues a `linkedin_signin` task for the search executor, with `maxAttempts` 1 and a payload of `windowSeconds` (30 minutes unless the app sets `COMPASS_LINKEDIN_SIGNIN_MINUTES`) and `mode` (`connect`, or `switch` when an account is already connected). One session is current at a time.

The worker opens LinkedIn's sign-in page in its configured hosted browser, created with resizing allowed, and calls `open_linkedin_signin` once with `live_url`: the provider's HTTPS live view with `fit=1`. The app accepts only the provider's live-view host on the default port, stores the link on its connection record, starts the window and returns `expires_at` and `window_seconds`. A second open is refused, so the window cannot be extended, and so is an open after the request's own deadline. The worker starts its window clock before it sends the link, so its deadline is never later than the app's. Both sign-in tools recheck the lease with database time after taking their locks, and return only fixed error messages, never a storage error that could quote the link. It shows the link only on the owner's Settings card, and only while the task holds a live lease and the window is open. The link is a credential: it is never returned by another tool, written to a checkpoint, result, Activity, the Timeline or an outbox event, or logged, and it is erased when the session ends in any way (finish, cancel, failure, lease expiry or window end).

The worker probes the page. A phone-sized live view can hide the account name, so once LinkedIn has left its sign-in pages the worker reads a desktop-sized LinkedIn Jobs page. With exactly one visible account it stops the browser and confirms the stop, then calls `finish_linkedin_signin` with `outcome: "connected"`, `account_name` and `connection`: the two-letter country of the home-type connection the provider confirmed for this sign-in, or the word `local` for a local browser, which runs on a computer its operator declared to be on the user's home connection. The worker takes it from the session's own confirmed connection record and makes none up: a session that confirmed neither reports `failed`, and nothing is saved. The app refuses a `connected` finish without it (HTTP 400) and stores it with the connection; a connection without one, made before readings were paced, is treated as signed out everywhere (claims skip LinkedIn with `signed_out`, the planner plans nothing, Home asks the owner to sign in again). In `switch` mode the worker first records, before showing the link, which account the profile already holds; it accepts that same account only after LinkedIn has shown its own sign-in page (a check or restriction notice on a signed-in page does not count). A worker with a local browser has no live view and no link: it reads the signed-in account once and honours the app's verdict. The app records a `connected` finish that arrives more than two minutes after an opened window (or after the request deadline, for a local browser that opens none) as `expired` (returned as `outcome`), and nothing is saved. When the window closes first the worker stops the browser and reports `outcome: "expired"`; on an error, `failed`. It then completes the task; a completion without a recorded outcome is recorded as a failed sign-in. The window length is the one fixed when the session was requested. Owner Cancel names the session it cancels and cancels the task; the worker sees the lost lease, stops the browser and reports nothing. If the provider does not confirm an allocation or a stop, the worker never attests cleanup: it holds the task as waiting for the owner with the provider's browser ID (when known) in its checkpoint, and the link is erased.

At claim the app records how long the session's browser can run at most (the window plus four minutes from the claim). No new session starts before then unless the worker reported the browser stopped through `finish_linkedin_signin`. Cancelling the task (from the Settings card or Operator → Tasks) shortens it to three minutes while the worker still holds a live lease (one 120-second lease plus the provider's 35-second request timeout, so the cancelled worker can no longer sweep or allocate); a lost lease and an unconfirmed stop keep it. That shortening is for a new sign-in only, whose worker sweeps what the cancelled one left. A reading sweeps nothing, so it is kept out for the whole time recorded at the claim (`signin_browser_until`), which only `finish_linkedin_signin` clears: a worker with a live lease at the Cancel may have died right after it. Concurrent starts are serialized. Independently of the app, the worker reads every page of the provider's running browsers before allocating one for a sign-in (twice, and the two reads must agree), and stops (and confirms stopped) any earlier sign-in browser on the same profile, matched by the provider's `profileId` or the `profile` tag the worker sets in each sign-in browser's metadata; a sign-in browser naming neither holds the task. If the list cannot be read completely or a stop is not confirmed, it allocates nothing and holds the task, keeping the app's deadline. A worker checks its own authority before sweeping, before each stop and before allocating, so a cancelled worker neither stops a newer session's browser nor starts one. It sweeps and allocates only within 60 seconds of the claim, by the task's `startedAt` against its wall clock (which counts time the computer slept) and by its monotonic clock, so the app's deadline (window plus four minutes from the claim) bounds every browser it can start. A live earlier sign-in browser it may no longer stop leaves the cleanup unconfirmed. Not covered: the provider documents no bound on when an allocation whose response was lost becomes visible in its list. A list whose total or entries change while it is read is read again, at most three times.

The app ends a session on its first observation of a quiet worker (a running task whose lease expired), a request no worker opened before its deadline, or an open window more than two minutes past its end. Owner Cancel and this settlement lock the task row before the connection row, the order the task tools use.

### LinkedIn connection and coverage

A `record_linkedin_scan_stop` with reason `authentication_required` (no signed-in account, a check, or a different account) marks the connection Signed out in the same transaction and emits a `linkedin_signed_out` outbox event, but only when the connection is still the one the search was admitted with (`linkedinAccount.connectedAt`). A worker that cannot plan its scan (no target roles or places) reports a configuration problem rather than a sign-out; when its tracks already exist it records `configuration_required`. Both reasons block settlement and continuation, like `browser_unavailable`. `source_backoff` is the stop a worker records when LinkedIn refused a page, slowed down or answered with errors; a worker that meets an app without that reason still completes with its result.

For both reasons the worker calls `record_linkedin_scan_stop` the moment it sees the trouble, before it closes the browser, and names the kind in the optional `trouble`: `challenge`, `different_account` or `signed_out` with `authentication_required`; `refused`, `slow` or `errors` with `source_backoff` (any other pairing is rejected). The app marks the reading's row at once, and a refusal starts its rest at once. The first trouble recorded for a reading stands: nothing the worker reports afterwards, and nothing that goes wrong while the browser closes, replaces it. A stop that names no kind counts as the worse one: a check for `authentication_required`, a refusal for `source_backoff`; that kind is written on the row at once. The mark is one conditional update, so a repeated call, or a second kind of trouble for the same reading, marks nothing and starts no second rest (an `authentication_required` call still signs the connection out). The call is accepted after the reading's row has closed too, so trouble seen as the browser closed still counts. The final report is the fallback for a call that never arrived: when the `pace` in a result, a progress checkpoint, a failure or a wait names a sign-in stop, the app signs the connection out exactly as the call would have (same `connectedAt` check, same event and notification), and a `refused` back-off named there starts the rest. An app from before this argument ignores it.

A new daily (`fresh`) run looks back to the start of the most recent finished read of the same scope and plan in the last 30 days, from one day to 30 days, and reports it as `lookback_seconds_at_start`. A finished read is a run whose every lane was read to its end or to the provider's cap, without a sign-in, configuration or browser stop; pending descriptions do not count against it. With none in the last 30 days the run looks back to when the first pass began (so an early look covers what was posted since then), again at most 30 days. A previous run whose listing is unfinished resumes its frontier, except one stopped by `authentication_required`: after a sign-out every lane starts again with the catch-up window, and that run's pending details stay in the compatible backlog. A previous run whose listing was read to its end is not resumed; a new listing starts.

The first pass (`backfill`) looks back `COMPASS_LINKEDIN_FIRST_PASS_DAYS` (14 unless the app sets another, 1 to 30) and usually takes several readings. Each track's scan state carries `actionable`: whether a later reading could still do anything for it (a lane neither read to its end nor stopped for good by `source_cap` or `pagination_unverified`, or a description still pending). A `fresh` run needs a first pass to exist (409 otherwise) but no longer needs it settled: while the first pass is unsettled and still actionable, a `fresh` run is an early look (`mode` `early_look`), and coverage stays in phase `bootstrap_30d` until a `fresh` run in mode `daily_1d` exists. A first pass that is unsettled with nothing actionable left is over: its gaps stay in its state, and the next `fresh` run is a daily read (`daily_1d`). Coverage is `complete` only when every track the task read is: an early look that left result pages or descriptions unread keeps a task incomplete even when its first pass finished. Pending and backlog job IDs are handed out newest first. A role the owner's rules turned down is offered for another read only when the policy changes, not after a number of days.

### LinkedIn reading rules

The app decides when LinkedIn may be read and how much (`src/lib/linkedin-pacing.ts`; settings and defaults in [Browser connector](agents.md#browser-connector)). The decision is made in the claim's transaction, under one advisory lock, in this order: a reading the app planned must still be due (`plan_changed` otherwise: its schedule is off, LinkedIn is no longer a source, the local day is not a search day, or its time passed more than two hours ago); LinkedIn must be one of the search sources (`source_off`); the connection must be readable; one reading at a time; no reading during a rest; the calendar month's recorded cost against `COMPASS_LINKEDIN_MONTHLY_USD` (`month_spent`); the day's allowance in the owner's timezone; the gap since the last reading; and, for a reading the app planned itself, the owner's waking hours. A claim that admits LinkedIn opens a row in `linkedin_read_sessions` with the allowance it sent, and that row closes when the task completes, fails, waits, is cancelled or loses its lease. A row that closed without numbers counts as its whole allowance and ends the day's reading. A row whose worker did not confirm that its browser stopped (`browserClosed` is not `true` in its record, or there is no record) keeps the profile in use until the reading's time plus six minutes has passed, whatever numbers it has. The clock is read after the lock is held, so the grant time, `deadlineAt` and the row's start are one moment.

Every transaction that decides, starts or ends a reading or finishes a sign-in takes that advisory lock, always in the same order: a task row first (when it locks one), then the search settings row and the task's scan runs (completing or failing a search and `record_linkedin_scan_stop` lock those), then the lock, then the `linkedin_read_sessions` rows and the connection row. A claim that finds an expired search or sign-in takes the lock before it ends them. No transaction asks for the lock after it has written a reading row or the connection row, and none locks the settings row or a scan run while it holds the lock.

A sign-in and a reading share one browser profile and the same advisory lock. A `linkedin_signin` task is not handed out while a reading is running or its browser may still be closing, and a search claimed while a sign-in is queued, running or still closing gets `linkedinSkipped: "busy"`.

The planned reading is a `search` task with `sources: ["linkedin"]`, `payload.linkedinSitting: true`, its own scope key and `payload.linkedinScopeKey`, the scope its LinkedIn scan uses (a worker reads the scan scope as `payload.linkedinScopeKey ?? payload.scopeKey`). The scheduler tick queues it at most 20 minutes before a start time drawn at random inside the waking hours, with `available_at` set to that time, and only when the reading rules allow a reading at that time: while another reading runs it queues nothing and keeps the time, and a time the rules refuse is drawn again once. The scheduled search itself no longer includes LinkedIn. A planned reading waiting for its time does not count as a search in progress for **Search now**.

The worker reads at most its allowance (never more than 15 result pages, 30 job pages or 45 minutes). The reading ends at `deadlineAt`, the moment the app fixed when it granted the reading. The worker counts `maxSeconds` from the moment it received the claim, on its own clock, and also stops at `deadlineAt` when the app sent one, whichever comes first; a `deadlineAt` it cannot read leaves only `maxSeconds`. Each browser command is given the time left and stops there, and a reading that reaches the end ends as `time_allowance` with what it read. The reader stops acting on the page 20 seconds before the end. Those seconds are kept for asking the reader once more what it saw, closing its tab and confirming that it closed. A hosted browser's stop is requested after that and may be confirmed after the deadline (three provider requests of at most 35 seconds each).

Before the browser closes, in every ending, the worker asks the reader once what it saw since its last answer. A refusal, a sign-in page or a check reported there is treated as trouble seen while reading: it becomes the reading's first trouble if there was none, is sent at once with `record_linkedin_scan_stop` and `trouble` while the browser is still open, and is counted in the record. `finalCheck` in the record says how that question ended: `not_needed` (no browser was started), `clear`, `trouble`, `reader_gone` (the reader had already ended) or `unanswered`; the app keeps the word. A reader told to end (SIGTERM, SIGINT or SIGHUP) sends no further input to the page beyond one event already on its way, refuses every later command except the last question and closing, and closes its own tab. Left alone, it closes the tab itself after 20 seconds. The worker sends that signal whenever it stops waiting for a command: when it is stopped, loses its lease or reaches the deadline. Once a page of a reading is a sign-in page or a check, or does not show whose account it is, the reader likewise does nothing more in that session, and every later command answers with that trouble. What cannot reach the app is counted against the reading, not for it: a worker that lost its lease, or whose stop calls and final call all failed, sends nothing, and a reading that ends without a report counts as its whole allowance, an unknown cost and a browser not confirmed closed.

While the first pass is unfinished, the early look for new roles takes at most half the result pages, half the job pages and half the time the reading has left; the first pass then opens one result page before any roles left over from earlier readings. `status`, `resume_required`, `left` and the record's `stopReason` are derived from every track the reading read, the early look included.

A job opened twice (a click from the list that did not show it, then its own address) counts as two job pages. The worker returns its record as `pace` in the result (`result.pace` for a LinkedIn-only task, `result.linkedin_collection.pace` for a mixed search, or `checkpoint.linkedin_collection_result.pace`). The app keeps only the known numeric fields of schema version 1 and drops everything else, so the stored record holds no page content, address or account name. It does this to every copy it stores: a `pace` in a progress checkpoint, a result, a failure or a wait is replaced by the reduced record before it is saved, with three fields the app adds itself: `attempt` (the task attempt that reported it), and `trafficMb` and `costUsd` from the stopped browser's `browser_usage` beside it (null until the provider confirmed the stop). The record says with two booleans whether the reading started a browser (`browserOpened`) and whether the worker confirmed that it stopped (`browserClosed`). The cost is zero only when `browserOpened` is `false` or `connection.mode` is `local`; otherwise it is known only from a `browser_usage` whose `status` is `stopped`, and is null (counted as $0.50 of the month) without one. `stopReason` is one of `finished`, `page_allowance`, `job_allowance`, `time_allowance`, `source_backoff`, `authentication_required`, `connection_refused`, `configuration_required`, `browser_unavailable`, `app_api_error`, `worker_error`, `cancelled`, `lease_expired` or `not_reported` (any other word is stored as `not_reported`). `stopReason` and `trouble` are stored as a pair that fits: `authentication_required` with `challenge`, `different_account` or `signed_out`; `source_backoff` with `refused`, `slow` or `errors`; any other stop with no trouble. `trouble` must be a string. A stop without a fitting trouble takes the worst of its kind (`challenge`, `refused`), and a trouble named beside another stop turns the stop into its kind. A completion replayed with the same result still matches. A record stamped with another attempt is never taken for the current attempt's reading: the claim that hands a task out again removes the earlier attempt's `pace` from the checkpoint, and a `pace` that arrives already stamped for a different attempt is dropped, not stamped again. The row keeps the megabytes and cost in `traffic_mb` and `cost_usd`; a reading whose cost never arrived counts as $0.50 towards the month. A `source_backoff` with trouble `refused` starts the refusal rest (at the stop call, or when the row closes if no stop call arrived); `authentication_required` leaves the connection signed out, and the rest for it starts when the owner signs in again.

### CV tailoring

**Tailor my CV** on a role queues a `cv_tailor` task with the executor assigned to searches and questions. Its request has purpose `cv_tailoring`; the role, Home's failed row and Retry read that request. The payload names `jobId` and `cvVariantId`: the role's Best CV, or the first CV by name when the role names none. Its context holds only that role (`related_jobs`) and that one CV (`cvs`); other CVs, strategy and feedback are left out.

`save_cv_tailoring` takes `summary_md`, `changes` (each `id`, `section`, `current`, `proposed`, `rationale`; at most 20) and, when there are no changes, a `reason` that completes "found nothing to change: …". The server refuses a change whose `current` wording is not found exactly once in the CV, or that overlaps another change. On success it copies the CV into the proposal in the same transaction. Accepted wording is applied to that copy, never to the CV variant, and the copy stays out of CV tabs, `list_cv_variants`, Best CV and evaluation context. Once a request has a saved result, any later save (identical content, or a later attempt after the worker stopped) returns `already_saved` and keeps the first result; a `note` says when the content differed. The worker should then complete the task. The save also answers the request in the same transaction, and later task failures, cancellations or lease expiries leave that request answered. A completion without a saved result counts as a failed attempt and is retried; the request's `responseMd` and `payload.outcome` (`proposed` or `no_changes`) come from the server-recorded result, not the worker's summary.

Requests from the earlier button ran as ordinary questions. Migration 0021 gives them purpose `cv_tailoring` and marks any still waiting or running as failed, so the owner can retry them as tailoring or dismiss them.

Large contexts return a section manifest. A client must fetch every applicable JSON chunk with the same `context_version`; a version conflict requires reloading from the start.

The backend checks live policy hash, source permission, minimum score, company/work-mode rules, current public-source receipts, and fuller LinkedIn source facts. Some semantic public gates still rely on the model's evidence attestation. A schema-valid response is not proof of correct eligibility.

## Search review tasks

A `search_review` task (DEV-127) runs a career-advisor review of the owner's search settings in two phases, each its own task on the executor for searches and questions. The payload names `reviewId` and `phase` (`questions` or `proposal`). The context's `request` section holds the review (the owner's optional note; in the proposal phase also the questions and answers, and the list of changeable settings), and `related_jobs` holds the owner's recent job decisions with feedback reasons. A role a posting check moved to Closed (its posting had closed, or was not seen open for 30 days and may still be open) is no decision of the owner's: it is left out unless the owner had shortlisted it or saved it for later, and is then listed with that earlier status, its time and `postingClosed: true`. CVs, strategy, learning and settings arrive as for a question.

- In the questions phase the task calls `submit_search_review_questions` once with 3 to 8 questions, each with 2 to 8 tap options.
- In the proposal phase it calls `submit_search_review_proposal` with `settings_fingerprint` (the context's `request.settingsFingerprint`) and zero or more changes. Each change names one Search or Where field, its complete new value and a one-line reason. The server refuses the call with 409 when the Search or Where settings changed after the context was loaded, so a hand edit made meanwhile is never overwritten; the worker reloads the context and drafts again. It validates values with the Settings normalisers and limits, applies the Where rules when a Where field changes, drops values equal to the current setting, and records the fingerprint. An office place in `locations` that comes without `radiusKm` keeps the distance it has now, or gets 30 km when it is new, rather than 0 km. `remoteSearchLocations` cannot be emptied: with no place listed, remote search uses the office locations, so the proposal names the places to use and the owner's card shows the places in use now. A list that names the places already in use is dropped as unchanged, unless the same proposal changes the office locations so that they would no longer give those places; then the list is kept as a change of its own, and accepting it keeps remote search there.

Both tools check the lease again on the database clock after taking the review and settings row locks, and save nothing (403) for an attempt whose lease ran out while it waited.

Neither tool changes settings. Completion is refused with 409 until the phase's output is stored. The stored result is a server-written count plus the adapter's `worker_run` record, and worker-supplied failure, waiting and progress text is reduced to a fixed category (the Codex adapter's own messages keep theirs, such as timed out, could not start or worker needs an update), so CV text or answers repeated by the model never reach task records or events. A review task's `external_ref` progress field is ignored. A review that was dismissed or moved past the task's phase refuses that task's context and Retry.

Applying or undoing a review writes settings exactly as a hand edit does, including the existing `settings_updated` event with the full settings snapshot. Accepted values, which may restate the owner's answers (for example in the additional preferences note), therefore enter that event stream like any hand-typed setting. This is a deliberate exception to keeping review text out of records: the settings are the owner's own, and the owner MCP already returns them. The owner's forms post their fields and stay disabled until the page script runs, so a note or answers never enter an address or access log; an unexpected failure of an owner action is logged by action name and error code only, because a database error's message quotes the query's parameters. Applying, Undo, Retry and Dismiss are signed-in owner actions; Apply goes through the same settings writer as a hand edit and is refused when the Search or Where settings changed after the proposal was recorded. Roles already waiting keep their state; new settings apply from the next search.

The Codex adapter runs this kind with the question model profile, no web search and no browser. Reviews currently run on Codex only: the app starts a review, queues its proposal and accepts a reassignment only for the Codex executor, because the Hermes and direct API adapters are not proven for it and do not claim it by default. A worker attempt recovered after its phase's output was saved receives only `task`, `request` (`outputSaved: true`), `serverNowUtc` and a one-line instruction, with no settings, CVs, strategy, feedback, note or answers, and completes without drafting again. A review closed otherwise is refused before any of that is read. A completion replay must repeat the original request exactly; the comparison uses a digest of that request because the stored result is server-written.

## Worker contact and assistant status

The app records the most recent authenticated contact timestamp per `worker_id` across authenticated worker endpoints (`/api/worker/tasks/claim`, `/api/worker/tasks/{task_id}`, `/api/worker/tasks/{task_id}/{renew,progress,complete,fail}`, `/api/worker/mcp`, and `/api/worker/health` with a worker credential), throttled to at most about once per minute. Contact recording is best-effort, bounded by a short timeout, and runs in its own short transaction outside task claim/update transactions so contact-storage failures or lock contention never fail or block worker operations or `/api/worker/health`. No new worker endpoint, payload field, or worker-package change is required.

Home and Activity derive assistant availability from these contact timestamps alongside configured executors, active pauses, running leases, and scheduled-search occurrences:

- Every configured executor must have at least one usable worker before the assistant is reported as ready; if one configured executor has a connected worker while another lacks any registered worker, the status names the missing executor rather than reporting ready.
- Offline and paused availability are evaluated per configured executor: an executor is reported as offline only when none of its registered workers has contacted the app in the last 15 minutes, and as paused only when it has no usable unpaused online worker. A paused worker that continues polling remains paused rather than offline.
- A running task whose lease has already expired is presented read-only as interrupted (and its linked request as waiting) until `expireLeases` recovers it on the next claim. A search review in that state says its assistant stopped responding instead of showing it at work.
- A scheduled search is reported as missed once an hour has passed after its due time without a matching `agent_schedule_occurrences` row or a subsequent successful search; offline takes precedence over a missed search.

## Notifications

Completion, a proposal saved with `save_cv_tailoring`, final failure, waiting for a person, a worker pause and a LinkedIn sign-out recorded by `record_linkedin_scan_stop` can each cause the app to send the owner a phone notification after its transaction commits. Each is keyed to the task and attempt (the sign-out to its own time, once per connection), so a replayed or retried call never repeats a message. Workers take no part: nothing in this protocol changes, and a worker must not try to notify the owner itself.

## Saved-posting re-checks

When a search is queued (Search now, the owner MCP `request_search` tool, or a scheduler tick that creates a search), the app re-checks saved postings after sending its response. The new search task is held (its `available_at` is up to 60 seconds ahead) and released once the check and any overlapping run's in-flight checks have settled, within about 52 seconds of the request that queued it, so a worker claims it only once the list is checked; if the check never finishes, the search starts when the hold expires. Only a never-attempted task is released early, so retry backoff is kept, and retried searches are not held. Workers and models take no part, and no endpoint, payload field or worker-package change is involved. The check:

- covers roles to review, saved for later and shortlisted, at most once per calendar day each in the workspace time zone; applied and later stages are never checked;
- fetches each posting with the same pinned, public-only HTTPS fetch as `verify_public_source`, six at a time, starting no fetch after about 35 seconds so it ends inside a 60-second limit; roles left over are checked by the next search;
- skips LinkedIn postings (`source = 'linkedin'` or a linkedin.com URL), which need the hosted browser;
- decides from one fetch. A page showing the role's title (named entities decoded, any script) is seen open, unless it is itself a sign-in or challenge page (unknown) or carries a closure notice: closed when the page offers no way to apply (an Apply link, button, apply URL or upload form; not wording such as "you can no longer apply"), unknown when it does. A closure notice counts only when it names the saved role or is a bare notice, not an entry about another role, and never inside an `<aside>` or after a "Similar / Related / Other roles" heading. Without the title, a posting is closed only on HTTP 404 or 410 (whatever the body), a closure notice, or a same-host redirect to a careers listing (at least three links to individual vacancies carrying a numeric ID of five or more digits, or a listing heading such as "Open positions", in the main content; not site navigation, team or category pages, or a country or language picker; a listing that uses only word slugs stays unknown). A closure notice is a short block of its own that states it, not a question or a condition such as "Is this posting closed?" or "When a job is closed, we will email you". Anything else, including refusals, challenge, consent and sign-in pages, language or country pickers, empty app shells, errors and redirects to another host, records an unknown result and leaves the role. An Ashby job page (`jobs.ashbyhq.com/<board>/<id>`) shows no text until its script runs, so the posting in its `window.__appData` block is judged instead, by the rule that let the role be saved: listed (`isListed: true`) with no deadline or one not passed, and still carrying the role's title, is seen open; explicitly unlisted (`isListed: false`) or past a dated deadline is closed; a posting that omits `isListed` or carries a deadline that is not a date is unknown and leaves the role. A deadline is read only as a date (`2026-12-31`, lasting through that day) or a timestamp with its zone (`2026-12-31T17:00:00Z`), and only when that day and time exist: `2026-02-30`, `"0"` or a timestamp without a zone is not a date; a page without the posting its address names falls back to the rules above;
- claims each role with `posting_check_claimed_at` (expiring after two minutes) and writes the result and any move in one transaction, discarding it if the claim, URL or title changed meanwhile;
- moves closed roles, and roles not seen open for 30 days (counting from when they were found), to `archived` with `posting_moved_reason`, a `system` status-history row and a `posting_moved` activity entry. The 30-day rule skips roles the owner added (`source = 'manual'`) and roles whose check is still due. A run that checked or moved anything adds one `postings_checked` outbox event and activity entry with counts only.

A move counts only while it is the role's latest status change (`posting_moved_at >= status_changed_at`). Home counts roles a check moved in the past 7 days from status history, including any brought back since. When the owner MCP's `upsert_job` or `correct_job_metadata` changes a role's stored title or URL, its check result is cleared and its seen-open date restarts at that moment, in the same `UPDATE`. Pipeline shows check-moved roles under Closed. **Bring back** restores the previous status and triage state, records an owner history row and a `job_brought_back` event, and sets `posting_brought_back_at`; such roles are still checked so their pages stay current, but are never moved again.

## Compatibility

Protocol version 1 permits additive response fields. Workers ignore unknown task fields, reject unknown task kinds they did not advertise, and fail closed on missing identity, capability, lease, or required context. New required request fields, changed meanings, or removed fields require a new protocol version. Health and verification output should record the app protocol version and installed worker package version.

Public web model search is currently exploratory. It has no completeness denominator and does not advance a configured-source watermark. Watchlist sites on Greenhouse, Lever and Ashby are the only sources read as complete lists, one list per due check; other Watchlist sites are read by the assistant and may miss roles. Durable per-source cursors, overlap windows, and incremental completeness for other sources remain future work; no adapter may report them as implemented.
