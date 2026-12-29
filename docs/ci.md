# Continuous integration

The active [GitHub Actions workflow](../.github/workflows/ci.yml) runs lint, type checking, TypeScript and Python tests, privacy scanning, dependency-notice verification, and a production build. It uses Node.js 22 and Python 3.11 and requires no deployment credentials.

It runs on pushes and pull requests using temporary PostgreSQL services for database checks. The services and the browser workspace are discarded after each run. The workflow needs no deployment or provider credentials.

| Check | What it catches |
| --- | --- |
| ESLint and TypeScript | Code errors and incompatible types |
| Vitest and Python unittest | Regressions in app, adapter, and reference-setup contracts |
| Privacy scan | Known secret patterns and forbidden private files |
| Dependency notices | A notice manifest that differs from the lockfile |
| Production build | A Next.js application that cannot build |
| Fresh database migrations | Migration ordering and repeatability on PostgreSQL 15 and 18 |
| Browser navigation | A click that fails to reach its destination in the signed-in production build |

The workflow is enabled in this repository. To enable it in a copy or fork:

1. Allow GitHub Actions in the repository's **Settings → Actions → General**.
2. Keep `.github/workflows/ci.yml` in place, or restore it from the [workflow example](../examples/github-actions/ci.yml).
3. Commit and push with permission to update workflow files. For a fine-grained GitHub token, grant **Contents: Read and write** and **Workflows: Read and write** for this repository. **Actions: Read** also lets an operator inspect runs. A classic token instead needs the `workflow` scope as well as repository access. See [GitHub's workflow-file permissions](https://docs.github.com/en/rest/repos/contents#create-or-update-file-contents).
4. Open the repository's **Actions** tab and verify the first run succeeds. Optionally make the `verify` job a required pull-request check in your branch rules.

No Vercel, Neon, or model keys need to be added to GitHub for these checks. The file under `examples/github-actions/` is a copyable template; GitHub executes the file under `.github/workflows/`.

The workflow uses a read-only repository token. The credential used to publish workflow changes is separate and is not supplied to CI jobs. See the [Actions runs](https://github.com/danibendi/job-seeker/actions/workflows/ci.yml) for current results and [release verification](verification-results.md) for the validation history.

Run the equivalent checks locally:

```sh
npm ci
python -m pip install -e '.[test]'
npm run verify
python -m unittest discover -s tests/python -p 'test_*.py'
python -m unittest discover -s examples/reference-stack/tests -p 'test_*.py'
npm run privacy:scan
npm run licenses:generate
git diff --exit-code -- THIRD_PARTY_NOTICES.json
npm run build
```

## Browser navigation

Browser navigation uses Chromium at 1280 × 900 and 390 × 844. It checks that the login card is centred in the window, signs in, switches the Activity tabs 30 times per width, and checks Parent search and Held task on Operator → Tasks, the Operator tabs, a role link, browser Back, the menu destinations, and Retry. It also opens task links directly, taps a phone CV proposal on a page whose scripts arrive late, and checks where a refused Search now gives its reason. From that reason it switches a source on, goes back, queues a search and cancels it. Each click has eight seconds to reach its expected state. The step log names the click, and a test failure saves a screenshot in the `browser-navigation-screenshots` artifact. Failed tests have zero retries.

To run the same check locally, start a fresh, empty disposable PostgreSQL database on loopback. Use a clean checkout with no deployment environment files or credentials. The URL below uses a local PostgreSQL instance configured like the CI service. Adjust the port, role, and database name to match your disposable instance.

```sh
npm ci
npx playwright install chromium
export DATABASE_URL=postgresql://ci@127.0.0.1:5432/job_seeker
export JOB_SEEKER_DISPOSABLE_DATABASE=true
export JOB_SEEKER_DEMO_SEED=I_UNDERSTAND_THIS_REQUIRES_AN_EMPTY_DISPOSABLE_DATABASE
export COMPASS_WORKERS_JSON='[]'
export JOB_SEEKER_LOGIN_PASSWORD="$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')"
npm run setup
node scripts/demo-data.mjs
node tests/browser/seed-navigation.mjs
npm run build
npm run test:browser
```

On a Linux host that lacks Chromium's system dependencies, use `npx playwright install --with-deps chromium`. Playwright starts and stops the production server on `127.0.0.1:3177`, prints the same steps as CI, and saves failure screenshots under `test-results/`. Start with a fresh database for each run because Retry changes the fictional requests. Activity reloads between rounds so the first click on a fresh page is exercised. Retry runs after the navigation steps to keep queued-work refreshes from rescuing stalls.
