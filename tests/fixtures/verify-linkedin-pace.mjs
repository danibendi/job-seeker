// Runs the real LinkedIn reader against a LinkedIn-shaped test page in a real
// browser and checks how it behaves: wheel scrolling, pointer clicks on the
// job in the list, reading from the pane beside the list, the fall-backs, and
// the stops. No request leaves the browser: every address under the reserved
// test host is answered here, and the reader refuses any other host.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ACCOUNT_NAME, CHECKPOINT_INDEX, FIRST_JOB_ID, OWN_PAGE_INDEX, REFUSED_JOB_ID, RESULT_COUNT,
  STALE_PANE_INDEXES, TEST_ORIGIN, fixturePage, jobFor, refusedPage } from './linkedin-shaped-page.mjs';

const fail = (code, detail) => { throw new Error(detail === undefined ? code : `${code}:${JSON.stringify(detail)}`); };
const idAt = index => String(FIRST_JOB_ID + index);

/**
 * `endpoint` is a browser's debugging address. `scale` shrinks the reader's
 * waits (1 is the real pace). Returns the timing record of the run: numbers
 * only, no page content.
 */
export async function runPaceCheck({ endpoint, transportPath, scale = '0.02', seed = '7', commandTimeoutMs = 60_000 }) {
  let address = endpoint;
  if (/^https?:/.test(address)) {
    const discovery = new URL(address);
    discovery.pathname = discovery.pathname.replace(/\/$/, '') + '/json/version';
    address = (await (await fetch(discovery, { signal: AbortSignal.timeout(20_000) })).json()).webSocketDebuggerUrl;
  }
  const socket = new WebSocket(address);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('browser_connect_failed')), { once: true });
  });
  let sequence = 0, pageSession = null, served = 0;
  const pending = new Map();
  const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) return reject(new Error('cdp_closed'));
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Fetch.requestPaused' && message.sessionId === pageSession) {
      const url = new URL(message.params.request.url);
      const refused = url.pathname === `/jobs/view/${REFUSED_JOB_ID}/`;
      served += 1;
      cdp('Fetch.fulfillRequest', {
        requestId: message.params.requestId, responseCode: refused ? 429 : 200,
        responseHeaders: [{ name: 'content-type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(refused ? refusedPage() : fixturePage()).toString('base64'),
      }, pageSession).catch(() => {});
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error('cdp_failed')); else request.resolve(message.result);
  });
  socket.addEventListener('close', () => {
    for (const request of pending.values()) request.reject(new Error('cdp_closed'));
    pending.clear();
  });

  const { targetInfos } = await cdp('Target.getTargets');
  const blank = targetInfos.filter(item => item.type === 'page' && item.url === 'about:blank');
  if (blank.length !== 1) fail('startup_page_missing', blank.length);
  ({ sessionId: pageSession } = await cdp('Target.attachToTarget', { targetId: blank[0].targetId, flatten: true }));
  await cdp('Fetch.enable', { patterns: [{ urlPattern: TEST_ORIGIN + '/*', requestStage: 'Request' }] }, pageSession);
  const inPage = async expression => (await cdp('Runtime.evaluate', { expression, returnByValue: true }, pageSession)).result.value;
  const tally = async () => JSON.parse(await inPage(`sessionStorage.getItem('tally')`) || '{}');

  // The reader gets exactly what the worker gives it, plus the test settings.
  const transport = spawn(process.execPath, [transportPath], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { PATH: process.env.PATH, NODE_ENV: 'test', COMPASS_TEST_LINKEDIN_ORIGIN: TEST_ORIGIN,
      COMPASS_TEST_PACE_SEED: String(seed), COMPASS_TEST_PACE_SCALE: String(scale) },
  });
  const transportExited = new Promise(resolve => transport.once('exit', resolve));
  const replies = [];
  let buffered = '', wake = null;
  transport.stdout.setEncoding('utf8');
  transport.stdout.on('data', chunk => {
    buffered += chunk;
    while (buffered.includes('\n')) {
      const boundary = buffered.indexOf('\n');
      replies.push(JSON.parse(buffered.slice(0, boundary)));
      buffered = buffered.slice(boundary + 1);
    }
    wake?.();
  });
  const record = { scale: Number(scale), commands: [] };
  const command = async value => {
    const started = Date.now();
    transport.stdin.write(JSON.stringify(value) + '\n');
    while (!replies.length) {
      if (Date.now() - started > commandTimeoutMs) fail('transport_timeout', value.op);
      await new Promise(resolve => { wake = resolve; setTimeout(resolve, 250); });
    }
    const reply = replies.shift();
    if (!reply.ok) fail('transport_failed', { op: value.op, error: reply.error });
    const result = reply.result || {};
    if (value.op !== 'connect') {
      if (!result._pace || !result._response) fail('pace_record_missing', value.op);
      if (result._pace.scriptClicks !== 0 || result._pace.scriptScrolls !== 0) fail('scripted_input_used', { op: value.op, pace: result._pace });
      record.commands.push({ op: value.op, ms: Date.now() - started, via: result.via ?? null, reading: result.reading ?? null,
        fromList: result.fromList ?? null, reason: result.reason ?? null, pace: result._pace, response: result._response });
    }
    return result;
  };
  const expectJob = (result, id, via) => {
    const job = jobFor(id);
    if (result.via !== via || result.title !== job.title || result.company !== job.company ||
        result.location !== job.location || result.workMode !== 'Hybrid' || result.closed !== false) {
      fail('job_evidence_wrong', { id, via: result.via, title: result.title, company: result.company, location: result.location });
    }
    // The whole description, including the part behind "… more", and nothing after it.
    if (!result.description.includes('R-' + id) || !result.description.includes('T-' + id) ||
        result.description.includes('B-' + id) || /… (?:more|less)/.test(result.description)) {
      fail('job_description_wrong', { id });
    }
    if (!['glance', 'skim', 'read'].includes(result.reading)) fail('reading_not_recorded', id);
    if (!result.auth?.authenticated || result.auth.identities.join() !== ACCOUNT_NAME) fail('account_not_confirmed', id);
  };

  try {
    const connected = await command({ op: 'connect', endpoint, dedicatedProfile: true });
    if (!connected.reusedStartupTarget || connected.mediaBlocking !== false) fail('connect_wrong', connected);

    const searchUrl = TEST_ORIGIN + '/jobs/search/?keywords=program&start=0';
    const found = await command({ op: 'search', url: searchUrl });
    if (!found.auth?.authenticated || found.auth.identities.join() !== ACCOUNT_NAME) fail('search_account_not_confirmed', found.auth);
    if (found.items.length !== RESULT_COUNT || !found.fullyLoaded || found.exhausted || found.stopReason !== null ||
        found.items.some((item, index) => item.jobId !== idAt(index) || item.title !== jobFor(idAt(index)).title)) {
      fail('search_incomplete', { count: found.items.length, fullyLoaded: found.fullyLoaded, stop: found.stopReason });
    }
    if (found._response.status !== 200 || found._pace.wheelNotches < 10 || found._pace.clicks !== 2) {
      fail('search_input_wrong', { pace: found._pace, response: found._response });
    }

    // Three jobs on the list, read the way the worker asks for any job. The
    // reader opens each from the list with the pointer: further down, near the
    // end, then back up.
    for (const index of [3, 19, 8]) {
      const opened = await command({ op: 'details', jobId: idAt(index) });
      if (opened.fromList !== 'opened' || opened.leftResults !== false) fail('pane_not_opened', { index, fromList: opened.fromList });
      expectJob(opened, idAt(index), 'pane');
      if (new URL(opened.sourceUrl).pathname !== `/jobs/view/${idAt(index)}/` || opened._pace.clicks !== 2) {
        fail('pane_evidence_wrong', { index, pace: opened._pace });
      }
    }
    const missing = await command({ op: 'open_job', jobId: '4455999999' });
    if (missing.opened !== false || missing.clicked !== false || missing.reason !== 'card_missing' ||
        missing._pace.clicks !== 0) fail('missing_card_clicked', missing.reason);

    // A click that opens the job's own page is read there, and says it left the list.
    const ownPage = await command({ op: 'details', jobId: idAt(OWN_PAGE_INDEX) });
    if (ownPage.fromList !== 'opened' || ownPage.leftResults !== true) fail('own_page_not_reported', ownPage.fromList);
    expectJob(ownPage, idAt(OWN_PAGE_INDEX), 'page');

    // With no list on screen the job's own address is opened directly.
    const direct = await command({ op: 'details', jobId: idAt(22) });
    expectJob(direct, idAt(22), 'page');
    if (direct.fromList !== 'none' || direct._response.status !== 200 || direct._pace.clicks !== 1) fail('direct_read_wrong', direct._pace);

    // A refusal is reported as one: the status, and no job evidence.
    const refused = await command({ op: 'details', jobId: REFUSED_JOB_ID });
    if (refused._response.status !== 429 || refused.auth?.authenticated !== false || refused.auth?.challenge !== true ||
        'description' in refused) fail('refusal_not_reported', { response: refused._response, auth: refused.auth });

    // After a page that did not show the signed-in account, the remembered
    // name is dropped and the account is confirmed afresh (the menu again).
    const again = await command({ op: 'search', url: searchUrl });
    if (again.items.length !== RESULT_COUNT || again._pace.clicks !== 2 ||
        again.auth.identities.join() !== ACCOUNT_NAME) fail('second_search_wrong', again._pace);
    // A click that lands on a security check: reported at once. The reader
    // does not then try the job's own address or anything else.
    const servedBefore = served;
    const checkpoint = await command({ op: 'details', jobId: idAt(CHECKPOINT_INDEX) });
    if (checkpoint.auth?.authenticated !== false || checkpoint.auth?.challenge !== true || 'description' in checkpoint ||
        checkpoint._pace.clicks !== 1 || served !== servedBefore + 1 ||
        (await inPage('location.pathname')) !== '/checkpoint/challenge/') {
      fail('checkpoint_not_reported', { auth: checkpoint.auth, pace: checkpoint._pace, served: served - servedBefore });
    }

    // The address names the clicked job but the pane still shows the one that
    // was there before. The reader must not hand that text back under the new
    // ID: asked directly, it says the pane was not ready; asked to read the
    // job, it falls back to the job's own address and reads the right one.
    for (const index of STALE_PANE_INDEXES) {
      await command({ op: 'search', url: searchUrl });
      const stale = await command({ op: 'details', jobId: idAt(index) });
      if (stale.fromList !== 'pane_not_ready') fail('stale_pane_accepted', stale.fromList);
      expectJob(stale, idAt(index), 'page');
    }
    // After two clicks in a row that did not show the job, the list is left
    // alone for the rest of the session and jobs are opened by address.
    await command({ op: 'search', url: searchUrl });
    const afterFailures = await command({ op: 'details', jobId: idAt(2) });
    expectJob(afterFailures, idAt(2), 'page');
    if (afterFailures.fromList !== 'none' || afterFailures._pace.clicks !== 1) fail('list_still_tried', afterFailures._pace);
    const explicit = await command({ op: 'open_job', jobId: idAt(4) });
    if (explicit.opened !== false || explicit.reason !== 'not_on_results') fail('list_guard_missing', explicit.reason);

    const environment = await command({ op: 'environment' });
    if (typeof environment.timeZone !== 'string' || !Array.isArray(environment.languages) ||
        !(environment.window?.width > 0)) fail('environment_missing', environment);
    record.environment = environment;

    // What the page itself saw. Every wheel turn and click came from real
    // input, and the only things ever clicked were the account button (to
    // open and close its menu: at the start and after each page that did not
    // show the account, not on every page), job titles in the list and
    // "… more" in a description.
    const seen = await tally();
    const clicked = (seen.clicks || []).map(click => click.on).sort();
    const expected = [...Array(6).fill('me'),
      ...[3, 19, 8, OWN_PAGE_INDEX, CHECKPOINT_INDEX, ...STALE_PANE_INDEXES].map(index => 'title:' + idAt(index)),
      ...Array(8).fill('more')].sort();
    if (JSON.stringify(clicked) !== JSON.stringify(expected)) fail('unexpected_clicks', clicked);
    if (seen.clicks.some(click => !click.trusted) || seen.wheelUntrusted !== 0 || seen.oddWheelDeltas !== 0 ||
        seen.wheel < 20 || seen.moves < 60) fail('input_not_real', { ...seen, clicks: seen.clicks.length });
    record.page = { wheelTurns: seen.wheel, wheelTurnsBack: seen.wheelBack, pointerMoves: seen.moves,
      clicks: seen.clicks.length, pagesServed: served };

    transport.stdin.write(JSON.stringify({ op: 'close' }) + '\n');
    return record;
  } finally {
    transport.stdin.end();
    const killTimer = setTimeout(() => transport.kill('SIGKILL'), 3000);
    killTimer.unref();
    await transportExited;
    clearTimeout(killTimer);
    socket.close();
  }
}

async function withLocalChrome(chromeBin, run) {
  const profile = await mkdtemp(join(tmpdir(), 'compass-linkedin-pace-'));
  const chrome = spawn(chromeBin, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', '--window-size=1366,900',
    '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let diagnostics = '';
  chrome.stderr.setEncoding('utf8');
  chrome.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-4000); });
  const chromeExited = new Promise(resolve => { chrome.once('exit', resolve); chrome.once('error', resolve); });
  try {
    let port;
    for (let attempt = 0; attempt < 300 && chrome.exitCode === null && chrome.signalCode === null; attempt++) {
      try {
        port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
        if (port) break;
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!port) throw new Error(`chrome_start_failed: ${diagnostics.trim()}`);
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    chrome.kill('SIGTERM');
    const killTimer = setTimeout(() => chrome.kill('SIGKILL'), 2000);
    killTimer.unref();
    await chromeExited;
    clearTimeout(killTimer);
    // Chrome child processes can finish writing after the main process exits.
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [transportPath, chromeBin] = process.argv.slice(2);
  if (!transportPath || !chromeBin) throw new Error('usage: verify-linkedin-pace.mjs TRANSPORT CHROME');
  const record = await withLocalChrome(chromeBin, endpoint => runPaceCheck({ endpoint, transportPath }));
  process.stdout.write(JSON.stringify({ commands: record.commands.length, page: record.page }) + '\n');
}
