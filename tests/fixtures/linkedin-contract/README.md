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
| `challenge-final-checkpoint.json` | The first page is a check, and every stop call fails. | `fail` |
| `uncertain-shutdown.json` | A hosted reading goes well, then the provider does not confirm the stop. | the stop calls, `fail` |
| `shutdown-checkpoint-second-attempt.json` | Attempt 2 is handed attempt 1's stored record in its checkpoint and is stopped before it starts. | `fail` |
| `shutdown-checkpoint-second-attempt-own-record.json` | The same, stopped while the reading was being prepared: it sends its own record of having read nothing. | `fail` |
| `signin-connected.json` | A sign-in in a hosted browser, then one in a local browser. | `finish_linkedin_signin` twice |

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
