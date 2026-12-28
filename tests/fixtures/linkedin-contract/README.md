# What the worker sends the app about a LinkedIn reading

These files are the calls a real run of the worker sent, kept so that both
sides test against the same thing. The worker's tests produce them and check
that it still sends exactly this; the app's tests load them and check what the
app decides from them. A change on one side that the other does not follow
fails a test.

They come from `tests/python/test_linkedin_reader_session.py`. Each run there
is the whole worker (the runner, the collector or the sign-in, the browser
session, the Node reader, and the worker's real clients for the app) between
two local stand-ins: a scripted browser in place of Chrome and LinkedIn, and a
small HTTP server in place of the app. No file holds a real name, address,
cookie or country: the account is the fixture's made-up one, the country is
`zz`, and the ids are fixture ids.

## Shape

Each file is one call, or a list of calls in the order they were sent:

```json
{"call": "<task call or tool name>", "arguments": { ... }}
```

- A task call (`progress`, `complete`, `fail`) has the request body the worker
  posted to `/api/worker/tasks/<id>/<call>`, without the claim token.
- A tool call (`record_linkedin_scan_stop`, `finish_linkedin_signin`) has the
  tool's arguments as posted to `/api/worker/mcp`, with the `task_id` and
  `attempt` the worker's client adds.

## Files

| File | The run | Calls |
|---|---|---|
| `finished-reading.json` | A hosted browser reads one result page and one job, and the provider confirms the stop. | the last `progress`, `complete` |
| `deadline-reading.json` | A local browser; the app's `deadlineAt` comes before the job page could be read. | the `time_budget` stop, the last `progress`, `complete` |
| `refusal-after-last-page.json` | LinkedIn refuses a request after the reader's last answer; the worker's last question finds it. | the stop call, `complete` |
| `refusal-then-check.json` | LinkedIn refuses a request while the first result page is being read, and the tab then goes to a check, which the worker's last question finds. Every call arrives. | three stop calls in the order sent (`source_backoff`/`refused` for `fresh`; `authentication_required`/`challenge` for `fresh`, then for `backfill`), then `complete`, whose record ends on the check and names the refusal as `earlierTrouble` |
| `refusal-then-check-final-only.json` | The same reading when no stop call gets through. | `fail` (waiting for the owner), whose checkpoint holds the same record: `challenge` with `earlierTrouble: "refused"` |
| `trouble-while-closing.json` | A reading that read its page and its job; the last question is answered and clear; LinkedIn refuses a request while the reader's tab is closing. | the stop call (`source_backoff`/`refused`), then `complete` with `finalCheck: "trouble"` |
| `tab-open.json` | The reader answered but the local tab did not confirm closure. | `complete` with `finalCheck: "unanswered"` and `browserClosed: false` |
| `sign-out-then-refusal.json` | LinkedIn signed out, then refused a request. | Both sign-in stops, a refusal and `complete` with `earlierTrouble: "refused"` |
| `public-stage-failed.json` | A mixed search hands over a completed reading before the public stage fails. | `progress` and `fail` with the remaining budget and the same reading |
| `reader-gone.json` | A reading that went well, whose reader died before the worker's last question. | `complete`, with no trouble, `finalCheck: "reader_gone"` and `browserClosed: false` |
| `connection-not-held.json` | A hosted reading that went well; the provider's report read before the browser stopped says the connection is not home-type any more. | `complete`, with no trouble and `connection.held: false` |
| `challenge-final-checkpoint.json` | The first page is a check, and every stop call fails. | `fail` |
| `uncertain-shutdown.json` | A hosted reading goes well, then the provider does not confirm the stop. | the stop calls, `fail` |
| `shutdown-checkpoint-second-attempt.json` | Attempt 2 is handed attempt 1's stored record in its checkpoint and is stopped before it starts. | `fail` |
| `shutdown-checkpoint-second-attempt-own-record.json` | The same, stopped while the reading was being prepared: it sends its own record of having read nothing. | `fail` |
| `signin-connected.json` | A sign-in in a hosted browser (`browser_closed: true, swept: true`), then one in a local browser (`browser_closed: true, swept: false`). | `finish_linkedin_signin` twice |
| `signin-fresh-connected.json` | A hosted sign-in the app asked to see happen (`mode: "fresh"`): the worker removes the session cookie, sees LinkedIn's sign-in page, hands over the link, and the account signs in. | `finish_linkedin_signin` (`connected`, both `true`) |
| `signin-failed-before-sweep.json` | A hosted sign-in on a worker with no country set: nothing is asked of the provider. | `finish_linkedin_signin` (`failed`, `browser_closed: true, swept: false`) |
| `signin-local-tab-open.json` | A local sign-in whose reader could not confirm its tab closed. The account is still saved. | `finish_linkedin_signin` (`connected`, `browser_closed: false, swept: false`) |

## Fields the app decides from

- `stopReason` and `trouble` in a reading's record are the worst trouble the
  reading met (a check or another account, then a sign-out, then a refusal,
  then slow or failing answers). `earlierTrouble` is there only when a worse
  trouble replaced a milder one, and names the milder one.
- `finalCheck` is `clear` only when the worker's last question was answered,
  showed no trouble, and nothing was seen until the reader's tab closed.
- `connection.held` is `true` when the provider's last report still met the
  requirement, `false` when it contradicted it, and `null` when it could not
  be read (always `null` for a local browser).
- Every `finish_linkedin_signin` call says `browser_closed` (this session's
  own browser is confirmed gone, or it started none) and `swept` (this worker
  finished stopping any hosted sign-in browser an earlier session left on the
  profile; always `false` for a local browser).

## Changing them

Regenerate after a deliberate change to what the worker sends, then review
the diff and update the app's tests with it:

```sh
COMPASS_UPDATE_LINKEDIN_CONTRACT=1 python3 -m unittest tests.python.test_linkedin_reader_session
```

Without that switch the same command compares each run with its file. The
files are identical on Python 3.11 and 3.14 and on Node 22 and 24.

One value is made fixed before a file is written or compared: `startSeconds`
(how long the provider really took to start the hosted browser) is written as
`0.0`. Everything else is exact, because the reader runs on its test clock
with a fixed random sequence and the worker's waits are counted, not waited.
That also means `seconds` in these records counts only the worker's own waits,
and `responses.pages` is 0 because the scripted browser reports no page
answers; neither is typical of a real reading.
