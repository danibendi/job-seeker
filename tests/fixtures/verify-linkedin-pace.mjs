// Runs the real LinkedIn reader against a LinkedIn-shaped test page in a real
// browser and checks how it behaves: wheel scrolling, pointer clicks on the
// job in the list, reading from the pane beside the list, what it does when a
// control cannot be reached, how it tells who is signed in, and how it stops.
// No request leaves the browser: every address under the reserved test hosts
// is answered here, and the reader refuses any other host.
//
// Each scenario runs in its own browser with its own reader, because a
// refusal, a check or a page that does not show whose account it is ends a
// reader's session for good.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { waitForDebuggingPort } from './chrome-start.mjs';
import { ACCOUNT_NAME, CHECKPOINT_INDEX, CHECK_WHILE_READING_INDEX, CHECK_WORDS, COVERED_MORE_INDEX, DECOY_TITLE_INDEX, ELSEWHERE_ORIGIN,
  FIRST_JOB_ID, OTHER_ACCOUNT_NAME,
  OWN_PAGE_INDEX, OWN_SUBDOMAIN_ORIGIN, REFUSED_JOB_ID, REFUSED_PANE_INDEX, RESULT_COUNT, STALE_PANE_INDEXES,
  TRACKED_STALE_PANE_INDEX, ELSEWHERE_BASE_INDEX, LATE_FORM_MS, LATE_NAVIGATION_MS, TEST_ORIGIN, UNSHOWN_TAIL_INDEX, VARIANTS, fixturePage, jobFor, refusedPage } from './linkedin-shaped-page.mjs';

const fail = (code, detail) => { throw new Error(detail === undefined ? code : `${code}:${JSON.stringify(detail)}`); };
const idAt = index => String(FIRST_JOB_ID + index);
const searchFor = words => `${TEST_ORIGIN}/jobs/search/?keywords=${words}&start=0`;
const searchUrl = searchFor('program');
// Made-up session cookie values for the test site: no real session looks like these.
const SESSION_COOKIE = 'fixture-session-cookie-A-0f3a91c27d';
const OTHER_SESSION_COOKIE = 'fixture-session-cookie-B-55e08b146a';

/**
 * Starts the reader against a browser's debugging address and hands `run` the
 * means to drive it. `scale` shrinks the reader's waits (1 is the real pace).
 * `expectedAccount` is the account the worker tells the reader to expect, as
 * it does for every reading; `null` leaves it out.
 */
async function withReader({ endpoint, transportPath, scale = '0.02', seed = '7', commandTimeoutMs = 60_000,
  expectedAccount = ACCOUNT_NAME }, run) {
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
  let sequence = 0, pageSession = null;
  // What the browser asked for: pages of the test site (and which), requests
  // to another site, to a name under the test site, and for a job's text.
  // `offsite`: the test site's Jobs page sends the browser to the same
  // page (`offsite` names its variant) on another site.
  const served = { documents: 0, paths: [], elsewhere: 0, subdomain: 0, jobText: 0, unanswered: 0, offsite: null };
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
      let responseCode = 200, body = fixturePage(), headers = [];
      if (served.offsite && url.origin === TEST_ORIGIN && url.pathname === '/jobs/') {
        [responseCode, body] = [302, ''];
        headers = [{ name: 'location', value: `${ELSEWHERE_ORIGIN}/jobs/offsite/?keywords=${served.offsite}` }];
      } else if (url.origin === ELSEWHERE_ORIGIN && url.pathname === '/jobs/offsite/') {
        served.paths.push('offsite');
      } else if (url.origin === ELSEWHERE_ORIGIN) {
        served.elsewhere += 1;
        [responseCode, body] = [403, ''];
      } else if (url.origin === OWN_SUBDOMAIN_ORIGIN) {
        served.subdomain += 1;
        [responseCode, body] = [999, ''];
      } else if (url.pathname.startsWith('/voyager/api/jobs/')) {
        served.jobText += 1;
        [responseCode, body] = [429, ''];
      } else {
        served.documents += 1;
        served.paths.push(url.pathname);
        if (url.pathname === `/jobs/view/${REFUSED_JOB_ID}/`) [responseCode, body] = [429, refusedPage()];
      }
      cdp('Fetch.fulfillRequest', {
        requestId: message.params.requestId, responseCode,
        // Chrome knows no phrase for 999 and wants one spelled out.
        ...(responseCode === 999 ? { responsePhrase: 'Request denied' } : {}),
        responseHeaders: [{ name: 'content-type', value: 'text/html; charset=utf-8' },
          { name: 'access-control-allow-origin', value: '*' }, ...headers],
        body: Buffer.from(body).toString('base64'),
      }, pageSession).catch(() => { served.unanswered += 1; });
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
  const readerTab = blank[0].targetId;
  ({ sessionId: pageSession } = await cdp('Target.attachToTarget', { targetId: readerTab, flatten: true }));
  await cdp('Fetch.enable', { patterns: [TEST_ORIGIN, ELSEWHERE_ORIGIN, OWN_SUBDOMAIN_ORIGIN]
    .map(origin => ({ urlPattern: origin + '/*', requestStage: 'Request' })) }, pageSession);
  const inPage = async (expression, awaitPromise = false) =>
    (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, pageSession)).result.value;
  // A page that received no input at all has kept no tally yet.
  const tally = async () => ({ wheel: 0, wheelBack: 0, wheelUntrusted: 0, moves: 0, clicks: [], turned: false, afterCheck: 0,
    ...JSON.parse(await inPage(`sessionStorage.getItem('tally')`) || '{}') });
  // Signs the browser in to the test site the way a sign-in does: the site's
  // session cookie is set in the browser, where the reader can ask for it.
  const secrets = [];
  const setSessionCookie = async value => {
    const set = await cdp('Network.setCookie', { name: 'li_at', value, url: TEST_ORIGIN + '/', httpOnly: true, secure: true }, pageSession);
    if (set.success === false) fail('session_cookie_not_set');
    const hash = createHash('sha256').update(value).digest('hex');
    secrets.push(value, value.slice(0, 20), hash, hash.slice(0, 16));
  };
  // Signs the browser out the way a sign-out does: the session cookie is gone.
  const removeSessionCookie = async () => {
    await cdp('Network.deleteCookies', { name: 'li_at', url: TEST_ORIGIN + '/' }, pageSession);
    const { cookies } = await cdp('Network.getCookies', { urls: [TEST_ORIGIN + '/'] }, pageSession);
    if (cookies.some(cookie => cookie.name === 'li_at')) fail('session_cookie_not_removed');
  };
  // Another cookie of the site, which says nothing about who is signed in.
  const setOtherCookie = async (name, value) => {
    const set = await cdp('Network.setCookie', { name, value, url: TEST_ORIGIN + '/', secure: true }, pageSession);
    if (set.success === false) fail('other_cookie_not_set');
  };
  const cookieNames = async () =>
    (await cdp('Network.getCookies', { urls: [TEST_ORIGIN + '/'] }, pageSession)).cookies.map(cookie => cookie.name).sort();

  // The reader gets exactly what the worker gives it, plus the test settings.
  const transport = spawn(process.execPath, [transportPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, NODE_ENV: 'test', COMPASS_TEST_LINKEDIN_ORIGIN: TEST_ORIGIN,
      COMPASS_TEST_PACE_SEED: String(seed), COMPASS_TEST_PACE_SCALE: String(scale) },
  });
  const transportExited = new Promise(resolve => transport.once('close', resolve));
  const replies = [];
  // Everything the reader writes, to either stream.
  const written = { stdout: '', stderr: '' };
  let buffered = '', wake = null;
  transport.stdout.setEncoding('utf8');
  transport.stderr.setEncoding('utf8');
  transport.stderr.on('data', chunk => { written.stderr += chunk; process.stderr.write(chunk); });
  transport.stdout.on('data', chunk => {
    written.stdout += chunk;
    buffered += chunk;
    while (buffered.includes('\n')) {
      const boundary = buffered.indexOf('\n');
      replies.push(JSON.parse(buffered.slice(0, boundary)));
      buffered = buffered.slice(boundary + 1);
    }
    wake?.();
  });
  const record = { scale: Number(scale), commands: [] };
  /** Sends one command and returns the reader's whole answer, failed or not. */
  const attempt = async value => {
    const started = Date.now();
    transport.stdin.write(JSON.stringify(value) + '\n');
    while (!replies.length) {
      if (Date.now() - started > commandTimeoutMs) fail('transport_timeout', value.op);
      await new Promise(resolve => { wake = resolve; setTimeout(resolve, 250); });
    }
    return { reply: replies.shift(), ms: Date.now() - started };
  };
  const command = async value => {
    const { reply, ms } = await attempt(value);
    if (!reply.ok) fail('transport_failed', { op: value.op, error: reply.error });
    const result = reply.result || {};
    if (value.op !== 'connect') {
      if (!result._pace || !result._response) fail('pace_record_missing', value.op);
      if (result._pace.scriptClicks !== 0 || result._pace.scriptScrolls !== 0) fail('scripted_input_used', { op: value.op, pace: result._pace });
      record.commands.push({ op: value.op, ms, via: result.via ?? null, reading: result.reading ?? null,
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
  /** The reader touched nothing: no pointer move, click or wheel turn, and no page was asked for. */
  const expectUntouched = (result, documentsBefore, code) => {
    if (result._pace.clicks !== 0 || result._pace.pointerMoves !== 0 || result._pace.wheelNotches !== 0 ||
        result._pace.wheelBackNotches !== 0 || served.documents !== documentsBefore) {
      fail(code, { pace: result._pace, documents: served.documents - documentsBefore });
    }
  };
  /**
   * The session ended on sign-in trouble: whatever is asked next (another
   * page, a job from the list, a job by its address, the worker's last
   * question) answers that trouble with nothing read, asks for no page and
   * sends the page no pointer move, click or wheel turn.
   */
  const expectStopped = async (code, { kind = undefined, otherAccount = false } = {}) => {
    const documentsBefore = served.documents;
    const seen = await tally();
    for (const next of [{ op: 'search', url: searchUrl }, { op: 'details', jobId: idAt(3) },
      { op: 'details', jobId: idAt(4), byAddress: true }, { op: 'open_job', jobId: idAt(4) }, { op: 'acknowledge' }]) {
      const after = await command(next);
      // A page that named another account says so (and names it); every other
      // sign-in trouble says nobody is signed in.
      if (after.signInStop !== true || after.stopReason !== 'authentication_required' || after.auth?.authenticated !== otherAccount ||
          (kind !== undefined && after.kind !== kind) ||
          after.items?.length !== 0 || 'description' in after || 'via' in after) fail(code, { op: next.op, after });
      expectUntouched(after, documentsBefore, code);
    }
    const later = await tally();
    if (later.clicks.length !== seen.clicks.length || later.wheel !== seen.wheel || later.wheelBack !== seen.wheelBack ||
        later.moves !== seen.moves) fail(code, { clicks: later.clicks.length - seen.clicks.length, moves: later.moves - seen.moves });
  };

  try {
    const connected = await command({ op: 'connect', endpoint, dedicatedProfile: true,
      ...(expectedAccount === null ? {} : { expectedAccount }) });
    if (!connected.reusedStartupTarget || connected.mediaBlocking !== false) fail('connect_wrong', connected);
    const result = await run({ command, attempt, expectJob, expectUntouched, expectStopped, inPage, tally, served, record, setSessionCookie,
      removeSessionCookie, setOtherCookie, cookieNames,
      // Sends the reader's process a signal, as the worker or the system does.
      signal: name => transport.kill(name) });
    // Every request of the test pages was answered by this check, not left hanging.
    if (served.unanswered) fail('request_not_answered', served.unanswered);
    // The session cookie stayed inside the reader: neither its value nor its
    // hash is in anything the reader wrote.
    for (const [stream, text] of Object.entries(written)) {
      if (secrets.some(secret => text.includes(secret))) fail('session_cookie_left_the_reader', stream);
    }
    // The worker ends the session: the reader closes its tab and says the
    // browser confirmed it, whatever the session's last command was. This
    // check then asks the browser itself; a browser whose last tab that was
    // may have gone with it.
    const end = await attempt({ op: 'close' });
    if (end.reply.ok !== true || end.reply.result?.closed !== true || end.ms > 6_000) fail('tab_close_not_confirmed', end);
    const left = await cdp('Target.getTargets').then(answer => answer.targetInfos, () => []);
    if (left.some(item => item.targetId === readerTab)) fail('reader_tab_left_open');
    return result;
  } finally {
    transport.stdin.end();
    const killTimer = setTimeout(() => transport.kill('SIGKILL'), 3000);
    killTimer.unref();
    await transportExited;
    clearTimeout(killTimer);
    socket.close();
  }
}

async function searchWholeList({ command, served }) {
  const found = await command({ op: 'search', url: searchUrl });
  if (!found.auth?.authenticated || found.auth.identities.join() !== ACCOUNT_NAME) fail('search_account_not_confirmed', found.auth);
  if (found.items.length !== RESULT_COUNT || !found.fullyLoaded || found.exhausted || found.stopReason !== null ||
      found.items.some((item, index) => item.jobId !== idAt(index) || item.title !== jobFor(idAt(index)).title)) {
    fail('search_incomplete', { count: found.items.length, fullyLoaded: found.fullyLoaded, stop: found.stopReason });
  }
  // The account menu was opened and closed (two clicks) and the list was
  // scrolled with the wheel. The page also asked another site for something
  // and was refused there, which is not a refusal of the reader.
  if (found._response.status !== 200 || found._pace.wheelNotches < 10 || found._pace.clicks !== 2 ||
      found._response.refused !== 0 || found.refused || served.elsewhere < 1) {
    fail('search_input_wrong', { pace: found._pace, response: found._response, elsewhere: served.elsewhere });
  }
  return found;
}

/**
 * An ordinary reading: the list, jobs opened from it, jobs opened by address,
 * a check, and what happens when a click does not show the job. Returns the
 * timing record of the run: numbers only, no page content.
 */
async function reading(reader) {
  const { command, expectJob, inPage, tally, served, record } = reader;
  // The browser is signed in, as it is for a real reading: it holds the site's
  // session cookie. The account menu is opened on the first page; later pages
  // keep the name read there while that cookie is unchanged.
  await reader.setSessionCookie(SESSION_COOKIE);
  /** Opens the result page again; the account menu is used for it only when `menu` says so. */
  const resultsAgain = async (menu, code) => {
    const found = await command({ op: 'search', url: searchUrl });
    if (!found.auth?.authenticated || found.auth.identities.join() !== ACCOUNT_NAME ||
        found._pace.clicks !== (menu ? 2 : 0)) fail(code, { auth: found.auth, pace: found._pace });
  };
  await searchWholeList(reader);

  // Three jobs on the list, read the way the worker asks for any job. The
  // reader opens each from the list with the pointer: further down, near the
  // end, then back up. The account was named on this page already, so each
  // job takes two clicks: its title and "… more".
  for (const index of [3, 19, 8]) {
    const opened = await command({ op: 'details', jobId: idAt(index) });
    if (opened.fromList !== 'opened' || opened.leftResults !== false || opened.readCollapsed !== false) {
      fail('pane_not_opened', { index, fromList: opened.fromList });
    }
    expectJob(opened, idAt(index), 'pane');
    if (new URL(opened.sourceUrl).pathname !== `/jobs/view/${idAt(index)}/` || opened._pace.clicks !== 2) {
      fail('pane_evidence_wrong', { index, pace: opened._pace });
    }
  }
  const missing = await command({ op: 'open_job', jobId: '4455999999' });
  if (missing.opened !== false || missing.clicked !== false || missing.reason !== 'card_missing' ||
      missing._pace.clicks !== 0) fail('missing_card_clicked', missing.reason);

  // "… more" is covered, so the pointer cannot press it, and nothing else
  // presses it. The rest of the text is in the page, only hidden: the reader
  // takes the description as it stands. One click, on the title.
  const covered = await command({ op: 'details', jobId: idAt(COVERED_MORE_INDEX) });
  expectJob(covered, idAt(COVERED_MORE_INDEX), 'pane');
  if (covered.fromList !== 'opened' || covered.readCollapsed !== true || covered._pace.clicks !== 1 ||
      (await inPage(`document.querySelector('.scaffold-layout__detail .more').textContent`)) !== '… more') {
    fail('covered_expander_pressed', covered._pace);
  }
  // Covered again, and this time the page does not hold the rest of the text.
  // The reader takes no description rather than a part of one.
  const unshown = await command({ op: 'details', jobId: idAt(UNSHOWN_TAIL_INDEX) });
  if (unshown.fromList !== 'opened' || unshown.via !== 'pane' || unshown.description !== '' ||
      unshown.title !== jobFor(idAt(UNSHOWN_TAIL_INDEX)).title || unshown._pace.clicks !== 1 ||
      (await inPage(`document.querySelector('.scaffold-layout__detail .tail').childElementCount`)) !== 0) {
    fail('partial_description_taken', { description: unshown.description?.length, pace: unshown._pace });
  }

  // A click that opens the job's own page is read there, and says it left the
  // list. That is a new page in the same session, so the account menu stays
  // shut: two clicks, the title and "… more".
  const ownPage = await command({ op: 'details', jobId: idAt(OWN_PAGE_INDEX) });
  if (ownPage.fromList !== 'opened' || ownPage.leftResults !== true || ownPage._pace.clicks !== 2) {
    fail('own_page_not_reported', { fromList: ownPage.fromList, pace: ownPage._pace });
  }
  expectJob(ownPage, idAt(OWN_PAGE_INDEX), 'page');

  // With no list on screen a click on the title is not possible, so the job's
  // own address is opened: one click, on "… more".
  const direct = await command({ op: 'details', jobId: idAt(22) });
  expectJob(direct, idAt(22), 'page');
  if (direct.fromList !== 'none' || direct._response.status !== 200 || direct._pace.clicks !== 1) fail('direct_read_wrong', direct._pace);

  // The address names the clicked job but the pane still shows the one that
  // was there before. The reader must not hand that text back under the new
  // ID, and the click was its one opening of a job for that command: the job
  // comes back unread and no other page is opened. Only when the worker asks
  // again, by address, is the job's own page opened and the right job read.
  // For one of them the old job's link names the clicked job in its tracking,
  // which does not make it that job's.
  for (const index of STALE_PANE_INDEXES) {
    // A later result page in the same session: the account menu stays shut.
    await resultsAgain(false, 'menu_opened_on_a_later_result_page');
    const before = served.documents;
    const stale = await command({ op: 'details', jobId: idAt(index) });
    if (stale.fromList !== 'pane_not_ready' || stale.unread !== true || 'description' in stale || 'via' in stale ||
        stale._pace.clicks !== 1 || served.documents !== before || !stale.auth?.authenticated) {
      fail('stale_pane_accepted', { index, fromList: stale.fromList, unread: stale.unread, documents: served.documents - before });
    }
    const tracked = `/jobs/view/${idAt(0)}/?next=/jobs/view/${idAt(index)}/`;
    if (index === TRACKED_STALE_PANE_INDEX && await inPage(`document.querySelector('.scaffold-layout__detail a[href*="/jobs/view/"]').getAttribute('href')`) !== tracked) {
      fail('tracked_link_missing', index);
    }
    const second = await command({ op: 'details', jobId: idAt(index), byAddress: true });
    expectJob(second, idAt(index), 'page');
    if (second.fromList !== 'none' || second._pace.clicks !== 1 || served.documents !== before + 1 ||
        served.paths.at(-1) !== `/jobs/view/${idAt(index)}/`) fail('second_opening_wrong', second._pace);
  }
  // After two clicks in a row that did not show the job, the list is left
  // alone for the rest of the session and jobs are opened by address.
  await resultsAgain(false, 'menu_opened_on_the_last_result_page');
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
  // input, and the only things ever clicked were the account button (to open
  // and close its menu, on the first page), job titles in the list and
  // "… more" in a description. Nine signed-in pages were loaded in all, and no
  // other. Nothing that covers a control was pressed, and nothing was pressed
  // by script.
  const seen = await tally();
  const clicked = (seen.clicks || []).map(click => click.on).sort();
  const signedInPages = served.paths.filter(path => !path.startsWith('/checkpoint/')).length;
  const expected = [...Array(2).fill('me'),
    ...[3, 19, 8, COVERED_MORE_INDEX, UNSHOWN_TAIL_INDEX, OWN_PAGE_INDEX, ...STALE_PANE_INDEXES]
      .map(index => 'title:' + idAt(index)),
    ...Array(8).fill('more')].sort();
  if (signedInPages !== 9 || served.documents !== 9 || JSON.stringify(clicked) !== JSON.stringify(expected)) fail('unexpected_clicks', clicked);
  const counted = record.commands.reduce((total, entry) => total + entry.pace.clicks, 0);
  if (counted !== seen.clicks.length) fail('clicks_miscounted', { counted, seen: seen.clicks.length });
  if (seen.clicks.some(click => !click.trusted) || seen.wheelUntrusted !== 0 || seen.oddWheelDeltas !== 0 ||
      seen.wheel < 20 || seen.moves < 60) fail('input_not_real', { ...seen, clicks: seen.clicks.length });
  record.page = { wheelTurns: seen.wheel, wheelTurnsBack: seen.wheelBack, pointerMoves: seen.moves,
    clicks: seen.clicks.length, pagesServed: served.documents };
  return record;
}

/** A job's own page is refused. The reader says so and does nothing more, whatever it is asked next. */
async function refusedPageScenario(reader) {
  const { command, expectUntouched, tally, served } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  await searchWholeList(reader);
  const before = served.documents;
  // A refusal is reported as one: the status, what the page shows, and no job evidence.
  const refused = await command({ op: 'details', jobId: REFUSED_JOB_ID });
  if (refused.refused !== true || refused._response.status !== 429 || refused._response.refused < 1 ||
      refused.auth?.authenticated !== false || refused.auth?.challenge !== true || 'description' in refused ||
      served.documents !== before + 1) fail('refusal_not_reported', { response: refused._response, auth: refused.auth });
  const seen = await tally();
  // Asked for another page, another job, the same job by address: it answers
  // that it was refused, and touches nothing.
  for (const next of [{ op: 'search', url: searchUrl }, { op: 'details', jobId: idAt(3) },
    { op: 'details', jobId: REFUSED_JOB_ID, byAddress: true }, { op: 'open_job', jobId: idAt(4) }]) {
    const after = await command(next);
    if (after.refused !== true || after._response.refused < 1 || 'description' in after) fail('went_on_after_refusal', next.op);
    expectUntouched(after, before + 1, 'acted_after_refusal');
  }
  const later = await tally();
  if (later.clicks.length !== seen.clicks.length || later.wheel !== seen.wheel || later.moves !== seen.moves) {
    fail('input_after_refusal', { clicks: later.clicks.length - seen.clicks.length, moves: later.moves - seen.moves });
  }
}

/** The request made by a click on a job is refused. The job's own address is not tried instead. */
async function refusedPaneScenario(reader) {
  const { command, expectUntouched, tally, served } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  await searchWholeList(reader);
  const before = served.documents;
  const id = idAt(REFUSED_PANE_INDEX);
  const tried = await command({ op: 'details', jobId: id });
  if (tried.refused !== true || tried._response.refused < 1 || 'description' in tried || tried._pace.clicks !== 1 ||
      served.jobText !== 1 || served.documents !== before) {
    fail('refused_pane_not_reported', { refused: tried.refused, response: tried._response, documents: served.documents - before });
  }
  const again = await command({ op: 'details', jobId: id, byAddress: true });
  if (again.refused !== true) fail('address_opened_after_refused_pane', again.fromList);
  expectUntouched(again, before, 'address_opened_after_refused_pane');
  if (served.paths.includes(`/jobs/view/${id}/`)) fail('address_opened_after_refused_pane', served.paths.at(-1));
  const seen = await tally();
  if (seen.clicks.filter(click => click.on === 'title:' + id).length !== 1) fail('refused_job_clicked_again');
}

/** A refusal from a name under the site, while the reader is idle between commands. */
async function refusedBetweenCommandsScenario(reader) {
  const { command, expectUntouched, inPage, served } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  await searchWholeList(reader);
  const before = served.documents;
  // The page asks for something by itself, as pages do, and is refused.
  await inPage(`fetch(${JSON.stringify(OWN_SUBDOMAIN_ORIGIN + '/ping')}, {mode: 'no-cors'}).then(() => true, () => true)`, true);
  await new Promise(resolve => setTimeout(resolve, 400));
  if (served.subdomain !== 1) fail('subdomain_request_missing', served.subdomain);
  const next = await command({ op: 'details', jobId: idAt(3) });
  if (next.refused !== true || next._response.refused < 1 || 'description' in next) fail('idle_refusal_missed', next._response);
  expectUntouched(next, before, 'acted_after_idle_refusal');
}

/** A page that does not show whose account it is: nothing is read from it. */
const signedOut = (result, code) => {
  if (result.auth?.authenticated !== false || result.auth?.challenge !== false || result.auth.identities.length !== 0 ||
      result.items.length !== 0 || result.stopReason !== 'authentication_required') {
    fail(code, { auth: result.auth, items: result.items.length, stop: result.stopReason });
  }
};
const realInputOnly = async ({ tally }) => {
  const seen = await tally();
  if (seen.clicks.some(click => !click.trusted || click.on === 'cover') || seen.wheelUntrusted !== 0) {
    fail('input_not_real', { clicks: seen.clicks.map(click => click.on) });
  }
};

/**
 * Who is signed in is read from the page in front of the reader, in English,
 * or kept from an earlier page while the browser's session cookie is
 * unchanged. Without either, the page is not read, and the reading ends
 * there. Each of those endings is a scenario of its own below.
 */
async function evidenceScenario(reader) {
  const { command, tally, served } = reader;
  // With a session cookie, the name read on one page is kept for the next
  // while the cookie is unchanged: a page whose account button cannot be
  // pressed is read under that name, and its button is not needed.
  await reader.setSessionCookie(SESSION_COOKIE);
  await searchWholeList(reader);
  const sameSession = await command({ op: 'search', url: searchFor(VARIANTS.coveredMenu) });
  if (!sameSession.auth?.authenticated || sameSession.auth.identities.join() !== ACCOUNT_NAME ||
      sameSession.items.length !== RESULT_COUNT || sameSession._pace.clicks !== 0) {
    fail('name_not_kept_within_the_session', { auth: sameSession.auth, items: sameSession.items.length, pace: sameSession._pace });
  }
  // A card whose title leads to another job is never clicked. The job asked
  // for is opened by its own address instead, and no title on the list is
  // pressed for it. The card next to it, whose title is its own, is still
  // opened from the list.
  const decoyPage = await command({ op: 'search', url: searchFor(VARIANTS.decoyTitle) });
  if (!decoyPage.auth?.authenticated || decoyPage.items.length !== RESULT_COUNT) {
    fail('decoy_page_not_read', { auth: decoyPage.auth, items: decoyPage.items.length });
  }
  const titleClicks = async () => (await tally()).clicks.filter(click => String(click.on).startsWith('title:')).length;
  const titlesBefore = await titleClicks();
  const own = await command({ op: 'details', jobId: idAt(DECOY_TITLE_INDEX + 1) });
  reader.expectJob(own, idAt(DECOY_TITLE_INDEX + 1), 'pane');
  if (own.fromList !== 'opened' || await titleClicks() !== titlesBefore + 1) fail('own_title_not_clicked', own.fromList);
  const before = served.documents;
  const decoy = await command({ op: 'details', jobId: idAt(DECOY_TITLE_INDEX) });
  reader.expectJob(decoy, idAt(DECOY_TITLE_INDEX), 'page');
  if (decoy.fromList !== 'none' || served.documents !== before + 1 ||
      served.paths.at(-1) !== `/jobs/view/${idAt(DECOY_TITLE_INDEX)}/` || await titleClicks() !== titlesBefore + 1 ||
      served.paths.some(path => path.includes(String(Number(idAt(DECOY_TITLE_INDEX)) + 5000)))) {
    fail('title_leading_elsewhere_clicked', { fromList: decoy.fromList, paths: served.paths.slice(-3), pace: decoy._pace });
  }
  // The click on one job makes the page name another site as the base of its
  // relative links. The pane still shows the job before it, and its header
  // link names the clicked job but leads to that other site: the job comes
  // back unread. Every card's title now leads there too, so the next job is
  // opened by its own address and no title is pressed.
  const basePage = await command({ op: 'search', url: searchFor(VARIANTS.elsewhereBase) });
  if (!basePage.auth?.authenticated || basePage.items.length !== RESULT_COUNT) {
    fail('base_page_not_read', { auth: basePage.auth, items: basePage.items.length });
  }
  const baseBefore = served.documents;
  const elsewhere = await command({ op: 'details', jobId: idAt(ELSEWHERE_BASE_INDEX) });
  if (elsewhere.fromList !== 'pane_not_ready' || elsewhere.unread !== true || 'description' in elsewhere ||
      elsewhere._pace.clicks !== 1 || served.documents !== baseBefore) {
    fail('pane_leading_elsewhere_accepted', { fromList: elsewhere.fromList, unread: elsewhere.unread, documents: served.documents - baseBefore });
  }
  const resolved = await reader.inPage(`document.querySelector('.scaffold-layout__detail a[href*="/jobs/view/"]').href`);
  if (resolved !== `${ELSEWHERE_ORIGIN}/jobs/view/${idAt(ELSEWHERE_BASE_INDEX)}/`) fail('elsewhere_base_missing', resolved);
  const clicksBefore = await titleClicks();
  const next = await command({ op: 'details', jobId: idAt(16) });
  if (next.fromList !== 'none' || await titleClicks() !== clicksBefore || served.documents !== baseBefore + 1 ||
      served.paths.at(-1) !== `/jobs/view/${idAt(16)}/`) {
    fail('title_leading_elsewhere_clicked', { fromList: next.fromList, paths: served.paths.slice(-2), pace: next._pace });
  }
  reader.expectJob(next, idAt(16), 'page');

  // The cookie changes: the name is not kept, and the browser is no longer in
  // the session the reading began in. The reading ends before another page is
  // asked for: nothing is opened, pressed or scrolled.
  await reader.setSessionCookie(OTHER_SESSION_COOKIE);
  const documentsBefore = served.documents;
  const changedSession = await command({ op: 'search', url: searchFor(VARIANTS.coveredMenu) });
  signedOut(changedSession, 'earlier_name_given_to_another_session');
  if (changedSession._pace.clicks !== 0) fail('covered_account_button_pressed', changedSession._pace);
  if (changedSession.signInStop !== true || changedSession.kind !== 'signed_out') fail('changed_session_not_named', changedSession);
  reader.expectUntouched(changedSession, documentsBefore, 'page_opened_in_another_session');
  await reader.expectStopped('acted_after_the_session_changed', { kind: 'signed_out' });
  await realInputOnly(reader);
}

/** A navigation bar in another language: not read as signed in, nothing pressed, the page opened once, and nothing after it. */
async function translatedScenario(reader) {
  const { command, served } = reader;
  // The browser is signed in: it is the page that is not read.
  await reader.setSessionCookie(SESSION_COOKIE);
  const before = served.documents;
  const translated = await command({ op: 'search', url: searchFor(VARIANTS.translated) });
  signedOut(translated, 'translated_page_read');
  if (translated._pace.clicks !== 0 || served.documents !== before + 1) fail('translated_page_pressed', translated._pace);
  await reader.expectStopped('acted_after_a_translated_page');
  await realInputOnly(reader);
}

/**
 * A page that draws its navigation a few seconds after it loads: the reading
 * waits for it, only looking, and then reads the page as usual. Nothing is
 * pressed, scrolled or pointed at before the navigation is there.
 */
async function lateNavigationScenario(reader) {
  const { command, served } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  const started = Date.now();
  const late = await command({ op: 'search', url: searchFor(VARIANTS.lateNavigation) });
  if (!late.auth?.authenticated || late.auth.identities.join() !== ACCOUNT_NAME || late.signInStop ||
      late.items.length !== RESULT_COUNT || served.documents !== 1) {
    fail('late_navigation_read_as_signed_out', { auth: late.auth, signInStop: late.signInStop ?? null, items: late.items.length });
  }
  if (Date.now() - started < LATE_NAVIGATION_MS) fail('late_navigation_not_waited_for', Date.now() - started);
  await realInputOnly(reader);
}

/** English, but the account menu names nobody: not read, opened once, and nothing after it. */
async function namelessScenario(reader) {
  const { command, served } = reader;
  // The browser is signed in: it is the page that names nobody.
  await reader.setSessionCookie(SESSION_COOKIE);
  const before = served.documents;
  signedOut(await command({ op: 'search', url: searchFor(VARIANTS.nameless) }), 'nameless_page_read');
  if (served.documents !== before + 1) fail('nameless_page_opened_again', served.documents - before);
  await reader.expectStopped('acted_after_a_nameless_page');
  await realInputOnly(reader);
}

async function coveredMenuWithoutName(reader) {
  await reader.setSessionCookie(SESSION_COOKIE);
  const page = await reader.command({ op: 'search', url: searchFor(VARIANTS.coveredMenu) });
  signedOut(page, 'covered_menu_supplied_a_name');
  const seen = await reader.tally();
  if (reader.served.documents !== 1 || !seen.moves || seen.clicks.length || seen.wheel ||
      page._pace.clicks || page._pace.accountMenus || page.items.length) fail('covered_account_menu_used', seen);
  await reader.expectStopped('acted_after_covered_menu');
  await realInputOnly(reader);
}

/**
 * The browser holds no session cookie: nobody is signed in, whatever the page
 * shows. No page of the site may be opened.
 */
async function noCookieScenario(reader) {
  const { command, served, tally } = reader;
  const found = await command({ op: 'search', url: searchUrl });
  signedOut(found, 'page_read_without_a_session_cookie');
  if (found.signInStop !== true || found.kind !== 'signed_out' || served.documents !== 0 ||
      found._pace.clicks !== 0 || found._pace.wheelNotches !== 0 || found._pace.pointerMoves !== 0) {
    fail('acted_without_a_session_cookie', { kind: found.kind, pace: found._pace, documents: served.documents });
  }
  const seen = await tally();
  if (seen.clicks.length !== 0 || seen.wheel !== 0 || seen.moves !== 0) fail('input_without_a_session_cookie', seen);
  await reader.expectStopped('acted_after_a_page_without_a_session_cookie', { kind: 'signed_out' });
  await realInputOnly(reader);
}

/**
 * The session cookie goes while a reading is under way (the owner signed out
 * elsewhere, say). The next thing asked of the reader answers "signed out":
 * no page is opened and no pointer or wheel event is sent, whether the next
 * command is a job from the list or another page.
 */
async function cookieRemovedScenario(reader) {
  const { command, served, tally } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  await searchWholeList(reader);
  const opened = await command({ op: 'details', jobId: idAt(3) });
  reader.expectJob(opened, idAt(3), 'pane');
  // A reading never removes the session cookie itself: the command that does
  // so before a fresh sign-in is not known to it, and the reading goes on.
  const refusedToForget = await reader.attempt({ op: 'forget_session' });
  if (refusedToForget.reply.ok !== false || refusedToForget.reply.error !== 'unknown_browser_operation' ||
      !(await reader.cookieNames()).includes('li_at')) {
    fail('reading_forgot_the_session', { reply: refusedToForget.reply, cookies: await reader.cookieNames() });
  }
  reader.expectJob(await command({ op: 'details', jobId: idAt(19) }), idAt(19), 'pane');
  const seen = await tally();
  const documentsBefore = served.documents;
  await reader.removeSessionCookie();
  const next = await command({ op: 'details', jobId: idAt(8) });
  signedOut(next, 'read_after_the_session_cookie_went');
  if (next.signInStop !== true || next.kind !== 'signed_out' || 'description' in next || 'via' in next) {
    fail('lost_session_not_named', next);
  }
  reader.expectUntouched(next, documentsBefore, 'acted_after_the_session_cookie_went');
  const later = await tally();
  if (later.clicks.length !== seen.clicks.length || later.wheel !== seen.wheel || later.moves !== seen.moves) {
    fail('input_after_the_session_cookie_went', { clicks: later.clicks.length - seen.clicks.length, moves: later.moves - seen.moves });
  }
  // Signing in again afterwards does not bring the reading back.
  await reader.setSessionCookie(SESSION_COOKIE);
  await reader.expectStopped('acted_after_the_session_cookie_went', { kind: 'signed_out' });
  await realInputOnly(reader);
}

/**
 * The session cookie goes while the reader scrolls a result list. It stops
 * where it is: at most the one event that was already on its way still
 * reaches the page, the list it had read so far is not handed over, and the
 * answer says nobody is signed in.
 */
async function cookieRemovedMidScrollScenario(reader) {
  const { attempt, inPage, tally, served } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  const running = attempt({ op: 'search', url: searchUrl });
  // Until the list is being scrolled. The page cannot answer while it loads.
  let before = { wheel: 0 };
  for (let look = 0; look < 600 && before.wheel < 3; look++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    before = await tally().catch(() => before);
  }
  if (before.wheel < 3) fail('list_never_scrolled_before_the_cookie_went', before);
  await reader.removeSessionCookie();
  // From here the page counts every pointer move, click and wheel turn it still gets.
  await inPage(`(() => { const value = JSON.parse(sessionStorage.getItem('tally')); value.turned = true;
    value.turnedAt = performance.timeOrigin + performance.now(); sessionStorage.setItem('tally', JSON.stringify(value)); })()`);
  const cut = await running;
  const found = cut.reply.result ?? {};
  if (cut.reply.ok !== true) fail('lost_session_mid_scroll_not_reported', cut.reply);
  signedOut(found, 'list_handed_over_after_the_session_cookie_went');
  if (found.signInStop !== true || found.kind !== 'signed_out' || served.documents !== 1) {
    fail('lost_session_mid_scroll_not_named', { kind: found.kind, documents: served.documents });
  }
  await new Promise(resolve => setTimeout(resolve, 600));
  const after = await tally();
  if (after.afterCheck > 1) fail('kept_scrolling_after_the_session_cookie_went', { after: after.afterCheck });
  await reader.expectStopped('acted_after_the_session_cookie_went_mid_scroll', { kind: 'signed_out' });
  if ((await tally()).afterCheck !== after.afterCheck) fail('input_later_after_the_session_cookie_went');
  await realInputOnly(reader);
}

/**
 * The page names somebody other than the account the worker expects. Its
 * account menu is opened to read the name (one click), and that
 * is all: the list is not scrolled, nothing of the page is handed over, and
 * the answer names the account the page showed. Nothing follows.
 */
async function otherAccountScenario(reader) {
  const { command, served, tally } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  const other = await command({ op: 'search', url: searchFor(VARIANTS.otherAccount) });
  if (other.signInStop !== true || other.kind !== 'different_account' || other.stopReason !== 'authentication_required' ||
      other.auth?.authenticated !== true || other.auth.identities.join() !== OTHER_ACCOUNT_NAME ||
      other.items.length !== 0 || other._pace.clicks !== 1 || other._pace.wheelNotches !== 0 || served.documents !== 1) {
    fail('another_account_read', { kind: other.kind, auth: other.auth, items: other.items?.length, pace: other._pace });
  }
  const seen = await tally();
  if (seen.wheel !== 0 || seen.clicks.some(click => click.on !== 'me') || seen.listScrolls) {
    fail('another_accounts_page_touched', { wheel: seen.wheel, clicks: seen.clicks.map(click => click.on) });
  }
  await reader.expectStopped('acted_after_another_account', { kind: 'different_account', otherAccount: true });
  await realInputOnly(reader);
}
// The same page when the worker expects the account it names: it is read.
async function expectedOtherAccountScenario(reader) {
  const { command } = reader;
  await reader.setSessionCookie(OTHER_SESSION_COOKIE);
  const found = await command({ op: 'search', url: searchFor(VARIANTS.otherAccount) });
  if (!found.auth?.authenticated || found.auth.identities.join() !== OTHER_ACCOUNT_NAME || found.signInStop === true ||
      found.items.length !== RESULT_COUNT || found._pace.clicks !== 2) {
    fail('expected_account_not_read', { auth: found.auth, items: found.items.length, pace: found._pace });
  }
  await realInputOnly(reader);
}
expectedOtherAccountScenario.options = { expectedAccount: OTHER_ACCOUNT_NAME.toUpperCase() + '  ' };

/** A reading the worker gave no account name for reads nothing and asks the browser for nothing. */
async function noExpectedAccountScenario(reader) {
  const { attempt, served, tally } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  for (const next of [{ op: 'search', url: searchUrl }, { op: 'details', jobId: idAt(3), byAddress: true },
    { op: 'open_job', jobId: idAt(3) }]) {
    const refused = await attempt(next);
    if (refused.reply.ok !== false || refused.reply.error !== 'expected_account_missing') fail('read_without_an_expected_account', refused.reply);
  }
  const seen = await tally();
  if (served.documents !== 0 || seen.clicks.length !== 0 || seen.wheel !== 0 || seen.moves !== 0) {
    fail('acted_without_an_expected_account', { documents: served.documents, seen });
  }
}
noExpectedAccountScenario.options = { expectedAccount: null };

/** A list the wheel does not reach, and commands that run out of time. */
async function stuckListAndTimeScenario(reader) {
  const { command, attempt, tally, served } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  await searchWholeList(reader);

  // The wheel does not reach the list. The reader tries the pointer somewhere
  // else in the list, then leaves the list where it is and reports the page
  // as not fully read. Nothing scrolls it by script.
  const scrollsBefore = (await tally()).listScrolls;
  const stuck = await command({ op: 'search', url: searchFor(VARIANTS.stuckList) });
  const listTop = await reader.inPage(`document.querySelector('#list-scroll').scrollTop`);
  if (stuck.stopReason !== 'list_not_scrollable' || stuck.fullyLoaded !== false || stuck.exhausted !== false ||
      stuck.items.length === 0 || stuck.items.length >= RESULT_COUNT || listTop !== 0 ||
      (await tally()).listScrolls !== scrollsBefore || stuck._pace.wheelNotches < 3) {
    fail('stuck_list_scrolled', { stop: stuck.stopReason, items: stuck.items.length, top: listTop, pace: stuck._pace });
  }

  // A command given no time asks nothing of the browser and says it ran out of time.
  const before = served.documents;
  const late = await attempt({ op: 'search', url: searchUrl, budgetMs: 0 });
  if (late.reply.ok !== false || late.reply.error !== 'time_budget' || served.documents !== before) {
    fail('acted_past_deadline', { reply: late.reply.error ?? late.reply.ok, documents: served.documents - before });
  }
  // And one that runs out of time part-way stops there: it does not finish the
  // page. It is the session's last command: the tab is still closed afterwards
  // (the harness checks that for every scenario).
  const cut = await attempt({ op: 'search', url: searchUrl, budgetMs: 700 });
  if (cut.reply.ok !== false || cut.reply.error !== 'time_budget' || cut.ms > 2_500) {
    fail('deadline_overrun', { reply: cut.reply.error ?? cut.reply.ok, ms: cut.ms });
  }
  await realInputOnly(reader);
}

/**
 * Before a sign-in that has to be seen to happen, the reader removes the
 * site's session cookie and no other cookie, through the browser alone: no
 * page is asked for. It says the cookie is gone only once the browser says so.
 * (That a reading never does this is checked where a reading is under way.)
 */
async function forgetSessionScenario(reader) {
  const { command, served } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  await reader.setOtherCookie('lang', 'v=2&lang=en-us');
  await reader.setOtherCookie('bcookie', 'fixture-browser-cookie');
  const forgotten = await command({ op: 'forget_session' });
  if (forgotten.forgotten !== true || forgotten.removed !== 1 || served.documents !== 0) {
    fail('session_not_forgotten', { forgotten, documents: served.documents });
  }
  if ((await reader.cookieNames()).join() !== 'bcookie,lang') fail('wrong_cookies_removed', await reader.cookieNames());
  // Asked again with nothing to remove: still gone, nothing removed.
  const again = await command({ op: 'forget_session' });
  if (again.forgotten !== true || again.removed !== 0) fail('second_forgetting_wrong', again);
  // With nobody signed in, a reading that follows says so and reads nothing.
  const found = await command({ op: 'search', url: searchUrl });
  signedOut(found, 'read_after_the_session_was_forgotten');
  if (found.kind !== 'signed_out' || found._pace.clicks !== 0) fail('read_after_the_session_was_forgotten', found);
}

// The only words the sign-in diagnostic uses as values; the worker passes no others.
const STRUCTURE_WORDS = new Set(['not_reached', 'header', 'nav', 'jobs', 'feed', 'login', 'check', 'other', 'reader',
  'diagnostic', 'a', 'button', 'div', 'li', 'span', 'img', 'menu', 'dialog', 'listbox', 'region', 'list', 'group',
  'none', 'true', 'false', 'absent', 'checkpoint', 'authwall', 'home']);
/** Counts, yes/no answers and those words, all the way down: no name, text or address. */
const onlyFacts = (value, code, at = 'structure') => {
  if (typeof value === 'boolean' || Number.isInteger(value)) return;
  if (typeof value === 'string') { if (!STRUCTURE_WORDS.has(value)) fail(code, { at, word: 'not_allowed' }); return; }
  if (Array.isArray(value)) { value.forEach((item, index) => onlyFacts(item, code, `${at}.${index}`)); return; }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (!/^[A-Za-z]{1,24}$/.test(key)) fail(code, { at, key: 'not_allowed' });
      onlyFacts(item, code, `${at}.${key}`);
    }
    return;
  }
  fail(code, { at, type: typeof value });
};

/**
 * A desktop check of a sign-in session that reads no account says what it
 * found at each step (`structure`): counts and yes/no answers, never a name,
 * a text or an address, and it never takes the name it may see. Where the
 * reader opened the account menu itself, that is what it reports. Where the
 * reader found no account button to press, the diagnostic opens the menu
 * once a session, with a real click on the one control in the page's header
 * that says "Me", and closes it again; a later check says what it found then
 * and presses nothing.
 */
async function signInDiagnosisScenario(reader) {
  const { command, tally } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  const meClicks = async () => (await tally()).clicks.filter(click => click.on === 'me' && click.trusted).length;
  const unread = (result, code) => {
    if (result.authenticated !== false || result.identities?.length !== 0 || result.challenge !== false ||
        !result.structure || result.structure.answered !== true) fail(code, { authenticated: result.authenticated, keys: Object.keys(result) });
    onlyFacts(result.structure, code);
    const text = JSON.stringify(result.structure);
    for (const leak of [ACCOUNT_NAME, 'sam-fixture', 'jobs-fixture', '/in/', 'http', 'Sign']) {
      if (text.includes(leak)) fail(code + ':leaked', leak);
    }
    return result.structure;
  };
  // The account menu says "Sign Out": the reader opens it, as on a plain
  // signed-in page, and does not recognise it.
  await reader.setOtherCookie('fixture_variant', VARIANTS.signOutCapital);
  const capital = unread(await command({ op: 'desktop' }), 'capital_sign_out');
  const [capitalMenu] = capital.menu?.open?.menus ?? [];
  if (capital.page.path !== 'jobs' || capital.page.check !== false || capital.landmarks.headers !== 1 ||
      capital.reader.english !== 1 || capital.reader.accountButtons !== 1 || capital.reader.needsMenu !== true ||
      capital.candidate.count !== 1 || capital.candidate.reader !== true || capital.candidate.byText !== true ||
      capital.areas.length !== 1 || capital.areas[0].english !== true || capital.areas[0].network !== true ||
      capital.areas[0].myNetwork !== false || capital.areas[0].meButtons !== 0 || capital.areas[0].meOther !== 1 ||
      capital.candidate.tag !== 'div' ||
      capital.menu.by !== 'reader' || capital.menu.tried !== true || capital.menu.hit !== true || capital.menu.opened !== false ||
      capital.menu.attempts !== 2 ||
      capital.menu.open.found !== 1 || capitalMenu?.reader !== false || capitalMenu.signOutExact !== false ||
      capitalMenu.signOutAnyCase !== true || capitalMenu.ownProfileLinks !== 1 || capitalMenu.names !== 1 ||
      capitalMenu.inArea !== false || capitalMenu.role !== 'menu') {
    fail('capital_sign_out_wrong', capital);
  }
  // The reader's second look, a moment later, pressed the button again: that
  // closed the menu it did not recognise.
  if (await meClicks() !== 2) fail('capital_sign_out_clicks', await meClicks());
  // The same page on another site: the diagnostic presses nothing there, and
  // its one try of the session is still left (30 December 2026 review).
  // (That page keeps its own tally: it received no click at all.)
  reader.served.offsite = VARIANTS.labelledMe;
  const offsite = unread(await command({ op: 'desktop' }), 'offsite_page');
  reader.served.offsite = null;
  const offsiteClicks = (await tally()).clicks.length;
  if (reader.served.paths.at(-1) !== 'offsite' || offsite.page.linkedin !== false || offsite.candidate?.count !== 1 ||
      offsite.menu?.by === 'diagnostic' || offsiteClicks !== 0) {
    fail('offsite_page_pressed', { linkedin: offsite.page.linkedin, menu: offsite.menu ?? null, clicks: offsiteClicks });
  }
  // The account button says "Me" only in its label: the reader finds none to
  // press, and the diagnostic opens the menu and closes it.
  await reader.setOtherCookie('fixture_variant', VARIANTS.labelledMe);
  const labelled = unread(await command({ op: 'desktop' }), 'labelled_me');
  const [labelledMenu] = labelled.menu?.open?.menus ?? [];
  if (labelled.reader.english !== 1 || labelled.reader.accountButtons !== 0 || labelled.reader.needsMenu !== false ||
      labelled.reader.photoLayout !== false || labelled.areas[0].meByLabel !== 1 || labelled.areas[0].meByText !== 0 ||
      labelled.areas[0].photos !== 1 || labelled.areas[0].describedPhotos !== 1 ||
      labelled.candidate.count !== 1 || labelled.candidate.byLabel !== true || labelled.candidate.byText !== false ||
      labelled.candidate.reader !== false || labelled.candidate.describedPhotos !== 1 ||
      labelled.menu.by !== 'diagnostic' || labelled.menu.tried !== true || labelled.menu.hit !== true ||
      labelled.menu.opened !== true || labelled.menu.closed !== true || labelled.menu.open.found !== 1 ||
      labelledMenu?.reader !== true || labelledMenu.signOutExact !== true || labelledMenu.names !== 1) {
    fail('labelled_me_wrong', labelled);
  }
  if (await meClicks() !== 4) fail('labelled_me_clicks', await meClicks());
  // Once a session: a later check says what was found then and presses nothing.
  const again = unread(await command({ op: 'desktop' }), 'labelled_me_again');
  if (again.menu.earlier !== true || again.menu.by !== 'diagnostic' || await meClicks() !== 4) fail('diagnosed_twice', again.menu);
  // A page that does show whose account it is needs no diagnostic.
  await reader.setOtherCookie('fixture_variant', 'plain');
  const plain = await command({ op: 'desktop' });
  if (plain.authenticated !== true || plain.identities.join() !== ACCOUNT_NAME || 'structure' in plain) {
    fail('plain_page_wrong', { authenticated: plain.authenticated, keys: Object.keys(plain) });
  }
}
signInDiagnosisScenario.options = { expectedAccount: null };

// LinkedIn's sign-in page, opened for a sign-in that has to be seen. A form
// drawn a moment after the page loads is waited for, only looking. A page
// that is not the plain form (here shaped like a remembered-account page)
// says what it showed when the worker asks: yes/no answers and fixed words.
async function signInPageScenario(reader) {
  const { command, tally } = reader;
  await reader.setOtherCookie('fixture_variant', VARIANTS.lateSignInForm);
  const opened = Date.now();
  await command({ op: 'login' });
  if (Date.now() - opened < LATE_FORM_MS) fail('late_form_not_waited_for', Date.now() - opened);
  const late = await command({ op: 'probe', pageFacts: true });
  if (late.signInForm !== true || late.authenticated !== false) fail('late_form_missed', { signInForm: late.signInForm ?? null });
  const drawn = late.signInPage;
  if (drawn?.kind !== 'login' || drawn.forms !== 1 || drawn.usernameField !== true || drawn.passwordField !== true ||
      drawn.submitButton !== true || drawn.navigation !== false) fail('late_form_facts_wrong', drawn);
  onlyFacts(drawn, 'late_form_facts');
  // Without being asked, a look says nothing more about the page.
  if ('signInPage' in await command({ op: 'probe' })) fail('facts_without_asking');
  await reader.setOtherCookie('fixture_variant', VARIANTS.rememberedAccount);
  await command({ op: 'login' });
  const remembered = await command({ op: 'probe', pageFacts: true });
  if (remembered.signInForm === true || remembered.identities?.length !== 0) fail('remembered_page_taken_for_the_form', remembered.signInForm);
  const facts = remembered.signInPage;
  if (facts?.kind !== 'login' || facts.forms !== 1 || facts.usernameField !== false || facts.emailField !== false ||
      facts.passwordField !== true || facts.submitButton !== true || facts.navigation !== false) fail('remembered_facts_wrong', facts);
  onlyFacts(facts, 'remembered_facts');
  for (const leak of [ACCOUNT_NAME, 'Welcome', 'session_', 'checkpoint/lg', 'http']) {
    if (JSON.stringify(facts).includes(leak)) fail('remembered_facts_leaked', leak);
  }
  // Only looking: nothing was pressed, scrolled or pointed at.
  const seen = await tally();
  if (seen.clicks.length || seen.wheel || seen.moves) fail('input_on_the_sign_in_page', { clicks: seen.clicks.length, wheel: seen.wheel, moves: seen.moves });
}
signInPageScenario.options = { expectedAccount: null };

/** A check, as the reader must report it: sign-in trouble, with nothing read. */
const expectCheck = (result, code) => {
  if (result.signInStop !== true || result.stopReason !== 'authentication_required' || result.auth?.authenticated !== false ||
      result.auth?.challenge !== true || result.items?.length !== 0 || 'description' in result || 'via' in result) {
    fail(code, { stopped: result.signInStop, stop: result.stopReason, auth: result.auth, keys: Object.keys(result) });
  }
};
/** At most one pointer move, click or wheel turn reached the page after it turned into a check. */
const inputAfterCheck = async ({ tally }, code) => {
  const seen = await tally();
  if (seen.turned !== true || seen.afterCheck > 1) fail(code, { turned: seen.turned, after: seen.afterCheck });
  return seen.afterCheck;
};

/**
 * A click that lands on a security check: reported at once. The reader does
 * not then try the job's own address or anything else.
 */
async function checkClickScenario(reader) {
  const { command, inPage, served } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  await searchWholeList(reader);
  const documentsBefore = served.documents;
  const checkpoint = await command({ op: 'details', jobId: idAt(CHECKPOINT_INDEX) });
  expectCheck(checkpoint, 'checkpoint_not_reported');
  if (checkpoint._pace.clicks !== 1 || served.documents !== documentsBefore + 1 ||
      (await inPage('location.pathname')) !== '/checkpoint/challenge/' || !checkpoint.auth.pathname.startsWith('/checkpoint/')) {
    fail('checkpoint_not_reported', { auth: checkpoint.auth, pace: checkpoint._pace, served: served.documents - documentsBefore });
  }
  await inputAfterCheck(reader, 'input_after_a_click_landed_on_a_check');
  await reader.expectStopped('acted_after_a_click_landed_on_a_check');
  await inputAfterCheck(reader, 'input_later_after_a_click_landed_on_a_check');
}

/**
 * A security check appears over the result page while its list is being
 * scrolled, with no new page loaded. The reader stops: the list it had read
 * so far is not handed over, and it does nothing more.
 */
async function checkMidScrollScenario(reader) {
  const { command, inPage, served } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  const found = await command({ op: 'search', url: searchFor(VARIANTS.checkMidScroll) });
  expectCheck(found, 'check_over_the_list_not_reported');
  // It had begun to scroll: this is a stop part-way, not a page it never touched.
  if (found._pace.wheelNotches < 1 || served.documents !== 1 || (await inPage('location.pathname')) !== '/jobs/search/') {
    fail('check_over_the_list_wrong', { pace: found._pace, documents: served.documents });
  }
  const after = await inputAfterCheck(reader, 'kept_scrolling_under_a_check');
  await reader.expectStopped('acted_after_a_check_over_the_list');
  if (await inputAfterCheck(reader, 'input_later_under_a_check') !== after) fail('input_later_under_a_check');
}

/**
 * The page goes to a security check while a job opened from the list is being
 * read. The reader stops: the job's text is not handed over, and the job's
 * own address is not tried.
 */
async function checkMidJobScenario(reader) {
  const { command, inPage, served, tally } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  await searchWholeList(reader);
  const id = idAt(CHECK_WHILE_READING_INDEX);
  // The real pace here, so the job is still being read when the page turns.
  const job = await command({ op: 'details', jobId: id });
  expectCheck(job, 'check_while_reading_a_job_not_reported');
  if ('fromList' in job || 'title' in job || served.documents !== 2 || served.paths.at(-1) !== '/checkpoint/challenge/' ||
      (await inPage('location.pathname')) !== '/checkpoint/challenge/' || !job.auth.pathname.startsWith('/checkpoint/')) {
    fail('check_while_reading_a_job_wrong', { keys: Object.keys(job), paths: served.paths, auth: job.auth });
  }
  if ((await tally()).clicks.filter(click => click.on === 'title:' + id).length !== 1) fail('job_under_a_check_clicked_again');
  const after = await inputAfterCheck(reader, 'kept_reading_a_job_under_a_check');
  await reader.expectStopped('acted_after_a_check_while_reading_a_job');
  if (await inputAfterCheck(reader, 'input_later_after_a_check_while_reading') !== after) fail('input_later_after_a_check_while_reading');
  if (served.paths.includes(`/jobs/view/${id}/`)) fail('address_opened_after_a_check', served.paths);
}

/**
 * A security check appears while the reader is idle between two commands,
 * with no new page loaded. The worker's last question reports it; so does
 * any other command, and none touches the page.
 */
async function checkBetweenCommandsScenario(reader) {
  const { command, inPage, served, tally } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  await searchWholeList(reader);
  // Nothing happened yet: the last question says so.
  if ((await command({ op: 'acknowledge' })).clear !== true) fail('quiet_session_not_clear');
  const seen = await tally();
  await inPage(`(() => {
    const value = JSON.parse(sessionStorage.getItem('tally'));
    sessionStorage.setItem('tally', JSON.stringify({ ...value, turned: true, turnedAt: performance.timeOrigin + performance.now() }));
    const check = document.createElement('div');
    check.setAttribute('role', 'dialog');
    check.style.cssText = 'position:fixed;left:30%;top:30%;padding:24px;background:#fff;border:1px solid #333;z-index:5';
    check.textContent = ${JSON.stringify(CHECK_WORDS)};
    document.body.append(check);
  })()`);
  const documentsBefore = served.documents;
  const sure = await command({ op: 'acknowledge' });
  expectCheck(sure, 'idle_check_not_reported');
  reader.expectUntouched(sure, documentsBefore, 'last_question_touched_the_page');
  await reader.expectStopped('acted_after_an_idle_check');
  const later = await tally();
  if (later.afterCheck !== 0 || later.moves !== seen.moves) fail('input_after_an_idle_check', { after: later.afterCheck });
}

/**
 * The reader is told to end (the signal the worker sends when it stops
 * waiting for a command, and the system sends when it stops the worker) while
 * it scrolls a result list. It stops where it is: at most the one event that
 * was already on its way still reaches the page, the command says it was
 * ended, later commands do nothing, and the worker's last question and the
 * closing of the tab still work.
 */
async function signalledMidScrollScenario(reader) {
  const { attempt, command, inPage, tally, served, signal } = reader;
  await reader.setSessionCookie(SESSION_COOKIE);
  const running = attempt({ op: 'search', url: searchUrl });
  // Until the list is being scrolled. The page cannot answer while it loads.
  let before = { wheel: 0 };
  for (let look = 0; look < 600 && before.wheel < 3; look++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    before = await tally().catch(() => before);
  }
  if (before.wheel < 3) fail('list_never_scrolled_before_the_signal', before);
  signal('SIGTERM');
  // From here the page counts every pointer move, click and wheel turn it still gets.
  await inPage(`(() => { const value = JSON.parse(sessionStorage.getItem('tally')); value.turned = true;
    value.turnedAt = performance.timeOrigin + performance.now(); sessionStorage.setItem('tally', JSON.stringify(value)); })()`);
  const cut = await running;
  if (cut.reply.ok !== false || cut.reply.error !== 'reader_ending') fail('signalled_search_not_ended', cut.reply);
  await new Promise(resolve => setTimeout(resolve, 600));
  const after = await tally();
  if (after.afterCheck > 1) fail('kept_scrolling_after_the_signal', { after: after.afterCheck });
  const documents = served.documents;
  for (const next of [{ op: 'search', url: searchUrl }, { op: 'details', jobId: idAt(3) },
    { op: 'details', jobId: idAt(4), byAddress: true }]) {
    const later = await attempt(next);
    if (later.reply.ok !== false || later.reply.error !== 'reader_ending') fail('command_ran_after_the_signal', { op: next.op, reply: later.reply });
  }
  const sure = await command({ op: 'acknowledge' });
  if (sure.clear !== true) fail('last_question_after_the_signal_not_clear', sure);
  const later = await tally();
  if (later.afterCheck !== after.afterCheck || later.clicks.length !== after.clicks.length || served.documents !== documents) {
    fail('acted_later_after_the_signal', { input: later.afterCheck - after.afterCheck, documents: served.documents - documents });
  }
}

export const scenarios = {
  reading,
  'refused-page': refusedPageScenario,
  'refused-pane': refusedPaneScenario,
  'refused-between-commands': refusedBetweenCommandsScenario,
  evidence: evidenceScenario,
  'evidence-translated': translatedScenario,
  'evidence-late-navigation': lateNavigationScenario,
  'evidence-nameless': namelessScenario,
  'evidence-no-cookie': noCookieScenario,
  'evidence-covered-menu': coveredMenuWithoutName,
  'evidence-cookie-removed': cookieRemovedScenario,
  'evidence-cookie-removed-mid-scroll': cookieRemovedMidScrollScenario,
  'evidence-other-account': otherAccountScenario,
  'evidence-expected-other-account': expectedOtherAccountScenario,
  'evidence-no-expected-account': noExpectedAccountScenario,
  'stuck-list-and-time': stuckListAndTimeScenario,
  'forget-session': forgetSessionScenario,
  'signin-diagnosis': signInDiagnosisScenario,
  'signin-page': signInPageScenario,
  'check-click': checkClickScenario,
  'check-mid-scroll': checkMidScrollScenario,
  'check-mid-job': checkMidJobScenario,
  'check-between-commands': checkBetweenCommandsScenario,
  'signalled-mid-scroll': signalledMidScrollScenario,
};

/**
 * `endpoint` is a browser's debugging address. `scale` shrinks the reader's
 * waits (1 is the real pace). Runs the ordinary reading and returns its timing
 * record: numbers only, no page content.
 */
export async function runPaceCheck(options) {
  return await withReader(options, reading);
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
  const chromeExited = new Promise(resolve => {
    chrome.once('exit', resolve);
    chrome.once('error', error => { diagnostics += `\n${error.message}`; resolve(); });
  });
  try {
    const { port } = await waitForDebuggingPort({ chrome, profile, diagnostics: () => diagnostics });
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
  const [transportPath, chromeBin, ...chosen] = process.argv.slice(2);
  if (!transportPath || !chromeBin) throw new Error('usage: verify-linkedin-pace.mjs TRANSPORT CHROME [SCENARIO...]');
  const names = chosen.length ? chosen : Object.keys(scenarios);
  const summary = {};
  for (const name of names) {
    if (!Object.hasOwn(scenarios, name)) throw new Error(`unknown_scenario:${name}`);
    try {
      const record = await withLocalChrome(chromeBin, endpoint =>
        withReader({ endpoint, transportPath, ...(scenarios[name].options ?? {}) }, scenarios[name]));
      summary[name] = record?.commands ? { commands: record.commands.length, page: record.page } : 'ok';
    } catch (error) {
      error.message = `${name}:${error.message}`;
      throw error;
    }
  }
  process.stdout.write(JSON.stringify(summary) + '\n');
}
