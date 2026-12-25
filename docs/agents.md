# Agent and worker adapters

Job Seeker stores tasks, claims, leases, policy, evidence, and results. An executor supplies judgment or source access after a worker has durably claimed a task. Executors do not create their own queue and do not need Hermes Kanban semantics.

The [complete hosted reference](reference-stack.md) combines these contracts into a Neon + Vercel + Hermes installation with a protected configuration renderer and runnable queue clock.

## Install the optional worker

From the repository root, create an isolated Python environment and install the package:

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install .
job-seeker-worker --help
```

For the Hermes readiness checker, use `python -m pip install '.[hermes]'`. Contributors can instead install an editable copy with `python -m pip install -e '.[test]'`.

To produce an immutable deployment artifact:

```sh
python -m pip install build 'setuptools>=77' wheel
SOURCE_DATE_EPOCH=1704067200 python -m build --wheel --no-isolation
sha256sum dist/job_seeker_worker-0.1.0-py3-none-any.whl
```

Record the digest and install that wheel on the worker host with `python -m pip install dist/job_seeker_worker-0.1.0-py3-none-any.whl`. The wheel includes the Codex prompt/schema and the optional Node CDP connector. It also installs `job-seeker-hermes-launch`, an executable entry point used when package installers do not preserve the source launcher's executable bit. [The package manifest](../ops/worker-package.manifest.json) records the release contract.

## Supported adapters

| Executor | Task kinds | External runtime | Current limitations |
| --- | --- | --- | --- |
| `api` | `question`, `cv_tailor`, `linkedin_evaluate`; optional `search` | OpenAI-compatible `/chat/completions` HTTP API | Public search requires the provider's `web_search_options` extension. It is exploratory and does not establish source-registry completeness. It does not support LinkedIn collection or screen Watchlist roles: the worker step still reads full lists, and their roles wait for a Codex or Hermes search. |
| `codex` | `question`, `cv_tailor`, `search`, `linkedin_evaluate`, `search_review`, `linkedin_signin` according to the worker registration | Codex CLI | LinkedIn is read by the worker's fixed collector, not by Codex (see [Browser connector](#browser-connector)). Validation of the local CLI is not proof that a provider task completed. |
| `hermes` | `question`, `cv_tailor`, `search`, `linkedin_evaluate`, `linkedin_signin` according to the worker registration | Hermes native Kanban CLI | Requires an operator-owned profile, reserved board, absent staging profile, and disabled gateway dispatch. The example is not a live deployment recipe for every Hermes version. |

Upgrade the app and run its migrations before upgrading workers: an older app rejects a claim that names `cv_tailor`, `search_review` or `linkedin_signin`, and the new default kind lists include them. An explicit kind list (`COMPASS_API_TASK_KINDS`, `COMPASS_CODEX_TASK_KINDS`, `COMPASS_HERMES_TASK_KINDS`, or the reference stack's `taskKinds`) must include `cv_tailor` for **Tailor my CV** to run; otherwise those requests wait. Likewise, an explicit `COMPASS_CODEX_TASK_KINDS` must include `search_review` for search reviews to run: installing the new package does not change an existing list, and a Codex worker whose list omits it never claims reviews, which then stay queued. Only Codex accepts `search_review`; the API and Hermes kind lists refuse it at startup. A worker that sends no list receives every kind except the opt-in `search_review` and `linkedin_signin`; the tailoring instructions and the `save_cv_tailoring` tool come from the app's task context, so an older worker without a list can run it too.

The app worker registration fixes the executor identity. Each worker requests only the task kinds it can execute; task kinds are a client capability filter, not a separate server-side permission boundary. For `api`, `COMPASS_API_TASK_KINDS` is also sent with claims so unsupported kinds are never requested. Configure API search tasks with `sources: ["public"]`; the API adapter refuses mixed public/LinkedIn tasks.

## Notifications

Workers never send notifications. The app decides and sends them after the durable event: a search's final completion (once its evaluations finish, or after an hour), a question's answer, a CV tailoring proposal saved with `save_cv_tailoring`, a final failure of a search, question or CV tailoring task, such a task waiting for the owner, and a worker pause. No worker endpoint, payload field or package change is involved. Owner MCP tools notify too: `answer_request`, `propose_cv_tailoring` and `record_watchlist_check`. Give `record_watchlist_check` `has_news: false` when a check found nothing new; otherwise changed, nonblank findings are sent when **Watchlist findings** is switched on.

## Direct API executor

Required environment:

```dotenv
JOB_SEEKER_APP_URL=https://jobs.example.net
COMPASS_WORKER_TOKEN_FILE=/run/secrets/job-seeker-worker
COMPASS_WORKER_EXECUTOR=api
COMPASS_API_BASE_URL=https://api.example.net/v1
COMPASS_API_KEY_FILE=/run/secrets/model-api-key
COMPASS_API_MODEL=provider-model-id
COMPASS_API_TASK_KINDS=question,cv_tailor,linkedin_evaluate
```

Optional settings are `COMPASS_API_REASONING_EFFORT`, `COMPASS_API_TIMEOUT_SECONDS`, and `COMPASS_API_STRUCTURED_OUTPUT=json_schema|json_object`. Set both `COMPASS_API_WEB_SEARCH=true` and add `search` to `COMPASS_API_TASK_KINDS` only when the selected endpoint implements the OpenAI `web_search_options` extension. A compatible JSON endpoint without that extension supports questions and evaluation, but not discovery.

The direct evaluator imports only the shared evaluation contract and validators. It does not import Hermes, read a Hermes credential store, or impersonate a Hermes executor. Model, reasoning, endpoint, and API credential are deployment settings; candidate preferences cannot select them.

## Codex executor

Set `COMPASS_CODEX_BIN` and sign the Codex CLI in with the account that should pay for the work, for example a ChatGPT subscription. The installed wheel includes the fixed prompt and output schema. The child receives the current task capability. It does not receive the reusable worker or scheduler credential.

As with Hermes, the worker wraps Codex in its search router. A search that includes LinkedIn first reads LinkedIn with the worker's fixed collector (see [Browser connector](#browser-connector)), then hands the remaining budget to Codex for public sites. That public stage gets no LinkedIn source, no LinkedIn instructions and no browser. Neither Codex nor Hermes is shown what the search first asked for: the task data in its prompt and the task context it loads name only the sources active for its run, without LinkedIn fields or an earlier attempt's LinkedIn stage when LinkedIn is not one of them, and it is told not to open LinkedIn pages or search the web for LinkedIn (guidance, not a technical block; see [the protocol](worker-protocol.md#claim)).

| Setting | Default | Purpose |
| --- | --- | --- |
| `COMPASS_CODEX_MODEL`, `COMPASS_CODEX_REASONING_EFFORT` | Codex's own default | Model and effort for every task kind |
| `COMPASS_CODEX_SEARCH_MODEL`, `COMPASS_CODEX_SEARCH_REASONING_EFFORT` | the general setting | Override for `search` |
| `COMPASS_CODEX_QUESTION_MODEL`, `COMPASS_CODEX_QUESTION_REASONING_EFFORT` | the general setting | Override for `question`, also used by `cv_tailor` and `search_review` |
| `COMPASS_CODEX_EVALUATION_MODEL`, `COMPASS_CODEX_EVALUATION_REASONING_EFFORT` | the general setting | Override for `linkedin_evaluate` |
| `COMPASS_CODEX_HOME` | inherited `CODEX_HOME` | A dedicated Codex home holding only the worker's sign-in |
| `COMPASS_CODEX_SANDBOX` | `read-only` | Codex sandbox mode |
| `COMPASS_WORKSPACE` | a new empty directory per task | Working directory given to Codex. A relative `COMPASS_CODEX_BIN`, `PATH` entry or inherited `CODEX_HOME` resolves against it when set, otherwise against the directory the worker started in |
| `COMPASS_CODEX_TASK_KINDS` | `question,search,cv_tailor,linkedin_evaluate,search_review` | Claim filter, as for the other executors. A Codex worker installed before `search_review` existed omits it and never receives reviews until it is updated |

The [24 November 2026 proof](verification-results.md#codex-on-a-chatgpt-subscription-24-november-2026) used `COMPASS_CODEX_MODEL=gpt-6.2-sol` with `COMPASS_CODEX_REASONING_EFFORT=medium` for every kind. GPT-6 Luna at low effort was faster on evaluations but misjudged one of the four fictional cases, so it is not the tested evaluation setting.

Each run is isolated from the operator's own Codex setup: user configuration and rules are ignored, sessions are not persisted, and the shell, ChatGPT connectors, plugins, hooks, memories, image tools, browser and computer control, and sub-agents are disabled. Live web search is enabled only for a search task with the public source or Watchlist sites (for sites the app cannot read as a full list). The older browser MCP settings (`COMPASS_CODEX_BROWSER_MCP_URL`, an optional token or token file, and `COMPASS_CODEX_BROWSER_MCP_ENABLED_TOOLS`) are still accepted, but searches no longer attach them: Codex never receives a search with the LinkedIn source, because the collector reads LinkedIn first.

Codex still reads `AGENTS.md` and skills from its home directory. On a host where the same account also runs personal coding agents, set `COMPASS_CODEX_HOME` to a separate directory and sign in there with `CODEX_HOME=<directory> codex login --device-auth`. Do not copy another home's `auth.json`: sign-ins refresh their tokens, and two copies can invalidate each other.

Every result or failure records a bounded run summary under `worker_run`: CLI version, model, effort, web-search mode, elapsed time, the token counts Codex reports, tool-call counts by name, the outcome, and a failure category. Raw events, prompts, error text and credentials are never stored. When Codex reports the subscription usage limit or a missing sign-in, the task waits for the owner and the app pauses this worker (see [the protocol](worker-protocol.md#failure-and-waiting-for-a-person)). The paused worker takes no new tasks, so queued Codex work waits unless another Codex worker is registered. The operator resumes the worker in **Operator → Tasks** and retries the held task. After a usage limit, the job seeker can instead press **Resume** on the status row in **Activity**, which resumes the worker and requeues the held task in one step (a held task the retry checks refuse stays on hold for the operator in **Operator → Tasks**); a missing sign-in can only be cleared from **Operator**. Other categories are retried while attempts remain (connection, rate limit, task-tool or browser startup, a failed launch) or fail with an actionable message (unsupported model, incompatible CLI).

The fixed Codex response schema is compatible with strict Structured Outputs: every object rejects extra properties and requires every declared property. Free-form `details` and `checkpoint` values cross the Codex boundary as JSON-encoded strings, then the trusted adapter parses and validates them back into an object and an object-or-null before calling the app. Artifact entries always carry all four wire fields; null optional fields are removed during that conversion. This encoding is private to the Codex adapter and does not change worker protocol v1.

## Hermes executor

Start from [the neutral profile example](../ops/hermes/profile.example.yaml) and the [setup notes](../ops/hermes/README.md). Configure the board, tenant, profile, runtime path, executable, model, provider, and reasoning effort for the operator's own installation. `compass-worker-staging` is deliberately absent. The adapter creates blocked cards under that nonexistent assignee and publishes the app execution reference before a model-dispatched card is assigned and unblocked. Compact evaluations stay staged and are executed by trusted adapter code.

Compact evaluation has no built-in model settings. Supply its model, provider, and reasoning effort as one complete `COMPASS_HERMES_EVALUATION_*` triple, or deliberately reuse a complete explicit general `COMPASS_HERMES_MODEL`/`PROVIDER`/`REASONING` triple. Without either triple, the worker excludes `linkedin_evaluate` from its Hermes claim kinds and reports that capability as disabled; question and search tasks remain available through the configured runtime profile. `COMPASS_HERMES_TASK_KINDS` can narrow the advertised claim filter further.

The offline subscribed-model benchmark also has no model grid. Every model run requires one or more explicit `--variant MODEL:EFFORT` arguments. `--validate-only` remains available without a variant and makes no model call. Run it with `python -m scripts.compass_worker.evaluation CORPUS --variant MODEL:EFFORT ...`; [the fictional demo cases](../examples/demo/linkedin-evaluation-cases.json) are a public starting corpus.

Run the readiness check before enabling a worker:

```bash
python ops/hermes/check-readiness.py \
  --profiles-dir /path/to/hermes/profiles \
  --profile compass-worker \
  --staging-profile compass-worker-staging \
  --root-config /path/to/hermes/config.yaml
```

This check validates files and the staging/gateway invariants. It does not call Hermes, inspect a private runtime, or prove provider execution.

## Browser connector

LinkedIn is optional. The worker reads it with fixed code; no model navigates. Searches read new LinkedIn roles first, then public sites, and Codex or Hermes scores every new role with a full description as its own `linkedin_evaluate` task.

**Hosted browser.** Set `BROWSER_USE_API_KEY` and `COMPASS_LINKEDIN_PROFILE_ID` on the worker that runs searches. The profile holds the LinkedIn sign-in. Create one with:

```bash
BROWSER_USE_API_KEY=... python -m scripts.compass_worker.browser --create-profile
```

Cloud API URL, profile name and user ID (for a new profile), proxy country, Node executable and media blocking are configurable. The default connection uses no proxy (`COMPASS_LINKEDIN_PROXY_COUNTRY=direct`). A loopback CDP browser (`COMPASS_LINKEDIN_CDP_URL`) can be used instead; it has no live view, so its operator signs in on that computer and **Connect LinkedIn** only records which account is signed in.

**Signing in.** The owner connects LinkedIn from **Settings → Search**. The LinkedIn card appears there while LinkedIn is a search source, and shows Not connected, Connected or Signed out. **Connect LinkedIn** queues a `linkedin_signin` task for the search executor. A worker with a LinkedIn browser that runs searches adds that kind to its claims automatically, also to an explicit kind list, and the app hands it the sign-in before any other queued work, even while the worker is paused for its model provider. The worker opens LinkedIn's sign-in page in the hosted browser with resizing allowed, and the card offers **Open LinkedIn sign-in**: the provider's live view with `fit=1`, so the page fits the phone. When LinkedIn shows exactly one signed-in account, the worker stops the browser (the profile saves the sign-in when the browser stops) and the app stores that account name as the one every search must see. The card then shows "Connected as" that name. `COMPASS_LINKEDIN_EXPECTED_NAME` on the worker still overrides the stored name.

The window is 30 minutes from when the link is ready. Without a sign-in the worker stops the browser and the card offers **Try again**; nothing is saved, and a sign-in first seen after the window counts as none. Two sign-in browsers never share the profile. Before it starts one, the worker stops any sign-in browser still running on that profile and waits for the provider to confirm it, for example one left by a worker that crashed. The app also waits: until the worker reports that the last one stopped, **Connect LinkedIn** waits for the provider's own time limit to have closed it (three minutes after a Cancel, while the worker is running). If the provider cannot confirm a stop, the link disappears at once and the same wait applies. For a test, set `COMPASS_LINKEDIN_SIGNIN_MINUTES` (1–30) on the **app**. **Sign in again** on a connected card switches account: if the browser opens already signed in, the worker waits for a different account until the window closes.

The live view link is a credential: anyone holding it can use that browser while it is open. It is shown only on the owner's Settings card, never in owner MCP, Activity, the Timeline, logs or notifications, and it is erased when the session ends. `COMPASS_OPEN_ACCESS` shows every page without a login, so use it only on a private network.

**Signed out.** When a search finds LinkedIn signed out, asking for a check, or showing a different account, the collector records an `authentication_required` stop. The app marks the connection Signed out, Home shows **Sign in to LinkedIn again** under Needs you, and an outbox event (`linkedin_signed_out`) is available to a phone notifier. That search still finishes its public stage, with a LinkedIn gap. The assistant is told the gap is not a reason to wait; any wait it does report stays with the owner. Later searches skip LinkedIn when they are claimed and open no hosted browser; a search retried after the owner signs in again reads LinkedIn again. A search with no other source is cancelled with that reason. A search that was admitted before a reconnect cannot sign out the new connection.

**Catching up.** The daily LinkedIn read looks back to the start of the last finished read of the same plan (every lane read to its end), at least one day and at most 30 days; with no finished read in the last 30 days it looks back 30 days. After a sign-out every lane starts again with that window, and Activity names the days covered, for example "LinkedIn search: past 6 days, since 26 Nov."

No cookie import/export or access-control bypass is implemented. LinkedIn may restrict accounts it finds automated; reads stay at one bounded scan a day. September's measured cost was about $0.22 for the first 30-day pass and $0.03–0.05 a day after that.
