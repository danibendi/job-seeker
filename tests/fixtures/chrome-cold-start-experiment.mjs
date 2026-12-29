// EXPERIMENT ONLY: starts Chrome as the checks do and prints how long its debugging port took.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitForDebuggingPort } from './chrome-start.mjs';
const [chromeBin, label] = process.argv.slice(2);
const profile = await mkdtemp(join(tmpdir(), 'chrome-cold-'));
const chrome = spawn(chromeBin, ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', '--window-size=1366,900',
  '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage', `--user-data-dir=${profile}`, 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'] });
let diagnostics = '';
chrome.stderr.setEncoding('utf8');
chrome.stderr.on('data', chunk => { diagnostics += `${Date.now()} ${chunk}`; });
const exited = new Promise(resolve => chrome.once('exit', resolve));
process.env.LINKEDIN_CHECK_LABEL = label;
try {
  const { waitedMs } = await waitForDebuggingPort({ chrome, profile, diagnostics: () => diagnostics, limitMs: 120_000 });
  console.log(`${label} ${waitedMs}`);
} catch (error) { console.log(`${label} FAILED ${error.message.slice(0, 300)}`); }
chrome.kill('SIGKILL'); await exited; await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
