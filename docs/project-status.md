# Capability status

This file distinguishes shipped code from end-to-end evidence. See [initial release verification](verification-results.md) for the exact tested environment and flows.

`npm run verify:protocol` reproduces the local HTTP/database task-protocol checks on an empty disposable database. Its exact safety contract is documented in [operations](operations.md). Provider and browser claims still require separate evidence.

| Area | Current public status | Evidence required before a stronger claim |
| --- | --- | --- |
| Manual app | Fresh migration, onboarding, login, manual jobs/CVs, desktop and phone flows verified | Broader interview, strategy, and document-upload browser coverage |
| Ordinary Node/PostgreSQL | Production Node server and PostgreSQL connection verified | Independently administered PostgreSQL, self-hosted HTTPS and supervised restart |
| Vercel/Neon | Disposable Next.js deployment, Neon connection, health, login API and MCP verified | Complete hosted browser flow and runtime-error log review |
| Owner MCP | Real initialize/discovery, read/write and bearer rejection verified | Each operator’s own MCP client connection |
| Queued worker | Packaged API/Codex/Hermes adapters and shared HTTP lifecycle verified. Codex on a ChatGPT subscription completed a public search, stored-listing evaluations and questions, and held work at a simulated usage limit ([24 November 2026](verification-results.md#codex-on-a-chatgpt-subscription-24-november-2026)) | Live API and Hermes flows; unattended Codex operation on a separate host; a real provider usage-limit or expired sign-in; runtime cancellation for each provider |
| Saved-posting re-checks | Before each search, the app re-fetches the postings of roles to review, saved for later or shortlisted (once a day, no model) and moves closed ones, or ones not seen open for 30 days, to Closed with Bring back. LinkedIn postings are not fetched (only the 30-day rule applies to them); roles the owner added move only when their posting is confirmed closed. Checked against live public postings and a blocking site on a local demo (1 December 2026) | LinkedIn posting checks (follow-up to LinkedIn reading); a hosted run inside a 60-second serverless limit with many saved roles |
| Watchlist sites | Each search checks the due Watchlist sites when the operator switch is on. The app reads the full public job list of Greenhouse, Lever and Ashby boards itself (directly or through a careers page linking to one); the assistant reads other sites, marked “may miss roles”. Every check and every role seen is recorded with its decision. Codex on a ChatGPT subscription read a Greenhouse board, an Ashby board behind a careers page and another careers page on the demo ([2 December 2026](verification-results.md#watchlist-sites-2-december-2026)) | Hermes and direct API runs; other job systems such as Workday; closing roles that leave a list |
| Public web discovery | Exploratory only | A bounded connector registry with durable page/ID coverage, pause/resume, failure visibility, and reference-set equality |
| LinkedIn/browser collection | Optional provider-specific integration | Own-account identity check, login recovery, bounded resume, list/detail evidence and new/changed-only evaluation |
| Phone notifications | Web Push to the browser's own push service; turn on, test, problems-only devices, search, answer and pause messages verified in Chrome on Linux against Google's push service | A real Android phone, an iPhone added to the Home Screen, Firefox, Edge and Safari on a Mac |
| Multi-user hosting | Not supported | Out of scope; deploy one isolated instance per person |

The repository includes unit and integration tests for important contracts. Those tests do not prove a provider account, live browser, external model, deployed queue, or complete source scan. Release notes should name the exact recipe, versions, and flows tested, and should use `not tested` for anything that was not exercised.
