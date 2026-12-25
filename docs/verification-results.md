# Release verification

These checks were performed on 17 September 2026. This is evidence for the named flows, not a claim that every optional provider or automation path has been exercised.

## Tested environment

- Application: Job Seeker 0.1.0, protocol v1, Next.js 15.5.22, Node.js 24.19.0.
- Database: PostgreSQL 18 on a disposable Neon branch. Empty databases and a private reference-data clone were tested separately.
- Worker: Python 3.11 package installation and test suite; Codex CLI 0.153.4 with gpt-5.6-sol for the actual queued-question test.
- Browser: headless Google Chrome through Playwright, 1440 × 1000 desktop and 390 × 844 phone viewports.

## Completed checks

| Check | Evidence |
| --- | --- |
| Clean JavaScript installation | `npm ci`, installed dependency resolution, and production build passed. |
| Setup script | Protected environment generation, repeat execution, migrations, and generated bcrypt authentication through Next.js environment loading passed. |
| Fresh database | All migrations through 0017 applied. Onboarding started empty and automation disabled. |
| Existing-data upgrade | All 34 pre-existing tables retained their row counts and normalized content hashes. Normalization covered only the intended identity/column/actor compatibility changes. A later post-browser comparison differed only in the expected login-attempt audit table. Private rows and deployment identifiers are excluded from this repository. |
| Vercel/Neon | Temporary Next.js deployment on Node.js 22 in `fra1`: health 200 with connected database, login API 200 with session cookie, MCP initialization and 48-tool discovery 200, invalid bearer 401. Explicitly selecting the Next.js framework was necessary for a CLI-created project. The project was deleted and absence verified. |
| Manual app | Login, persisted onboarding, manual job creation, factual CV creation, job detail, and saved requests passed in a real browser. |
| Phone layout | Home, pipeline, CV, activity, and settings rendered without page errors or horizontal page overflow. |
| Migrated app | Pipeline, CVs, task activity, and settings rendered from the upgraded reference database without browser errors. |
| Existing credential configuration | With a synthetic seed and private namespace configuration, the new derivation reproduced the reference deployment’s worker/scheduler values exactly. Shared Python/TypeScript vectors also cover public defaults and custom namespaces. No live agent credentials were used. |
| HTTP/database protocol | All 30 checks passed: authenticated owner MCP discovery/write, invalid bearer rejection, role separation, concurrent ownership, progress, expired lease recovery, replaced-token rejection, completion replay/conflict, cancellation, explicit retry, and waiting-for-user. |
| Installation isolation | Two separately configured synthetic candidates had distinct IDs, time zones, roles, and task contexts. The second database had no jobs/CVs from the first. Owner and worker credentials were rejected across instances in both directions; 14 isolation and six UI checks passed. |
| Actual Codex question | A browser-submitted question was stored, claimed by the portable worker, answered by a real model call, and saved to its request. The final answer was opened in the browser. This test exposed and repaired the CLI's strict JSON-schema requirement. |
| Automated regression checks | 126 TypeScript tests and 167 Python tests passed. Production build and type checking passed; lint had no errors and three existing warnings in browser fixture/helper code. |
| Python distribution | A clean Python 3.11 environment installed the worker wheel and exercised its command entry points and bundled resources. |
| Export privacy | Publisher-specific forbidden terms and credential patterns were scanned; compatibility literals are limited to the upgrade migration. Dependency license metadata was generated for 666 JavaScript package versions and the optional Python dependency. |

## GitHub CI

The initial release was validated locally. The [CI workflow](../.github/workflows/ci.yml) is now enabled for pushes and pull requests; see [CI details](ci.md) and the [Actions runs](https://github.com/danibendi/job-seeker/actions/workflows/ci.yml) for hosted results.

## Product-tour verification, 18 September 2026

The [fictional demo seeder](../scripts/demo-data.mjs) ran against a newly migrated empty database on an isolated Neon branch. It inserted ten jobs and companies, two CV variants, two pending interviews, one pending tailoring, and synthetic requests and activity. Read-only checks confirmed no active schedules, assigned executors, queued/running tasks, enabled notifications, pending outbox events, or schedule occurrences. Repeating the seed correctly refused the nonempty database.

The production Next.js app rendered all 17 [tour views](product-tour.md) at 1440 × 1100 desktop and 390 × 844 phone sizes. The [capture script](../scripts/capture-tour.mjs) found no browser errors, HTTP failures, or horizontal page overflow. Visual review caught blank agency status badges caused by importing shared labels from a client component; moving those labels into a shared module fixed them, and the final browser pass explicitly checked all three displayed statuses.

After capturing the images, real browser actions saved an interview-preparation edit, a CV tailoring decision, and a role note. Each persisted after reload. The fictional CV's stored PDF also downloaded successfully. These were manual app checks: no model, agent worker, or live Hermes configuration was used.

The final app build, type checking, all 126 TypeScript and 167 Python tests, and the publisher privacy scan passed. The screenshot data is invented and contains only reserved example domains. The temporary app process and gallery database branch were removed after verification; existing production resources were preserved. Reference-setup validation is recorded in the [reference guide](reference-stack.md).

## Codex on a ChatGPT subscription, 24 November 2026

An attended proof ran the queued worker through Codex CLI 0.171.0 signed in with a ChatGPT subscription. The app was a production Next.js build on loopback against a newly created local PostgreSQL 18 database holding only the [fictional demo](../examples/demo/README.md). Schedules and notifications stayed off. Every success below is a real subscription call; only the usage limit was simulated, with `tests/fixtures/codex-usage-limit.py` standing in for the CLI. The browser checks used Chromium through Playwright at 1280 × 900 and 390 × 844.

| Flow | Setting | Result |
| --- | --- | --- |
| Public search: **Search now** with the public source | GPT-6.2 Sol, medium, live web search | Nine web searches, one server verification and one save: a live London hybrid service-design vacancy on an employer careers site. The saved link opened the live posting (HTTP 200, matching title and location). 107 s, 919k input tokens of which 851k cached, 3.1k output. An earlier attempt exposed that Codex 0.171 reaches MCP tools through its code-mode host; the adapter now keeps that host enabled. |
| Stored listings: four fictional snapshots queued through the collector endpoint | GPT-6.2 Sol, medium | Promoted, rejected (location), rejected (junior, production-only) and needs review (unknown remote countries), each matching the expected decision and reason on the first attempt in 22–25 s. Timeline named each decision; only the eligible role entered the job list. |
| Same four snapshots | GPT-6 Luna, low | Three of four. The remote role with unconfirmed countries was rejected instead of held for review, which the app's policy treats as needs review. |
| Question while the configured browser endpoint was down | GPT-6.2 Sol, medium | Answered in 22 s; no browser server was attached to the run. The answer appeared under Requests after a reload. |
| Simulated usage limit with two queued questions | Stand-in CLI | The first question waited with the owner-facing reason, the worker was paused, and the second stayed queued while the worker kept polling. **Activity → Tasks** showed the paused worker and the held task on desktop and phone without page errors or horizontal overflow. |
| Resume and retry | GPT-6.2 Sol, medium | After **Resume worker** and **Retry**, the held question completed once (second attempt, one completion event) and the waiting question was answered as well. |

The tool-free comparison in `scripts/compass_worker/evaluation.py`, with one case per call, agreed with every expected decision, gate and score range for both settings: GPT-6 Luna at low took 28 s for the four cases and GPT-6.2 Sol at medium 34 s. Only the in-app run, where the model reads task context and writes through task MCP, separated them. The proof therefore uses GPT-6.2 Sol at medium for evaluations as well as searches and questions. The benchmark also showed that Codex 0.171 reports configuration warnings as `error` items; these are no longer counted as tool use.

Token counts include about 9k tokens of the operator's own global Codex instructions, because these runs used the operator's existing Codex home. A dedicated `COMPASS_CODEX_HOME` avoids that (see [agents](agents.md#codex-executor)).

The real-database protocol check (`npm run verify:protocol`) passed 44 checks on a fresh empty database, including the new pause, resume and retry sequence. Applying the new migration twice to the populated demo database was a no-op the second time. 177 Python and 127 TypeScript tests, type checking and lint (no errors) passed.

An independent browser pass confirmed the pause, hold, resume and single completion with two more real questions. It also found that **Activity** tab links sometimes do nothing in Chromium: the address and page stay unchanged, and the browser log shows the page-data request answered and then cancelled. The same happens on the previous release, so it is not caused by this change; it was recorded for separate repair. DEV-140 later found the cause. The page data arrives in full, but the React build bundled with Next.js 15.5 loses the wake-up for the waiting navigation: any unrelated update to the page made every stalled click land at once, and clicks that land show the same cancelled request. Neither the cancelled request nor the self-refresh is the cause; `src/lib/router-wake.ts` now re-renders until the navigation lands. Before that repair, the new screens limited the effect: the held-task link is a plain in-page anchor, and the page refreshes every 30 seconds rather than every five seconds while work only waits on a paused worker.

Not tested: unattended operation and whether it fits the ChatGPT subscription terms, a real usage-limit response from the provider, an expired sign-in, LinkedIn collection, and a worker installed on a separate host.

## Watchlist sites, 2 December 2026

An attended run on the [fictional demo](../examples/demo/README.md) checked that each search reads the due Watchlist sites and reports on each. The app ran as a Next.js development server against a new local PostgreSQL 18 database, behind a private HTTPS address; a production build ran the protocol harness and the tour capture against separate disposable databases. Searches ran through the queued worker with Codex CLI 0.171.0, GPT-6.2 Sol at medium effort, signed in with a ChatGPT subscription; every model call below is real. Schedules and notifications stayed off. The Watchlist held real public career sites; their roles were screened against the fictional candidate. Browser checks used Chromium through Playwright at 390 × 844.

| Flow | Result |
| --- | --- |
| Prerequisite: **Search now** with the public source, before this change | Saved a live London service-design role (81 s, 8 web searches, 1 server verification, 1 save). An earlier attempt saved nothing. |
| Full list: a Greenhouse board (64 roles) | The worker step read the board's list itself: 64 open roles, the same count as the board's own list at that moment. Codex screened all 64 and recorded each decision (33 s); none fit the fictional profile. |
| Only new: that check moved back a day and one recorded role deleted | The row said "1 new since yesterday"; the role was screened. |
| Careers page linking to Ashby | The app found the Ashby board on the careers page and read it in full: 31 roles, as on the board. |
| Careers page on another system | The first run showed that Codex's page reader gave role titles without their links, and the assistant reported the page as unreadable. Roles may now be reported without a link; the rerun recorded 39 roles "read by Orbit · may miss roles" with the assistant's note, and screened all 39. |
| Address that does not exist | Recorded by the app as "The site's address was not found" without the assistant; the other due sites were checked in the same search. |
| Not due: a weekly site checked two days earlier | Not frozen into the search and not checked again. |
| Too many new roles | A 129-role first check: 80 roles screened, 49 waited and were screened by the next search. |
| A role already saved by web search | A 95-role board held a London role the web search had saved earlier. The app linked it to that job as saved; no job was saved twice (12 jobs, no repeated link or company/title/place key). |
| Web search unchanged: Watchlist sites off, public search on | Saved two live London roles (141 s, 13 web searches, 3 verifications, 2 saves). No Watchlist check was recorded and the result carried no Watchlist coverage. |

A live Ashby job page passed the server's vacancy verification through the posting in its data block; the previous code refused the same page as too small. The protocol harness passed all 82 checks on a fresh database, including the worker step, guard-refused and unresolvable addresses (which appear nowhere in the model's task data), assistant reports, saved-decision rules and the derived coverage; one check fetches the reserved `example.com` page. The migration applied twice to a fresh database, which stayed neutral with Watchlist sites off, and to the populated demo database. 180 TypeScript and 195 Python tests, type checking, lint (no errors) and the production build passed. A last real search on the final code screened 26 waiting roles and recorded five unreachable sites without the assistant.

At 390 px over the private HTTPS address, every Watchlist state rendered without page errors or horizontal overflow: a first check with roles still to look at, new since yesterday, nothing new, read by the assistant, could not check, not checked yet, and the line shown while Watchlist sites is off. A saved role's link opened its job.

Three independent review rounds by GPT-6.2 Sol found eleven, six and eight issues, and a CodeRabbit review eight more; all were fixed: among them site addresses that reached the model's task data (searches now carry only site IDs), a context section that older direct-API workers rejected, malformed board addresses, saved decisions that could name an unrelated job, partial list reads counted as complete, retries that kept an earlier failure, and the direct model API accepting Watchlist searches it cannot run (it is now refused in settings and when a search is queued).

Not tested: Hermes and the direct API with Watchlist sites, a scheduled search, LinkedIn together with Watchlist sites, other job systems such as Workday, and a role saved from a Watchlist list end to end (no live role on the boards used fitted the fictional profile; the save path is the one the public search used above).

## Dependency security update, 24 November 2026

`npm audit --omit=dev` flagged six packages with 18 advisories: Next.js (critical), the MCP server SDK, Zod, sharp, nanoid and source-map-js. The update moves to Next.js 15.5.29, MCP server SDK 2.3.1, Zod 4.6.7, sharp 0.35.5, nanoid 3.3.20 and source-map-js 1.2.4, each within its current major version. The production scan now reports no vulnerabilities.

Two SDK fixes needed application settings to take effect. `mcp-handler` passes the SDK an already-parsed body, which skips the SDK's request-size limit, so the owner MCP endpoint now bounds bodies at the SDK's 4 MB default, as the worker endpoint already did at 1.5 MB. The SDK's tool-argument element limit is off unless a server sets it; both endpoints now cap one call's arguments at 100,000 array elements and object members.

Checks ran on Node.js 24.19.0 against a disposable local PostgreSQL 18:

- Build, type checking, lint, 130 TypeScript and 189 Python tests passed, and dependency notices were regenerated.
- The protocol harness passed all 50 checks on a fresh database, including owner discovery of the worker-pause tools.
- Two workers' claim tokens made 100 concurrent context reads. Each response contained only its own task.
- Owner MCP requests of 5 MB, and 6 MB streamed without a declared length, were refused with 413. A 3.9 MB request succeeded. Arguments with 100,001 elements were refused before validation on both endpoints.
- On the fictional demo, a real browser (Chromium through Playwright) passed sign-in, a wrong password, saving a role note and reloading, and Pipeline stage filters. Over HTTP, owner tool discovery, worker claim and task context, and refusal of the owner credential on the worker endpoints also passed. Home, CV, Activity and Settings rendered without console errors, and Pipeline and a role page fit a 390 px phone width.

## Operator page and plain search list, 30 November 2026

Operator controls moved from the job seeker's Settings and Activity to **More → Operator** (Tasks, Setup, Run log); Activity → Searches became a plain list, and Resume on Activity's status row lifts a usage-limit pause. Checks ran on a production build against a disposable local PostgreSQL 16 holding the [fictional demo](../examples/demo/README.md) plus 26 synthetic searches, one Codex worker registration and stand-in Codex CLIs (usage limit, missing sign-in, success). No model was called.

| Flow | Result |
| --- | --- |
| Settings → Schedule | Only the schedule and CV suggestions remain. |
| Operator → Setup | Public roles per search saved as 10, kept after reload and after a separate schedule save. |
| Activity → Searches | 20 rows in plain words, no worker text; Show more adds 20 and lands on the first new row. A search with 5 finished evaluations reads "Done · 5 roles checked"; one with 8 of 14 pending reads "Checking roles · 6 of 14". |
| Usage-limit Resume | Paused at the limit, the status row offered Resume and the held search read "On hold". Resume cleared the pause and the requeued search reached Done without a manual reload. |
| Sign-in pause | No Resume on Activity; Operator's Resume worker cleared it. |
| Retry | Retrying a failed search in Operator → Tasks ran it to completion. |
| Old links | `/activity?tab=tasks` and `?tab=runs` redirect to Operator → Tasks and Run log on the visitor's own host; a `#task-` anchor scrolls to the task. |

Against the real database, Resume with one held task the retry rules refuse and one they accept lifted both pauses, requeued only the acceptable task and left the other on hold. Lint (no errors), type checking and 149 TypeScript tests passed, and the 19 tour screenshots were recaptured without browser errors or horizontal overflow. Two independent browser passes (Chromium, 390 × 844 and 1440 × 900) and two code reviews preceded the final build.

Known separately (DEV-140): tab links and the background refresh sometimes do nothing in Chromium. A test showed it also happens with the service worker blocked, so the service worker is not its cause.
## Search review, 1 December 2026

The career-advisor search review (DEV-127) was checked on Node.js 24.19.0 against disposable local PostgreSQL 18 databases holding only the [fictional demo](../examples/demo/README.md), with Codex CLI 0.171.0 signed in with a ChatGPT subscription and GPT-6.2 Sol at medium effort. Before building, one real demo question was answered in 18 s to confirm the existing Codex worker still worked.

Each of the ticket's acceptance flows ran in Chromium at 390 × 844 through the app's own screens, with a real Codex worker unless stated:

| Flow | Result |
| --- | --- |
| Start a review with a note | Six questions grounded in the demo's decisions and interviews were saved in 21 s and appeared first under **Needs you** on Home. |
| Answer and send | A three-change proposal arrived in 17 s, each change with its current value, proposed value and reason. The search settings were byte-for-byte unchanged. |
| Accept two, skip one, apply | Target roles and office locations changed; the skipped preferences note did not. **Activity** named the applied changes. |
| Undo | Every Search and Where value returned to its earlier state; the card said "Changes undone". |
| Hand edit before Apply | After a role was added in Settings, Apply showed "Nothing was applied" and the added role stayed. |
| Assistant stops | With `tests/fixtures/codex-usage-limit.py` standing in for the CLI while drafting, the review showed the paused state and Home the paused assistant. After **Resume worker** and **Retry**, one proposal was delivered on the second attempt with one completion event. |
| Hand edit on Where | A work-mode change saved and showed after reload. |

`npm run verify:protocol` passed 70 checks on a fresh database, 20 of them new: claiming by kind and never receiving a review without asking for it, refusal to complete before output is saved, question and proposal validation, phase separation, the settings fingerprint and its refusal when stale, unchanged settings after a proposal, a recovered attempt that completes without redrafting, replay of identical and refusal of changed completions, progress that keeps no worker-supplied text, and a server-written task summary with no model text in Activity. Applying the migration twice to the demo database was a no-op the second time. Type checking, lint (no errors), 154 TypeScript and 188 Python tests, the build and the privacy scan passed.

An independent browser pass on the tailnet owner preview (production build, Chrome 151, phone and 1280 × 900 desktop) repeated starting, answering, applying two of five changes, Undo, the stale-proposal refusal, Dismiss and the empty-answer error with the real Codex worker. All passed; it found that the empty-answer error sat below the phone viewport, so action errors now scroll into view, and that a pick-several question mixed an all-or-none option with individual ones, so the question instructions now forbid that. One unidentified 404 appeared once on desktop and did not recur.

Not tested: Hermes and direct-API workers (the app starts reviews only on Codex), a real provider usage-limit response, unattended operation, and the paused review on Home with a second Codex worker online.

`tests/search-review-concurrency.test.ts` forces both orders of Apply and a Search save, the same with an older applied review (the former deadlock), Undo on either side of a save, and Schedule and General saves that keep Undo, against PostgreSQL. It runs only when `JOB_SEEKER_DISPOSABLE_DATABASE=true` and `JOB_SEEKER_TEST_DATABASE_URL` name a migrated disposable database, and passed there; the normal suite skips it.

After CodeRabbit's review, a browser recheck on the preview confirmed that the empty-answer error lands inside the phone viewport and that a failed submission (the browser taken offline) keeps the picked answers and typed text.

On 25 December 2026 a later review round was checked on a fresh disposable database with synthetic data and no Codex worker (the assistant's output was written as its task tools would write it). `npm run verify:protocol` passed 90 checks, now including that a questions-phase task is refused a proposal by the phase check and that a recovered attempt gets no settings, CVs, strategy, feedback, answers or note again. `tests/search-review-concurrency.test.ts` passed 10 tests on PostgreSQL 18: for each phase, a submission that waited on a held row until its lease ran out saved nothing while the same wait with a live lease saved; a task with an expired lease showed its review as stopped; and a write PostgreSQL refused was reported by action name and error code only. In Chromium at 390 × 844 on the production build, with the script bundle blocked the start form was shown with a disabled button and could not submit its note; with scripts, a review was started with a note and answered, and none of the 43 requests carried the note or the answers in an address. A proposal task left running with an expired lease showed "stopped responding" on the review page, Home and Settings, and after Dismiss the Activity cards of the closed review offered no Retry, while a review still waiting on a cancelled task kept it. Not tested in this round: a real Codex worker run, a desktop viewport and a screen reader.

## LinkedIn reading rules, 25 December 2026

LinkedIn is read in small paced readings from a home-type connection in the user's country (see [the browser connector](agents.md#browser-connector)). No LinkedIn page was opened and no LinkedIn account was used for any check below. LinkedIn's terms forbid automated reading; these checks show that the rules hold in the code, not that LinkedIn accepts the reading.

- **Rules, with injected time and randomness.** `tests/linkedin-read-pacing.test.ts` covers the settings and their ranges, the per-reading and daily ceilings (also on the half-size days, which never exceed them), the gap, the waking hours to the second and across a clock change, the first pass spread over days, the growing rests, the month's budget, the daily start time (different each day, inside the window, drawn again when unused), and the stored record: only known numbers, stamped with the attempt that reported it. `tests/python/test_linkedin_pace.py` and `tests/python/test_linkedin_sitting.py` cover the worker's waits, long breaks, start wait, hard limits and every stop (check, sign-out, another account, refusal, slow pages, server errors, each ceiling), that no page is retried, that trouble is reported while the browser is still open and survives a failed shutdown, a lost lease or an unreachable app, that the reading's time is a deadline, that the first pass advances in readings of one result page, and that a second opening of a job is counted.
- **The same rules against PostgreSQL.** `tests/linkedin-reading-postgres.test.ts` (31 cases, run by hand against a disposable PostgreSQL 18 with the clock replaced) drives the real claim, progress, completion, failure, sign-in and scheduler-tick code: one reading at a time, also when two workers claim in the same moment; a sign-in and a reading never together, in either order, including a browser that may still be closing; the daily count; a reading that ended without its report ending the day; a retry not counted with the earlier attempt's numbers; a refusal rest starting at the worker's first word; a planned reading queued at its drawn time and closed at claim when it is no longer due; the month's budget; a Search now that reads its other sources when LinkedIn is not allowed and is not hidden by a planned reading; the rest that starts when the owner signs in again after a check; the stored task records holding numbers only; and which searches notify. CI has no database, so it skips this file.
- **Connection rule.** `tests/python/test_linkedin_connection.py` runs the hosted-browser code against a local stand-in for the provider over real HTTP: a session whose connection is not home-type, is in another country or cannot be confirmed is stopped before the browser driver starts; no setting means nothing is asked of the provider; the address is kept only as a keyed tag.
- **Real pointer and wheel input.** `tests/fixtures/verify-linkedin-pace.mjs`, run by the Python suite where a local Chrome is installed, drives the worker's browser driver against a local LinkedIn-shaped page in separate scenarios: every click and scroll arrives as a trusted pointer or wheel event and nothing is pressed or scrolled by script; a title is clicked only when it leads to the requested job; after a refused page, a refused background request or a refusal between two commands nothing more is opened, pressed or scrolled; a translated page, a page naming nobody and a page of another account are not taken as signed in; with the session cookie unchanged the account menu is opened once.
- **The driver against a scripted browser.** `tests/fixtures/verify-linkedin-fake-browser.mjs` needs no Chrome and runs with the clock replaced: a command ends at the time it was given and acts no further; waits are exact and identical on a repeat run; a refusal from `linkedin.com` or a name under it stops the session while one from the content network or another site does not; the account name is kept between pages only while the session cookie is unchanged, is read again when the cookie changes, is missing or cannot be read, and is never carried between pages in a sign-in session; neither the cookie nor its hash appears in anything the driver writes.
- **Reference stack.** `examples/reference-stack/tests/test_render.py` checks that a rendered worker with LinkedIn enabled claims the owner's sign-in with the same rule as the worker command.
- **Hosted browser.** With a real provider account, `--check-connection` reported `homeConnection` and `countryMatches` both true, a start in under one second, a confirmed stop and its throwaway profile removed; without the country setting it refused before asking the provider for anything. The worker's own session code then started a hosted browser on a throwaway profile, confirmed the connection, read the browser's timezone, languages and window, opened no page, confirmed the connection was unchanged 20 seconds later and stopped. The run first failed: the provider answers a profile delete with an empty reply, which lost the report; that is fixed and covered by a test. Traffic, on other public sites: five different sites loaded cold used 18.5 MB; inside one session the first page of a site took 4.1 MB and the next three 0.73, 0.25 and 0.14 MB; a new session on the same kept profile downloaded the first page in full again (7.2 MB), so the profile keeps the sign-in and not the cache. The provider's browser also answered the cookie question the account check relies on (`Network.getCookies`, tried with a made-up cookie on a neutral page).
- **Migration.** `0028_linkedin_read_sessions.sql` applied to an empty database, applied again without error, and replayed by hand, on an empty table and on one with a row, with only "already exists" notices and the row kept.

Not tested: any reading against LinkedIn itself, a real check or refusal from LinkedIn, an account whose LinkedIn language is not English (by design it ends in the safe stop), an independent check of the address the provider gives, LinkedIn's real page weight and cost, whether LinkedIn's navigation always carries the six English labels, whether its pages ever answer a background request with 403 for an ordinary member, and whether its session cookie stays unchanged through a reading. Each of the last three fails towards reading less, and the first readings' records show which happened.

## Boundaries of the evidence

The cloud browser reached the login page, but its post-login automation stopped on a test-selector error; cloud runtime-error logs were not checked. Full authenticated browser flows passed on the local production server. The cloud snapshot preceded the final health metadata/privacy correction and optional derived-credential configuration; final local build, health and credential checks cover those changes.

The ordinary app ran as a production Node.js process against standard PostgreSQL connections. An independently administered PostgreSQL server, a persistent systemd installation, and a separate self-hosted HTTPS reverse proxy were not tested. The Docker and systemd examples are examples, not verified installations.

The direct API adapter has integration tests against a local HTTP fixture; no paid external API-provider flow was run. Hermes adapter lifecycle and readiness were tested without creating a live profile, card, schedule, or configuration. A complete live Hermes deployment is not claimed. LinkedIn account login, cloud browser provisioning, real collection, and recovery were not exercised for this public release.

Public search remains exploratory. Configured-source enumeration, complete or incremental coverage, and general evaluation accuracy are not claimed. The question test does not establish search, evaluation, or provider parity.

All temporary Vercel projects and the disposable Neon branch/databases were deleted, and their absence was verified. Existing production resources and live agent configuration were not changed.

See [capability status](project-status.md), [operations](operations.md), and [the worker protocol](worker-protocol.md) for the reproducible checks and remaining limits.
