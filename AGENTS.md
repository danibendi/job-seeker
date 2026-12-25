# Contributor instructions

Job Seeker is a one-person-per-deployment application. Keep identity, location, language, provider choices, schedules, and search policy in workspace data or deployment configuration. Do not add a real person's profile, CV, job history, account identifier, host, secret reference, or browser session to source control.

Start with the [product tour](docs/product-tour.md) to understand the screens, [installation](docs/installation.md) for the minimal app, and the [reference stack](docs/reference-stack.md) for the complete Neon/Vercel/Hermes wiring. The [fictional demo](examples/demo/README.md) is the reproducible source of the tour's screenshots; seed it only into an explicitly disposable empty database.

Use Node.js 22–24 and Python 3.11 or newer. Install JavaScript dependencies with `npm ci`. Keep Vitest at no more than two workers; `vitest.config.ts` owns that limit. Run targeted tests while developing, then `npm run verify` and the relevant Python tests. Browser-facing changes need an end-to-end browser check.

Fresh databases must migrate to the neutral `owner` workspace with onboarding incomplete, all schedules disabled, no sources selected, and no executor assigned. Migrations must be repeatable and preserve existing records. Do not run personal seed scripts. Synthetic examples must be obviously fictional and opt-in.

Use `scripts/lib/env-file.mjs` for protected env files: write every value with `quoteEnvValue` and read files with `parseEnvFile`, which splits them and expands `$NAME`, `${NAME}` and `${NAME:-default}` references exactly as Next.js does. Next.js reads them with `@next/env`, which expands `$` in every quoting style (single quotes included) and removes only the backslash in `\$`; inside double quotes it turns `\n` and `\r` into line breaks and keeps every other backslash, so `\"` and `\\` are not escapes. A JSON-quoted or hand-escaped value is therefore unsafe. `quoteEnvValue` escapes each `$` and picks a quote character the value does not contain (or no quotes when that is safe), so bcrypt hashes and JSON such as a worker list round-trip; it throws instead of writing a value it cannot represent, such as one with a NUL character or with every quote character and a line break. `parseEnvFile` resolves references against `process.env` (or the `env` it is given, which it never modifies) and then the file, and gives a variable the process environment already sets that value, expanded, as Next.js does; so callers merge its result over the process environment, and pass `{ env: {} }` to read a file on its own. Change a variable in a file with `setEnvValue`, which replaces the assignment the loader keeps. `npm run setup` reads the names it writes or decides on from their own assignments (`fromFile`), checks that the file keeps each value it writes, and migrates from that file with the exported variables except the ones it wrote. Once a value is expanded it can reach any output, so every script that reads an env file prints its messages through `createRedactor` in `scripts/lib/redact.mjs`, which masks text that references brought in, the file's values and secret-named environment values. Masking cannot catch every encoding, so a child whose output may quote configuration (drizzle-kit) runs through `runRedacted` with its output hidden unless the operator asks for it (`db:migrate --show-output`). `db:migrate` also checks the connection string and `PG*` settings with the PostgreSQL driver in exactly the environment drizzle-kit gets, and names only the variable when the driver rejects them. `parseEnvFile` refuses a file whose references loop, which Next.js cannot load, and stops a value after 4,000 substitutions or once expanding has grown it by more than 1 MiB with a reference left, below where Next.js runs out of stack. Test generated values through `@next/env`, not only through the local parser.

Keep the app usable without an agent, Hermes, Codex, Browser Use, Docker, Neon, Vercel, or a secret manager. Environment variables and protected files are the baseline credential mechanism. Maintain separate authority for owner MCP, workers, scheduler, task attempts, and collectors.

Do not claim complete source coverage from general web search. Describe it as exploratory unless a connector durably enumerates a bounded source, records progress and failures, and verifies the observed ID set. An adapter's configuration check proves only that local configuration is valid. Watchlist sites on Greenhouse, Lever or Ashby, whose full public lists the app reads itself (`src/lib/watchlist-sources.ts`), are the only Watchlist sites that may be called complete; a site the assistant reads may miss roles.

Never print or commit secret values. Setup and diagnostic output may include versions, timestamps, enabled/disabled states, HTTP status, and counts. It must omit connection strings, hashes, tokens, candidate IDs, profile names, and private URLs.

Run `npm run privacy:scan` and regenerate `THIRD_PARTY_NOTICES.json` with `npm run licenses:generate` before a release. Publishers should also pass a protected `--deny-terms-file` containing private names, usernames, hosts, tenant IDs, and paths from the source deployment. The scanner allows those extra terms only in the exact compatibility SQL migrations; do not expand that exception to application code, generated snapshots, tests, or examples.

Before changing worker behavior, read `docs/worker-protocol.md`. Before changing integration guidance, read `docs/agents.md`. Keep compatibility aliases documented until a migration removes them deliberately.


## Shipping and deployments

“Ship it” means use `babysit-pr` for current-base review, validation, PR review
and merge. Read [deployment policy](docs/deployment-vercel-neon.md) before merging.
This reusable repository has no shared production installation: merging does not
authorize changing any operator's app, database, worker host or schedule. Include
production release only when a specific deployment and its authority are part of
the request or already established operator policy. An operator's Git-linked
Vercel project may release automatically on merge; inspect that trigger and its
prerequisites before merging when such a deployment is in scope.

Fetch and review intervening base commits for their effect on the design, behavior,
migration history and integration contracts. Incorporate compatible changes,
repeat affected validation and tell the requester when the impact is significant.
A conflict-free merge alone is insufficient. Publish no personal deployment IDs,
hosts, secret-manager references, private URLs or verification data in this public
repository. Keep operator-specific release records outside source control.
