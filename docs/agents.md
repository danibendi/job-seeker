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

As with Hermes, the worker wraps Codex in its search router. A search that includes LinkedIn first reads LinkedIn with the worker's fixed collector (see [Browser connector](#browser-connector)), then hands the remaining budget to Codex for public sites. That public stage gets no LinkedIn source, no LinkedIn instructions and no browser.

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

LinkedIn is optional. The worker reads it with fixed code; no model navigates. Codex or Hermes scores every new role with a full description as its own `linkedin_evaluate` task.

**What this is, and its risk.** The reader uses one person's own LinkedIn account, with her own sign-in, to read job listings for her own search. LinkedIn's terms forbid automated reading, and LinkedIn may restrict an account it finds automated. Nothing here removes that risk, and nothing here makes the reader undetectable. The rules below only keep the reading small, slow, spread out and quick to stop. Protecting the account comes before collecting more roles: when in doubt the reader reads less and stops sooner. Turn LinkedIn on only if the account's owner accepts this.

**Hosted browser.** Set `BROWSER_USE_API_KEY`, `COMPASS_LINKEDIN_PROFILE_ID` and `COMPASS_LINKEDIN_PROXY_COUNTRY` on the worker that runs searches. The profile holds the LinkedIn sign-in. Create one with:

```bash
BROWSER_USE_API_KEY=... python -m scripts.compass_worker.browser --create-profile
```

Cloud API URL, profile name and user ID (for a new profile) and Node executable are configurable.

**Connection.** The sign-in and every read go out through a home-type (residential) connection in the user's own country. `COMPASS_LINKEDIN_PROXY_COUNTRY` is that country's two-letter code. It has no default and there is no direct connection: without it the worker opens no browser, hands over no sign-in link and the search waits for the operator. After the browser starts, and before any LinkedIn page, the worker asks the provider what connection the browser got. Unless the provider confirms a home-type connection in that country, the worker stops the browser and that reading ends; no other connection is tried, and the next reading asks again. Before the browser stops, the worker asks once more and records whether the connection stayed the same. The address itself is never stored or logged; only the country and a keyed tag that cannot be turned back into an address.

Check what the provider gives before the owner signs in:

```bash
BROWSER_USE_API_KEY=... COMPASS_LINKEDIN_PROXY_COUNTRY=xx python -m scripts.compass_worker.browser --check-connection
```

It starts a hosted browser on a throwaway profile, opens no page, and prints `homeConnection`, `countryMatches`, `startSeconds`, `stopConfirmed` and `profileRemoved`. Both of the first two must be `true`. It costs a fraction of a cent.

A loopback CDP browser (`COMPASS_LINKEDIN_CDP_URL`) can be used instead. It uses that computer's own connection, which the worker cannot check, so it also needs `COMPASS_LINKEDIN_LOCAL_CONNECTION=home`: set it only on a computer that is on the user's home connection, never on a server. It has no live view, so its operator signs in on that computer and **Connect LinkedIn** only records which account is signed in.

**Signing in.** The owner connects LinkedIn from **Settings → Search**. The LinkedIn card appears there while LinkedIn is a search source, and shows Not connected, Connected or Signed out. **Connect LinkedIn** queues a `linkedin_signin` task for the search executor. A worker with a LinkedIn browser that runs searches adds that kind to its claims automatically, also to an explicit kind list, and the app hands it the sign-in before any other queued work, even while the worker is paused for its model provider. The worker opens LinkedIn's sign-in page in the hosted browser with resizing allowed, and the card offers **Open LinkedIn sign-in**: the provider's live view with `fit=1`, so the page fits the phone. When LinkedIn shows exactly one signed-in account, the worker stops the browser (the profile saves the sign-in when the browser stops) and the app stores that account name as the one every search must see. With the name the worker reports the connection the sign-in was made on (the country of the home-type connection the provider confirmed, or that it is the operator's own local browser), and the app connects nothing without it. The card then shows "Connected as" that name. `COMPASS_LINKEDIN_EXPECTED_NAME` on the worker still overrides the stored name.

The sign-in browser uses the same profile and the same connection rule as every read: without the country setting, or when the provider does not confirm a home-type connection in that country, no link is handed over.

The window is 30 minutes from when the link is ready. Without a sign-in the worker stops the browser and the card offers **Try again**; nothing is saved, and a sign-in first seen after the window counts as none. Two sign-in browsers never share the profile. Before it starts one, the worker stops any sign-in browser still running on that profile and waits for the provider to confirm it, for example one left by a worker that crashed. The app also waits: until the worker reports that the last one stopped, **Connect LinkedIn** waits for the provider's own time limit to have closed it (three minutes after a Cancel, while the worker is running). If the provider cannot confirm a stop, the link disappears at once and the same wait applies. For a test, set `COMPASS_LINKEDIN_SIGNIN_MINUTES` (1–30) on the **app**. **Sign in again** on a connected card switches account: if the browser opens already signed in, the worker waits for a different account until the window closes.

A sign-in and a reading never share the profile either. A sign-in request is not handed to a worker while a reading is running. Each reading's worker says whether it confirmed that its browser stopped. When it did not (it sent no report at all, or its report says the stop was not confirmed), the browser may still be open, so neither a sign-in nor another reading gets the profile until that browser must have stopped: the reading's time plus six minutes, whatever else the worker reported. The other way round, a search claimed while a sign-in is waiting, open or still closing skips LinkedIn ("LinkedIn skipped: a LinkedIn reading is already running."). After a cancelled sign-in a reading waits longer than a new sign-in does: for all the time the cancelled sign-in's browser was given (its window plus four minutes from when the worker took it), unless the worker reported that it stopped. The worker of a new sign-in stops whatever browser the cancelled one left; a reading stops nobody's browser, and a worker that held its task a moment ago may have died since.

The live view link is a credential: anyone holding it can use that browser while it is open. It is shown only on the owner's Settings card, never in owner MCP, Activity, the Timeline, logs or notifications, and it is erased when the session ends. `COMPASS_OPEN_ACCESS` shows every page without a login, so use it only on a private network.

**How it reads.** The reader opens LinkedIn's job search and job pages and nothing else. It loads whole pages, as a browser does: nothing is blocked, and no header or script is added to a page. It presses and scrolls only with real pointer and wheel input. What it cannot reach that way (a covered button, a list the wheel does not move) it leaves alone, and reads less. A job's title is clicked only when the link under the pointer leads to that job. It waits an uneven couple of seconds between pages (sometimes several), takes one to three longer breaks of one to four minutes in a full reading, and starts each reading up to 45 seconds after it is handed the work. Tests replace the random source and the clock, so timing tests are exact and never wait; one check drives the reader in a local Chrome in real time with shortened waits. It applies no fingerprint changes beyond the hosted browser's own defaults.

**Whose account.** Every page must show LinkedIn's English navigation with exactly one account button, and the reader must know whose account it is: the one that was connected. On LinkedIn's current layout the account name sits inside the account menu, so the reader opens that menu once in a reading, as a person does now and then, not on every page. After that it uses the name again only while the browser's LinkedIn session cookie is the one it was when the name was read. It looks at the cookie before every use of the name, on the page the name was read on as much as on a later one (a result list and the jobs opened beside it are one page), without touching the page. A cookie that changes while the menu is open means nobody can say whose name it is, so that name is not accepted. It holds a one-way hash of the cookie in memory; the cookie and the hash never leave the reader process and are never stored, logged or sent. If the browser holds no such cookie, or it changed or cannot be read, the menu is opened again at every look at a page. A check, a page without the English navigation or a page that names an account itself drops the kept name. A sign-in session never carries a name from one page to the next. Once a page of a reading turns into a sign-in page or a check, or does not show whose account it is, the reader sends at most the one pointer or wheel event already on its way and then does nothing more in that session: no further input and no new page. It looks for that before every pointer or wheel event, before and after every command, and whenever the browser reports that the page's address changed. Each reading's record counts how often the menu was opened (`onPage.accountMenus`): 1 is the quiet case.

**One reading at a time, a little a day.** LinkedIn is read in *readings*: one browser session with a ceiling on result pages, job pages and time. The app hands the worker the ceiling for each reading in `linkedinPace`; the worker never exceeds 15 result pages, 30 job pages or 45 minutes whatever it is sent. The time is a fixed moment (`deadlineAt`), set when the app grants the reading and not when the worker gets round to starting: whatever the worker does first comes out of the reading's time. The worker also counts the reading's seconds from the moment it received the task, on its own clock, and stops at whichever end comes first. Every browser command is told how long is left and stops there. The reader stops acting on the page 20 seconds before the end: those seconds are kept for asking the reader once more what it saw, closing its tab and confirming that the tab is gone. Before the browser closes, in every ending, the worker asks the reader that last question: a refusal, a sign-in page or a check that arrived after the reader's last answer is treated as trouble seen while reading, and the app is told at once, while the browser is still open. A worker that stops waiting for a command (it was stopped, lost its task or reached the end) tells the reader to end: the reader stops where it is, still answers the last question, and closes its own tab, also when nobody asks it to. Only stopping a hosted browser at the provider can run past the end: it is asked for after the tab is closed, normally takes a second or two, and can take up to about 100 seconds when the provider is slow to answer. Only one reading runs at a time, and the app counts every reading against the day's ceilings, in the owner's timezone. A reading that ended without its worker's report counts as its whole allowance, and nothing more is read that day: the app cannot tell what happened, so it reads less.

- **The planned reading.** On the days the search schedule runs, the app starts one LinkedIn reading itself, at a time drawn at random inside the owner's waking hours, different every day. It is a search of its own with LinkedIn as its only source ("Read new LinkedIn roles"); the scheduled search at the configured time reads the other sources and no longer reads LinkedIn. A second planned reading follows the same day, after the gap, only if the first left work unread. A planned reading starts and ends inside the waking hours: its fixed end is never later than the end of the waking hours by the owner's own clock. On the day clocks go back, an hour the clock shows twice counts by what the clock shows each time. The app queues it only when the rules allow a reading at that time; while another reading runs it waits, and a time the rules refuse is drawn again once. It is checked again when a worker takes it: a planned reading that is more than two hours late, or whose schedule was switched off, whose day is no longer a search day or whose LinkedIn source was removed meanwhile, is closed as "LinkedIn skipped: this reading is no longer planned." A planned reading waiting for its time does not stand in the way of **Search now**.
- **Search now.** A search the owner starts reads LinkedIn at once when the rules allow, at any hour. It counts against the same ceilings and never runs alongside another reading. When the rules do not allow it, the search reads its other sources and Activity says why LinkedIn was skipped, for example "LinkedIn skipped: today's reading is done." or "LinkedIn skipped: resting until 28 Dec after LinkedIn asked for a check." LinkedIn is read only while it is one of the search sources: a search that was queued, or is tried again, after LinkedIn was taken out of them reads none ("LinkedIn skipped: it is not one of your search sources.").
- **Coming back slowly.** For the first days after any sign-in or rest, there is one half-size reading a day.
- **The first pass.** A new search plan is read back over the first-pass length (14 days unless the installation sets another, 1 to 30). It is spread over as many days as it needs: each reading takes what its ceiling allows, newest roles first, and the next reading carries on. Once the first pass has begun, every reading starts with a short look for roles posted since the last one, so new roles are not held up by the catch-up. The look takes at most half the reading's result pages and job pages, rounded down, and at most half the time the reading has left. The first pass then opens one result page before any roles left over from earlier readings, so neither the look nor those roles can hold the first pass up. A reading of one result page has no early look. Activity shows a reading that stopped at its ceiling as "Partly done · continues next search", whichever of the two left work: a reading whose early look still has pages or descriptions unread is not finished because the first pass is. No follow-up task is queued, and whether the next reading carries on does not depend on the finished task's own browser figures. A first pass that can go no further (LinkedIn would not confirm a lane's paging, or a description could not be read) is over. Its gap stays on its record and under **Operator → Tasks**, and the readings after it are ordinary daily reads for new roles, not first-pass readings with nothing to do.

- **The month's budget.** The app adds up what the browser provider charged for this calendar month's readings, in the owner's timezone. Once the sum reaches `COMPASS_LINKEDIN_MONTHLY_USD` (15 US dollars unless set), no further reading starts until the first day of the next month, and Activity says "LinkedIn skipped: this month's LinkedIn budget is used up." The sum is checked before a reading starts and never stops one part-way, so a month can pass the number by one reading's cost. It is added up exactly, to a hundredth of a cent, so the ceiling holds at its last cent. A reading counts as nothing only when its worker says it started no browser, or that it used the operator's own local browser. Any other reading whose cost the provider did not confirm counts as $0.50: one whose worker never reported, and one whose hosted browser did not confirm that it stopped. Having no ceiling is a choice the operator makes by setting the value to `off`; a missing or unreadable value keeps 15.

These are installation settings on the **app**. A missing, unreadable or out-of-range value keeps the default.

| Setting | Default | Accepts | What it limits |
|---|---|---|---|
| `COMPASS_LINKEDIN_SITTING_RESULT_PAGES` | 10 | 1–15 | Search result pages in one reading |
| `COMPASS_LINKEDIN_SITTING_JOB_PAGES` | 20 | 1–30 | Job pages opened in one reading |
| `COMPASS_LINKEDIN_SITTING_MINUTES` | 30 | 5–45 | Length of one reading |
| `COMPASS_LINKEDIN_DAILY_SITTINGS` | 2 | 1–4 | Readings in one day |
| `COMPASS_LINKEDIN_DAILY_RESULT_PAGES` | 20 | 1–60 | Result pages in one day |
| `COMPASS_LINKEDIN_DAILY_JOB_PAGES` | 40 | 1–120 | Job pages in one day |
| `COMPASS_LINKEDIN_DAILY_MINUTES` | 60 | 5–180 | Reading time in one day |
| `COMPASS_LINKEDIN_SITTING_GAP_HOURS` | 3 | 1–12 | Least time between two readings |
| `COMPASS_LINKEDIN_READ_WINDOW` | `08:00-20:00` | `HH:MM-HH:MM`, at least an hour | Waking hours for planned readings, in the owner's timezone |
| `COMPASS_LINKEDIN_RAMP_DAYS` | 3 | 0–14 | Days of one half-size reading after a sign-in or rest |
| `COMPASS_LINKEDIN_REST_DAYS_AFTER_CHECK` | `3,7,14` | one to five numbers, each 0–60 | Rest after the first, second and third check within 30 days |
| `COMPASS_LINKEDIN_REST_DAYS_AFTER_SIGN_OUT` | 1 | 0–30 | Rest after a plain sign-out |
| `COMPASS_LINKEDIN_REST_DAYS_AFTER_REFUSAL` | 2 | 0–30 | Rest after LinkedIn refuses a page |
| `COMPASS_LINKEDIN_FIRST_PASS_DAYS` | 14 | 1–30 | How far back the first pass looks, in days |
| `COMPASS_LINKEDIN_MONTHLY_USD` | 15 | 1–500, or `off` for no ceiling | What a calendar month of readings may cost at the browser provider, in US dollars |

The defaults are deliberately low: a person looking for work opens a few dozen job pages a day, in one or two visits, during the day. The ranges stop a setting from turning the reader into bulk collection; raise a ceiling only with a reason, and expect the risk to rise with it.

**When it stops.** The reader stops at the first sign of trouble and never retries the page. It tells the app the moment it sees the trouble, before it closes the browser, and that first word stands: a browser that then fails to close, a lost connection to the app or a worker that dies cannot replace it or delay the rest. Saying it again changes nothing: a rest starts once, from the first word, and a milder word afterwards does not soften it. If that first call never reaches the app, the reading's last report names the same trouble and has the same effect: a check named there signs the connection out and tells the owner, a refusal named there starts the rest. Trouble that is only reported after a reading's record is already in (LinkedIn refusing a request as the browser closed) counts too.

- *A check.* A checkpoint, challenge, captcha, "unusual activity" page, a forced sign-in, a sign-out or a different account ends the reading at once. Nothing is solved or retried. The app marks the connection Signed out, Home shows **Sign in to LinkedIn again** under Needs you, and an outbox event (`linkedin_signed_out`) is available to a phone notifier. Nothing more is read until the owner signs in again herself: later searches skip LinkedIn when they are claimed and open no hosted browser. Her sign-in then starts a rest before any reading: 3 days after a check, 7 after a second within 30 days, 14 after a third; 1 day after a plain sign-out.
- *A refusal.* Any request to `linkedin.com` or a name under it that LinkedIn answers with HTTP 403, 429 or 999 ends the reading at once: the page itself or anything the page asks for in the background, at any moment, also between two pages. From then on the reader opens, presses and scrolls nothing, and tries no other way to the same job. It starts a 2-day rest, counted from the moment the worker reports it. Other hosts do not count: LinkedIn's content network (`licdn.com`), advertisers and analytics say nothing about the account. The owner stays signed in. A reading that stopped for trouble without saying which kind counts as a refusal.
- *Slow or failing.* A second slow page (over 12 seconds, or one that never finishes loading) or a second server error ends the reading. Nothing more is read that day.
- *Its ceiling.* A reading that reaches its result pages, job pages or time stops there.
- *The month's budget.* No reading starts once the month's budget is used up (above).

After a rest, reading comes back slowly, as after a sign-in. A stopped reading keeps what it read; roles already saved stay.

A search with other sources still finishes them when LinkedIn stops, with a LinkedIn gap. The assistant is told the gap is not a reason to wait; any wait it does report stays with the owner. A search left with no source is cancelled with the reason and opens no browser; a planned reading that turns out not to be allowed is closed quietly. A planned reading that stopped for a check is closed when the owner signs in again; the next one is planned after the rest. A planned reading that breaks for another reason fails once, with the usual failed-search notice, and is not retried: the next planned reading carries on. A search that was admitted before a reconnect cannot sign out the new connection.

**Notifications.** There is no new kind of notification. A planned reading that found roles notifies as any search does. One that found no new roles sends nothing.

**What is recorded.** Each reading leaves one row (`linkedin_read_sessions`) and a `pace` record in its result: result pages and job pages opened, how many jobs came from lists and how many by address (a job opened twice, by a click that did not show it and then by its address, counts as two job pages), its length, its allowance, a summary of the waits (count, total, shortest and longest; the long breaks; the start wait), counts of the pointer and wheel input and of account-menu openings, how LinkedIn answered (pages, slow, refused, errors), the connection's country and whether it stayed the same, the hosted browser's timezone, languages and window size, how long the browser took to start, whether a browser was started and whether the worker confirmed that it stopped, why it stopped and what was left unread. How it stopped and the trouble it met are kept as a pair that fits (a sign-in stop with a check, another account or a sign-out; a back-off with a refusal, slow answers or errors); where a worker's two words do not fit, the more careful reading is kept. The row also holds the megabytes and the US dollars the browser provider reported for that reading's browser (`traffic_mb`, `cost_usd`), empty when the provider did not confirm them. The app keeps only those numbers and drops anything else a worker sends, in every copy it stores (the task's result, its checkpoint and the row): no page content, no address and no account name. Each stored record is stamped with the task attempt that reported it, so a retry never counts an earlier attempt's reading as its own: a worker that takes a task up again is not handed the earlier record, and one that sends it back anyway is not credited with it.

The operator sees one line per reading under **Operator → Tasks**, for example "LinkedIn reading: 5 result pages, 10 job pages, 14 min, 9.8 MB, $0.06.", or "size and cost not reported" in place of the last two. The lines come from the readings' own rows, so a search that was taken up again shows one for each attempt that read LinkedIn ("LinkedIn reading (attempt 2): …"), and a reading that ended without its worker's report says "no report from the worker; counted as its whole allowance." An unfinished first pass is named by the days it covers ("Initial search, past 14 days: …"), with its early look beside it ("New roles: …"). There is no other screen for it.

**Catching up.** A reading for new roles looks back to the start of the last finished read of the same plan (every lane read to its end), at least one day and at most 30 days; with no finished read in the last 30 days it looks back to when the first pass began, again at most 30 days. After a sign-out every lane starts again with that window, and Activity names the days covered, for example "LinkedIn search: past 6 days, since 26 Nov." A role the owner's rules turned down is read again only when the rules change, and those re-reads come out of the same daily allowance.

**Limits.**

- LinkedIn's terms forbid automated reading. These measures reduce how unusual the reading looks and how much is exposed if LinkedIn objects; they do not make it undetectable and they do not remove the risk of a restricted account.
- English only. The reader knows LinkedIn's English page labels. An account whose LinkedIn language is not English reads as signed out, and so does a page for which the reader has no single account name (none on the page, none in the menu, and none kept from the same session); both end in the safe stop above and never in a retry. Set the account's LinkedIn language to English before connecting.
- One account, one profile, one connection country. There is no second account, no rotating of identities or addresses, no captcha solving and no retry after a check.
- Not checked against LinkedIn itself, because no LinkedIn page was opened while building this: how heavy its pages are, whether its navigation always carries the six English labels the reader looks for (if not, a reading ends as signed out), and whether its pages ever answer a background request with 403 for an ordinary member (if they do, a reading ends as refused and rests). Each of these fails in the safe direction, reading less; look at the first readings' records.
- The provider chooses the address inside the country; the worker checks the country and the connection type, not the city. It takes the provider's word for both and does not check the address independently.
- The connection and the pace live in the worker; the ceilings, the hours, the rests and the month's budget live in the app. Neither half is safe alone. A worker from before this change reads from its old connection at its old pace, whatever the app sends. An app from before this change sends no allowance and queues follow-up readings back to back, whatever the worker does. So LinkedIn is paused, and the worker stopped, while either is updated: follow *Switching it on* in its order. Two things in the updated app hold even if a step is missed. A search reads LinkedIn only while it is one of the search sources, including searches queued or tried again earlier. And a sign-in made before this change is not read: it does not say which connection it used, so the card shows Signed out and nothing reads LinkedIn until the owner signs in again through an updated worker (a worker that was not updated cannot complete a sign-in). Neither protects against a second, forgotten worker that was not updated and still runs searches after she has signed in again: update or stop every worker that runs searches.
- No cookie import/export or access-control bypass is implemented.

**Cost.** Hosted browser time is about $0.06 an hour and home-type traffic about $5 a gigabyte at the provider's current prices, so traffic is nearly all of the cost. Whole pages over a home-type connection cost far more than the earlier reader, which used a direct connection and blocked media: September's measured $0.22 for a first pass and $0.03–0.05 a day no longer apply.

*What was measured.* On 25 December 2026, on other public sites (not LinkedIn), in the hosted browser on the home-type connection: inside one browser session the browser reuses what it has already loaded. The first page of a site took 4.1 MB and the next three pages of the same site 0.73, 0.25 and 0.14 MB. Between sessions it does not: a new session on the same kept profile downloaded the first page in full again (7.2 MB) and its later pages were light again (0.37, 0.18 and 0.18 MB). The profile keeps the sign-in, not the cache, so each reading pays for one full first page and then small ones.

*What a month may cost.* LinkedIn's own page weight has not been measured, so this is a guide resting on one assumption: 5–10 MB for the first page of a reading and 0.3–1.5 MB for each later page. For an example plan of six searches with about 10 new roles a day, and about 120 roles posted in the 14 days the first pass covers, read every day:

- an ordinary month (30 readings of about 17 pages) uses 0.3–1.0 GB, about $2–6;
- the first month (about 34 readings and 690 pages) uses 0.4–1.3 GB, about $2–8; with a 30-day first pass (about 250 roles to catch up on, 39 readings and 890 pages) it would be 0.45–1.7 GB, about $3–10;
- a month read at the daily ceilings every single day (1,800 pages, 30 hours) costs about $6–18;
- if every page were as heavy as the heaviest page measured and nothing were reused, that same month would cost about $83.

Browser time is under $1 of each. Each reading's real megabytes and cost are recorded with it (above), so the first week of half-size readings replaces the assumption with measured numbers.

*What limits spending.*

- The page and time ceilings bound a day: at the defaults, at most 60 pages and 60 minutes.
- The month's budget (`COMPASS_LINKEDIN_MONTHLY_USD`, 15 US dollars unless set) stops new readings once the month's recorded cost reaches it. It is checked before a reading starts, so a month can pass the number by one reading's cost.
- The $2 browser figure on each task is **not** a spending cap. It is looked at only when a task that already used a browser is taken up again; it never stops a reading part-way, and a planned reading is never taken up again. (The earlier $1 for a first pass and $0.10 for a daily read were set for a direct connection with media blocked; a stored `browserBudgetsUsd` on a task still applies.)

Nothing is blocked to save money: leaving out images or media would make the reading look less like a person's browser.

**Switching it on.** Follow this order, also on an installation whose LinkedIn account is already connected. The point of it is that no LinkedIn page, and no sign-in, is ever opened by a worker or an app from before this change.

1. Pause LinkedIn: take `linkedin` out of the search sources (**Operator → Setup**).
2. Stop every worker that runs searches. A reading that is running ends with its worker; a search that is waiting stays queued. Until step 4 a worker has neither a browser key (`BROWSER_USE_API_KEY`) nor `COMPASS_LINKEDIN_CDP_URL` set: either one makes a worker take sign-in tasks, and an earlier worker would open the sign-in from the wrong connection.
3. Update the app and migrate it, with any ceilings you want lower and the month's budget you want. From here on a search that was queued or is tried again reads no LinkedIn while it is out of the sources, and a sign-in made before this change counts as signed out.
4. Update the worker. Set `BROWSER_USE_API_KEY`, `COMPASS_LINKEDIN_PROFILE_ID` and `COMPASS_LINKEDIN_PROXY_COUNTRY` on the worker that runs searches, and run `--check-connection` there; go on only when `homeConnection` and `countryMatches` are both `true`.
5. Check the worker's task kinds, then start it. A worker that sets an explicit list (`COMPASS_CODEX_TASK_KINDS` or `COMPASS_HERMES_TASK_KINDS`; `worker.taskKinds` in the reference stack) takes the sign-in task when the list contains `search`: with a LinkedIn browser configured, the worker then adds `linkedin_signin` itself. A list without `search` never receives the sign-in, and **Connect LinkedIn** would wait until its window closes. Do not add `linkedin_signin` to a list before step 4.
6. Set the account's LinkedIn language to English.
7. Put `linkedin` back into the search sources (**Operator → Setup**). Searches skip LinkedIn while it is not connected, and the LinkedIn card appears in **Settings → Search**.
8. The owner signs in from **Settings → Search**: **Connect LinkedIn**, or **Sign in again** when the account was connected before this change. Such an account shows as Signed out after step 3, because its saved sign-in came from another connection; nothing reads LinkedIn until she has signed in on the home connection. The sign-in browser may open already signed in from that saved sign-in: she signs out of LinkedIn there and signs in again, and only that new sign-in connects.
9. The first days are half-size readings; the first pass then fills in over the following days. Look at the readings' recorded megabytes and cost after the first week (**Operator → Tasks**).
