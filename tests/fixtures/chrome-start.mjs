// How the real-Chrome checks wait for the local Chrome they started to open
// its debugging port, and what they say when it does not.
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Lines every headless Chrome prints on a machine without a usable session
// bus (CI runners). They fill the output and say nothing about a failure.
const BUS_NOISE = /^\[[\d:/.]+:ERROR:dbus\/[\w./]+:\d+\] Failed to connect to the bus: /;

// How long a check waits for Chrome to start. On a fresh CI runner the first
// Chrome start of the run does one-time setup: measured at 0.5 to 6.6 seconds
// (29 December 2026), and twice it passed the earlier 15 seconds. Every later
// start took 0.1 to 0.2 seconds, and starts with the disk cache dropped about a
// second, so the wait is generous for the first start only.
export const CHROME_START_MS = 60_000;

/** Chrome's own output without the bus noise: its last `limit` characters. */
export function chromeLog(text, limit = 800) {
  return text.split('\n').map(line => line.trimEnd()).filter(line => line && !BUS_NOISE.test(line))
    .join('\n').slice(-limit);
}

/**
 * Waits until Chrome names its debugging port in the profile, for at most
 * `limitMs`. Returns the port and how long it took. Fails with what is known:
 * how long it waited, whether Chrome exited (its code or signal), and Chrome's
 * own output.
 */
export async function waitForDebuggingPort({ chrome, profile, diagnostics, limitMs = CHROME_START_MS }) {
  const started = Date.now();
  for (;;) {
    if (chrome.exitCode !== null || chrome.signalCode !== null) break;
    try {
      const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
      if (port) { await note({ ok: true, waitedMs: Date.now() - started, log: chromeLog(diagnostics(), 300) }); return { port, waitedMs: Date.now() - started }; }
    } catch {}
    if (Date.now() - started >= limitMs) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const detail = { waitedMs: Date.now() - started, exited: chrome.exitCode ?? chrome.signalCode ?? null,
    log: chromeLog(diagnostics()) };
  await note({ ok: false, ...detail });
  throw new Error(`chrome_start_failed:${JSON.stringify(detail)}`);
}

// EXPERIMENT ONLY: records every start for the CI timing experiment.
async function note(entry) {
  if (!process.env.LINKEDIN_CHECK_CHROME_TIMES) return;
  await appendFile(process.env.LINKEDIN_CHECK_CHROME_TIMES, JSON.stringify({ at: new Date().toISOString(),
    check: process.env.LINKEDIN_CHECK_LABEL ?? process.argv[1]?.split('/').pop(), ...entry }) + '\n');
}
