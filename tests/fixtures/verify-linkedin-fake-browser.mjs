// The reader against a scripted browser: no Chrome and no network. A local
// WebSocket server plays the browser's side of the debugging protocol, so the
// check can decide exactly what the browser reports and when, and count
// everything the reader asks of it.
//
// The addresses below are only text sent to this file's own scripted browser.
// Nothing here opens a page: there is no browser to open one.
//
// With `serve` in place of a part, this file checks nothing itself. It only
// plays the browser, for a reader that someone else starts: the worker's own
// Python code in tests/python, which then runs the real reader against it.
// It prints the address to connect to and takes one instruction a line on its
// input (see `serve` below).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import nextWebSocket from 'next/dist/compiled/ws/index.js';

const [transportPath, ...chosenParts] = process.argv.slice(2);
if (!transportPath) throw new Error('usage: verify-linkedin-fake-browser.mjs TRANSPORT [PART...|serve]');
// The parts of this check, each of which can be run by itself: 'clock',
// 'refusals', 'account', 'stop' and 'ending'. With none named, all of them run.
const PARTS = ['clock', 'refusals', 'account', 'stop', 'ending'];
const serving = chosenParts.length === 1 && chosenParts[0] === 'serve';
if (!serving) for (const part of chosenParts) if (!PARTS.includes(part)) throw new Error(`unknown_part:${part}`);
const wanted = part => !serving && (chosenParts.length === 0 || chosenParts.includes(part));
const { WebSocketServer } = nextWebSocket;

const fail = (code, detail) => { throw new Error(`${code}:${JSON.stringify(detail ?? null)}`); };
const SESSION = 'fixture-session';
const SEARCH = 'https://www.linkedin.com/jobs/search/?keywords=fixture';
const RESULT_COUNT = 25;
const LIST_LENGTH = 1500;
const JOB_ID = '4455000003';
// Where the scripted browser draws that job's title in the result list, and
// the job itself beside the list once the title has been pressed.
const JOB_TITLE = { x: 60, y: 300, width: 260, height: 22 };
const JOB_PANE = { x: 520, y: 110, width: 700, height: 620 };
const PANE_LENGTH = 2400;
const CHECK_ADDRESS = 'https://www.linkedin.com/checkpoint/challenge/fixture';
const FRAME = 'fixture-frame';
const ACCOUNT = 'Avery Example';
const OTHER_ACCOUNT = 'Robin Sample';
// Where the scripted browser draws the account ("Me") button.
const ME_BUTTON = { x: 1180, y: 12, width: 56, height: 40 };
// Made-up session cookie values: no real session looks like these.
const COOKIE_A = 'fixture-session-cookie-A-0f3a91c27d';
const COOKIE_B = 'fixture-session-cookie-B-55e08b146a';
const COOKIE_C = 'fixture-session-cookie-C-9d2c7740ef';

// Every browser method the reader says it may use.
const LISTED_METHODS = new Set([...(/const diagnosticMethods = new Set\(\[([^\]]+)\]\)/
  .exec(readFileSync(transportPath, 'utf8'))?.[1] ?? '').matchAll(/'([A-Za-z.]+)'/g)].map(match => match[1]));
if (!LISTED_METHODS.has('Network.getCookies') ||
    [...LISTED_METHODS].filter(method => /cookie/i.test(method)).length !== 1) {
  fail('cookie_methods_not_listed_exactly', [...LISTED_METHODS]);
}

/** A cookie value and every form of its hash a careless message could carry. */
const traces = value => {
  const digest = createHash('sha256').update(value);
  const hex = digest.copy().digest('hex');
  return [value, value.slice(0, 20), hex, hex.slice(0, 16), hex.toUpperCase(), digest.copy().digest('base64'),
    digest.copy().digest('base64url')].filter(Boolean);
};

/**
 * A browser that shows one signed-in result page with a list the wheel
 * scrolls. `script` may change what it does:
 *   before(message, browser)  called for every request; return 'silent' to
 *                             leave that request unanswered, or {error} to
 *                             have the browser refuse it.
 *   site                      first values of the browser's own state below,
 *                             which a check may change between commands:
 *     modern       LinkedIn's current layout: the account name is only in the
 *                  account menu, which a press on the account button opens.
 *     kind         what the next page loaded is: 'signed-in', 'check',
 *                  'translated' (no English navigation), 'late' (the
 *                  navigation is drawn after the first look) or 'named' (the
 *                  page itself shows the name in `account`).
 *     account      whose account the browser is signed in to.
 *     cookie       the LinkedIn session cookie, or null for none.
 *     emptyResults result pages say "no matching jobs".
 * A check may also change the page that is already open: `shown` is what that
 * page is now ('check' turns it into a check with no new page loaded), and
 * `addressChanged(url)` has the browser report that the page went to `url`.
 */
async function withReader({ env = {}, before = () => {}, site = {} }, run) {
  const { server, browser } = await startBrowser({ before, site });
  return await readWith({ server, browser, env }, run);
}

/** The scripted browser alone: a server for one reader to connect to, and the browser's state. */
async function startBrowser({ before = () => {}, site = {} }) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  const browser = { requests: [], top: 0, loads: 0, socket: null,
    modern: false, kind: 'signed-in', shown: 'signed-in', account: ACCOUNT, cookie: null, emptyResults: false,
    menu: false, menuOpens: 0, looks: 0, cookieReads: 0, cookieQuestions: new Set(), secrets: new Set(),
    targets: new Set(), closes: 0, selected: null, paneTop: 0, pointer: { x: 0, y: 0 }, ...site,
    /** What the reader asked for since `from`, by kind. */
    since(from = 0) {
      const asked = this.requests.slice(from);
      return { input: asked.filter(item => item.method === 'Input.dispatchMouseEvent').length,
        pages: asked.filter(item => item.method === 'Page.navigate').length, total: asked.length };
    },
    /** The browser reports that the page (or, with `parent`, a frame inside it) went to another address. */
    addressChanged(url, { parent = null, within = false } = {}) {
      const id = parent ? 'fixture-inner-frame' : FRAME;
      this.socket.send(JSON.stringify(within
        ? { method: 'Page.navigatedWithinDocument', sessionId: SESSION, params: { frameId: id, url } }
        : { method: 'Page.frameNavigated', sessionId: SESSION,
          params: { frame: { id, ...(parent ? { parentId: FRAME } : {}), url }, type: 'Navigation' } }));
    },
    /** The browser reports an answer it received for some request of the page. */
    answerSeen({ url, status, type = 'XHR', loaderId }) {
      this.socket.send(JSON.stringify({ method: 'Network.responseReceived', sessionId: SESSION,
        params: { type, ...(loaderId ? { loaderId } : {}), response: { url, status } } }));
    } };
  const accountButtonShown = () => browser.modern && browser.shown !== 'check' && browser.shown !== 'translated' &&
    browser.shown !== 'named' && !(browser.shown === 'late' && browser.looks < 2);
  const inside = (box, point) => point.x >= box.x && point.x <= box.x + box.width &&
    point.y >= box.y && point.y <= box.y + box.height;
  const paneLink = () => `https://www.linkedin.com/jobs/view/${browser.selected}/`;
  const look = expression => {
    // The reader's quick look before each pointer or wheel event.
    if (expression.includes('signInCheck')) {
      browser.checkLooks = (browser.checkLooks ?? 0) + 1;
      return browser.shown === 'check' ? { signInCheck: true, pathname: '/checkpoint/challenge/' }
        : { signInCheck: false, pathname: '/jobs/search/' };
    }
    if (expression.includes('needsAccountMenu')) {
      const page = { authenticated: false, challenge: false, identities: [], pathname: '/jobs/search/',
        title: 'Jobs', linkedin: true, needsAccountMenu: false, page: browser.loads };
      if (!browser.modern) return { ...page, authenticated: true, identities: [ACCOUNT] };
      browser.looks += 1;
      if (browser.shown === 'check') return { ...page, challenge: true, pathname: '/checkpoint/challenge/' };
      if (browser.shown === 'named') return { ...page, authenticated: true, identities: [browser.account] };
      if (!accountButtonShown()) return page;
      // The name is on the page only while the account menu is open.
      return browser.menu ? { ...page, authenticated: true, identities: [browser.account] }
        : { ...page, needsAccountMenu: true };
    }
    if (expression.includes('menuOpen: menus.length === 1')) {
      if (!accountButtonShown()) return null;
      const aim = JSON.parse(/const aim = (\{[^}]*\}|null);/.exec(expression)?.[1] ?? 'null');
      return { ...ME_BUTTON, menuOpen: browser.menu, hit: Boolean(aim) && onAccountButton(aim) };
    }
    if (expression === 'document.readyState === "complete"') return true;
    // What the browser says of itself, which the worker reads once when it connects.
    if (expression.includes('Intl.DateTimeFormat().resolvedOptions().timeZone')) {
      return { timeZone: 'Etc/UTC', languages: ['en'], utcOffsetMinutes: 0,
        window: { width: 1280, height: 800 }, screen: { width: 1280, height: 800 } };
    }
    if (expression.includes('window.innerWidth, height: window.innerHeight')) return { width: 1280, height: 800 };
    if (expression.includes('count: candidates.length')) {
      return browser.emptyResults ? { count: 1, title: 'No matching jobs found' } : { count: 0, title: `${RESULT_COUNT} results` };
    }
    if (expression.includes('recommendationCount}')) {
      return { boundaryKnown: true, recommendationCount: 0, items: Array.from({ length: RESULT_COUNT }, (_, index) => ({
        jobId: String(4455000000 + index), title: `Fixture role ${index}`, company: 'Example Works',
        location: 'Sampletown', text: `Fixture role ${index}` })) };
    }
    if (expression.includes('atEnd: end, area, top')) {
      return { boundaryKnown: true, atEnd: browser.top >= LIST_LENGTH, top: browser.top,
        area: { x: 20, y: 120, width: 420, height: 600 } };
    }
    if (expression.includes('pageNumbers: pages')) {
      return { pagination: true, currentPage: 1, nextDisabled: true, hasNext: false, pageNumbers: [1],
        totalText: `${RESULT_COUNT} results`, zero: false };
    }
    // One job, opened from the result list and read beside it.
    if (expression.includes('pathname: window.location.pathname})')) return { current: browser.selected, pathname: '/jobs/search/' };
    if (expression.includes('inView: box.height > 8')) {
      return { found: true, inView: true, above: false, card: { x: 20, y: 280, width: 420, height: 90 },
        link: JOB_TITLE, area: { x: 20, y: 120, width: 420, height: 600 } };
    }
    if (expression.includes("top.closest('a') === link")) {
      const [x, y] = /elementFromPoint\((-?[\d.]+), (-?[\d.]+)\)/.exec(expression).slice(1).map(Number);
      return inside(JOB_TITLE, { x, y });
    }
    if (expression.includes('readCollapsed: Boolean(description)')) {
      return { title: 'Fixture role 3', company: 'Example Works', description: 'Fixture duty. '.repeat(120).trim(),
        location: 'Sampletown', workMode: '', sourceUrl: SEARCH, readCollapsed: false, words: 240, closed: false };
    }
    if (expression.includes('expansionAmbiguous: true')) return { boundaryKnown: true, expanded: false };
    if (expression.includes('return Boolean(main) && (')) return browser.selected !== null;
    if (expression.includes('return link ? link.href : null')) return browser.selected === null ? null : paneLink();
    if (expression.includes('right - left > 80')) return JOB_PANE;
    if (expression.includes('box.scrollHeight - box.clientHeight - box.scrollTop')) {
      return { top: browser.paneTop, left: PANE_LENGTH - browser.paneTop };
    }
    return fail('unknown_expression', expression.slice(0, 80));
  };
  server.on('connection', socket => {
    browser.socket = socket;
    socket.on('message', payload => {
      const text = payload.toString();
      const message = JSON.parse(text);
      browser.requests.push({ method: message.method, type: message.params?.type ?? null,
        check: message.method === 'Runtime.evaluate' && message.params.expression.includes('signInCheck') });
      let result = {};
      try {
        // The reader asks only for what it says it may use, and what it learns
        // about the session cookie never comes back to the browser either.
        if (!LISTED_METHODS.has(message.method)) fail('method_not_listed', message.method);
        if ([...browser.secrets].some(secret => text.includes(secret))) fail('session_cookie_sent_to_the_browser', message.method);
        const scripted = before(message, browser);
        if (scripted === 'silent') return;
        if (scripted?.error) {
          socket.send(JSON.stringify({ id: message.id, error: scripted.error }));
          return;
        }
        if (message.method === 'Target.createTarget') {
          browser.targets.add('fixture-target');
          result = { targetId: 'fixture-target' };
        } else if (message.method === 'Target.closeTarget') {
          browser.closes += 1;
          result = { success: browser.targets.delete(message.params.targetId) };
        } else if (message.method === 'Target.getTargets') {
          result = { targetInfos: [...browser.targets].map(targetId => ({ targetId, type: 'page', url: SEARCH })) };
        } else if (message.method === 'Target.attachToTarget') result = { sessionId: SESSION };
        else if (message.method === 'Page.navigate') {
          // Another page: the account menu is closed on it, and no job is open.
          browser.loads += 1;
          browser.top = 0;
          browser.menu = false;
          browser.looks = 0;
          browser.selected = null;
          browser.paneTop = 0;
          browser.shown = browser.kind;
          result = { frameId: FRAME, loaderId: `loader-${browser.loads}` };
        } else if (message.method === 'Input.dispatchMouseEvent' && message.params.type === 'mouseWheel') {
          // The wheel moves whatever is under the pointer: the list or the open job.
          if (browser.selected !== null && inside(JOB_PANE, message.params)) {
            browser.paneTop = Math.max(0, Math.min(PANE_LENGTH, browser.paneTop + message.params.deltaY));
          } else browser.top = Math.max(0, Math.min(LIST_LENGTH, browser.top + message.params.deltaY));
        } else if (message.method === 'Input.dispatchMouseEvent' && message.params.type === 'mousePressed' &&
            accountButtonShown() && onAccountButton(message.params)) {
          browser.menu = !browser.menu;
          if (browser.menu) browser.menuOpens += 1;
        } else if (message.method === 'Input.dispatchMouseEvent' && message.params.type === 'mousePressed' &&
            browser.shown !== 'check' && inside(JOB_TITLE, message.params)) {
          browser.selected = JOB_ID;
          browser.paneTop = 0;
        } else if (message.method === 'Network.getCookies') {
          browser.cookieReads += 1;
          browser.cookieQuestions.add(JSON.stringify(message.params));
          const session = browser.cookie === null ? [] : [{ name: 'li_at', value: browser.cookie,
            domain: '.www.linkedin.com', path: '/', httpOnly: true, secure: true, session: false }];
          for (const cookie of session) for (const trace of traces(cookie.value)) browser.secrets.add(trace);
          result = { cookies: [{ name: 'lang', value: 'v=2&lang=en-us', domain: '.linkedin.com', path: '/',
            httpOnly: false, secure: true, session: true }, ...session] };
        } else if (message.method === 'Runtime.evaluate') {
          result = { result: { value: look(message.params.expression) } };
        }
      } catch (error) {
        browser.failure ??= error;
        return;
      }
      socket.send(JSON.stringify({ id: message.id, result }));
    });
  });
  return { server, browser };
}

/** Starts the reader against a scripted browser, runs `run` with it, and ends both. */
async function readWith({ server, browser, env }, run) {
  const transport = spawn(process.execPath, [transportPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, NODE_ENV: 'test', COMPASS_TEST_PACE_SEED: '20260511', ...env },
  });
  const exited = new Promise(resolve => transport.once('close', resolve));
  const replies = [];
  // Everything the reader writes, to either stream, for the whole session.
  const written = { stdout: '', stderr: '' };
  let buffered = '', wake = null, hadToBeKilled = false;
  transport.stdout.setEncoding('utf8');
  transport.stderr.setEncoding('utf8');
  transport.stderr.on('data', chunk => { written.stderr += chunk; });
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
  /** Sends one command; returns the reader's whole answer and how long it really took. */
  const attempt = async (value, patienceMs = 15_000) => {
    const started = Date.now();
    transport.stdin.write(JSON.stringify(value) + '\n');
    while (!replies.length) {
      if (browser.failure) throw browser.failure;
      if (Date.now() - started > patienceMs) fail('reader_did_not_answer', value.op);
      await new Promise(resolve => { wake = resolve; setTimeout(resolve, 20); });
    }
    return { reply: replies.shift(), ms: Date.now() - started };
  };
  const command = async value => {
    const { reply, ms } = await attempt(value);
    if (!reply.ok) fail('reader_failed', { op: value.op, error: reply.error });
    return { ...reply.result, ms };
  };
  let outcome;
  try {
    const address = server.address();
    await command({ op: 'connect', endpoint: `ws://127.0.0.1:${address.port}` });
    // `signal` sends the reader's process a signal, as the worker or the
    // system does; `exited` resolves with its exit code once it has ended.
    outcome = await run({ browser, command, attempt, signal: name => transport.kill(name), exited });
  } finally {
    transport.stdin.end();
    const killTimer = setTimeout(() => { hadToBeKilled = true; transport.kill('SIGKILL'); }, 2000);
    killTimer.unref();
    await exited;
    clearTimeout(killTimer);
    for (const client of server.clients) client.terminate();
    await new Promise(resolve => server.close(resolve));
    if (written.stderr) process.stderr.write(written.stderr);
  }
  if (browser.failure) throw browser.failure;
  // The reader ends by itself once the worker ends the session.
  if (hadToBeKilled) fail('reader_did_not_end_by_itself');
  // Whatever the session did, the session cookie stayed inside the reader:
  // neither its value nor any form of its hash is in anything the reader wrote.
  for (const [stream, text] of Object.entries(written)) {
    if ([...browser.secrets].some(secret => text.includes(secret))) fail('session_cookie_left_the_reader', stream);
  }
  // It asked the browser for LinkedIn's own cookies and no others.
  for (const question of browser.cookieQuestions) {
    if (question !== JSON.stringify({ urls: ['https://www.linkedin.com/'] })) fail('other_cookies_asked_for', question);
  }
  return outcome;
}
const onAccountButton = point => point.x >= ME_BUTTON.x && point.x <= ME_BUTTON.x + ME_BUTTON.width &&
  point.y >= ME_BUTTON.y && point.y <= ME_BUTTON.y + ME_BUTTON.height;

const quiet = ms => new Promise(resolve => setTimeout(resolve, ms));
/** What `promise` resolves to, or 'still_running' when it has not resolved within `ms`. */
const within = (promise, ms) => new Promise(resolve => {
  const timer = setTimeout(() => resolve('still_running'), ms);
  promise.then(value => { clearTimeout(timer); resolve(value); });
});
const wholeList = (found, code) => {
  if (found.refused || found.items?.length !== RESULT_COUNT || !found.fullyLoaded || !found.exhausted ||
      found.stopReason !== null || found._response.refused !== 0) {
    fail(code, { refused: found.refused, items: found.items?.length, stop: found.stopReason, response: found._response });
  }
};
/**
 * Refused: the answer says so, and from the refusal on (`asked`) the reader
 * sent the browser no pointer or wheel event and asked for no page.
 */
const refusedThere = (result, asked, code) => {
  if (result.refused !== true || result.stopReason !== 'refused' || result._response.refused < 1 ||
      result.items.length !== 0 || 'description' in result || asked.input !== 0 || asked.pages !== 0) {
    fail(code, { refused: result.refused, stop: result.stopReason, response: result._response, asked, pace: result._pace });
  }
};
/** A command that began after the refusal: its own record shows no input either. */
const refusedUntouched = (result, asked, code) => {
  refusedThere(result, asked, code);
  if (result._pace.clicks !== 0 || result._pace.pointerMoves !== 0 || result._pace.wheelNotches !== 0 ||
      result._pace.wheelBackNotches !== 0) fail(code, { pace: result._pace });
};

/**
 * Stopped for sign-in trouble: the answer says so, carries nothing that was
 * read, and from the moment the page turned (`asked`) the reader sent the
 * browser no pointer or wheel event and asked for no page.
 */
const stoppedThere = (result, asked, code) => {
  if (result.signInStop !== true || result.stopReason !== 'authentication_required' ||
      result.auth?.authenticated !== false || result.items?.length !== 0 || result.fullyLoaded !== false ||
      'description' in result || 'title' in result || 'sourceUrl' in result || asked.input !== 0 || asked.pages !== 0) {
    fail(code, { stopped: result.signInStop, stop: result.stopReason, auth: result.auth, items: result.items?.length,
      keys: Object.keys(result), asked });
  }
};
/** A command that began after the stop: it asked the browser nothing at all. */
const stoppedUntouched = (result, asked, code) => {
  stoppedThere(result, asked, code);
  if (asked.total !== 0 || result._pace.clicks !== 0 || result._pace.pointerMoves !== 0 || result._pace.wheelNotches !== 0 ||
      result._pace.wheelBackNotches !== 0) fail(code, { asked, pace: result._pace });
};
/** Every later command of the session answers the same trouble and touches nothing. */
const LATER = [{ op: 'details', jobId: JOB_ID }, { op: 'details', jobId: JOB_ID, byAddress: true },
  { op: 'open_job', jobId: JOB_ID }, { op: 'search', url: SEARCH }, { op: 'acknowledge' }];
const nothingLater = async (browser, command, code) => {
  for (const next of LATER) {
    const from = browser.requests.length;
    stoppedUntouched(await command(next), browser.since(from), `${code}:${next.op}${next.byAddress ? ':by_address' : ''}`);
  }
};

const VIRTUAL = { COMPASS_TEST_VIRTUAL_CLOCK: '1' };

// LinkedIn's own hosts are linkedin.com and every name under it.
const OWN_HOSTS = [
  { url: 'https://www.linkedin.com/voyager/api/graphql', status: 429, type: 'XHR' },
  { url: 'https://linkedin.com/li/track', status: 403, type: 'Fetch' },
  { url: 'https://realtime.www.linkedin.com/realtime/connect', status: 999, type: 'EventSource' },
  { url: 'https://WWW.LINKEDIN.COM/voyager/api/jobs', status: 429, type: 'XHR' },
];
// Its content network and anyone else a page loads from are not: a refusal
// there says nothing about the account. Nor does any other answer from
// LinkedIn itself.
const NOT_A_REFUSAL = [
  { url: 'https://static.licdn.com/aero-v1/sc/h/fixture', status: 403, type: 'Script' },
  { url: 'https://media.licdn.com/dms/image/fixture', status: 429, type: 'Image' },
  { url: 'https://www.linkedin.com.example.test/voyager/api', status: 429, type: 'XHR' },
  { url: 'https://notlinkedin.com/voyager/api', status: 999, type: 'XHR' },
  { url: 'https://ads.example.test/pixel', status: 403, type: 'Image' },
  { url: 'https://www.linkedin.com/voyager/api/missing', status: 404, type: 'XHR' },
  { url: 'https://www.linkedin.com/voyager/api/slow', status: 503, type: 'XHR' },
  { url: 'https://www.linkedin.com/voyager/api/fine', status: 200, type: 'XHR' },
];

/** Calls `act` once, just before the browser answers the reader's `nth` pointer or wheel event. */
const atInput = (nth, act) => {
  let seen = 0;
  return (message, browser) => {
    if (message.method === 'Input.dispatchMouseEvent' && ++seen === nth) act(browser);
  };
};

// ---- Playing the browser for a reader someone else starts. -------------------

/**
 * Prints `{"endpoint": "ws://..."}`, then answers one instruction a line:
 *   {"do":"set","values":{...}}       change the browser's state (see `site` above)
 *   {"do":"refuse","url":U,"status":N} the browser reports that answer to a request of the page
 *   {"do":"address","url":U}          the browser reports that the page went to U
 *   {"do":"hold","methods":[...]}     requests the browser leaves unanswered from now on
 *   {"do":"state"}                    what the reader has asked for so far
 * Each is answered with one line, after it has taken effect. The end of the
 * input ends the browser.
 */
async function serve() {
  const held = new Set();
  const { server, browser } = await startBrowser({ before: message => (held.has(message.method) ? 'silent' : undefined) });
  const say = value => process.stdout.write(JSON.stringify(value) + '\n');
  say({ endpoint: `ws://127.0.0.1:${server.address().port}` });
  for await (const line of createInterface({ input: process.stdin })) {
    let answer = { done: true };
    try {
      const asked = JSON.parse(line);
      if (asked.do === 'set') Object.assign(browser, asked.values);
      else if (asked.do === 'refuse') browser.answerSeen({ url: asked.url, status: asked.status });
      else if (asked.do === 'address') browser.addressChanged(asked.url);
      else if (asked.do === 'hold') for (const method of asked.methods) held.add(method);
      else if (asked.do === 'state') {
        answer = { state: { ...browser.since(0), targets: browser.targets.size, closes: browser.closes,
          loads: browser.loads, menuOpens: browser.menuOpens, connected: Boolean(browser.socket),
          methods: [...new Set(browser.requests.map(item => item.method))].sort() } };
      } else answer = { error: 'unknown_instruction' };
    } catch {
      answer = { error: 'instruction_failed' };
    }
    if (browser.failure) answer = { error: String(browser.failure.message).slice(0, 200) };
    say(answer);
  }
  for (const client of server.clients) client.terminate();
  await new Promise(resolve => server.close(resolve));
  if (browser.failure) {
    process.stderr.write(String(browser.failure.message).slice(0, 200) + '\n');
    process.exit(1);
  }
  process.exit(0);
}
if (serving) await serve();

// ---- The test clock: every wait is exact and none takes real time. ----------

if (wanted('clock')) {
  const paced = [];
  for (let run = 0; run < 2; run++) {
    await withReader({ env: VIRTUAL }, async ({ command }) => {
      const found = await command({ op: 'search', url: SEARCH });
      wholeList(found, 'search_on_test_clock_wrong');
      // At the real pace (nothing is shrunk) the page takes a person's time on
      // the reader's clock, and almost none of the test's.
      if (found._pace.waits.totalMs < 8_000 || found._pace.wheelNotches < 10 || found.ms > 4_000) {
        fail('test_clock_not_used', { waited: found._pace.waits.totalMs, real: found.ms, wheel: found._pace.wheelNotches });
      }
      paced.push(found._pace);
    });
  }
  // The same random sequence gives the same waits, to the millisecond.
  if (JSON.stringify(paced[0]) !== JSON.stringify(paced[1])) fail('waits_not_exact');

  // ---- The time the worker gives a command is where the command ends. ---------

  await withReader({ env: VIRTUAL }, async ({ browser, command, attempt }) => {
    // The page above needs more than five seconds of the reader's clock. Given
    // five, the command stops part-way and says it ran out of time.
    const cut = await attempt({ op: 'search', url: SEARCH, budgetMs: 5_000 });
    if (cut.reply.ok !== false || cut.reply.error !== 'time_budget') fail('time_limit_not_reported', cut.reply.error ?? cut.reply.ok);
    // Once it has said so, it asks nothing more of the browser.
    const asked = browser.requests.length;
    await quiet(150);
    if (browser.requests.length !== asked) fail('acted_after_time_limit', browser.requests.length - asked);
    // A command given no time asks nothing at all.
    const none = await attempt({ op: 'search', url: SEARCH, budgetMs: 0 });
    if (none.reply.ok !== false || none.reply.error !== 'time_budget' || browser.requests.length !== asked) {
      fail('acted_without_time', { reply: none.reply.error ?? none.reply.ok, asked: browser.requests.length - asked });
    }
    // With enough time the same page is read whole.
    wholeList(await command({ op: 'search', url: SEARCH, budgetMs: 160_000 }), 'search_within_time_wrong');
  });

  // A browser that stops answering, on the real clock: the command ends at the
  // time it was given, not when the reader's own patience with the browser ends
  // (20 to 30 seconds), and it is reported as time running out.
  await withReader({ before: message => (message.method === 'Page.navigate' ? 'silent' : undefined) },
    async ({ attempt }) => {
      const slow = await attempt({ op: 'search', url: SEARCH, budgetMs: 600 });
      if (slow.reply.ok !== false || slow.reply.error !== 'time_budget' || slow.ms < 450 || slow.ms > 2_500) {
        fail('slow_browser_outlasted_the_time_limit', { reply: slow.reply.error ?? slow.reply.ok, ms: slow.ms });
      }
    });
}

// ---- A refusal: which hosts count, and what the reader does afterwards. -----

if (wanted('refusals')) {
  await withReader({ env: VIRTUAL, before: atInput(4, browser => { for (const answer of NOT_A_REFUSAL) browser.answerSeen(answer); }) },
    async ({ command }) => {
      const found = await command({ op: 'search', url: SEARCH });
      wholeList(found, 'refusal_taken_from_another_host');
      // The one server error among them, from LinkedIn itself, is counted as that.
      if (found._response.serverErrors !== 1) fail('server_error_not_counted', found._response);
    });

  for (const answer of OWN_HOSTS) {
    let refusedAt = null;
    await withReader({ env: VIRTUAL, before: atInput(4, browser => {
      browser.answerSeen(answer);
      refusedAt = browser.requests.length;
    }) }, async ({ browser, command }) => {
      // Refused while the list is being scrolled: the page stops there. The
      // event the browser was already answering is the last input of the session.
      const found = await command({ op: 'search', url: SEARCH });
      if (refusedAt === null) fail('refusal_never_sent', answer.url);
      refusedThere(found, browser.since(refusedAt), `kept_going_after_refusal:${answer.url}`);
      // Nothing later opens, presses or scrolls anything either: not a job from
      // the list, not the same job by its address, not another result page.
      for (const next of [{ op: 'details', jobId: JOB_ID }, { op: 'details', jobId: JOB_ID, byAddress: true },
        { op: 'open_job', jobId: JOB_ID }, { op: 'search', url: SEARCH }]) {
        const from = browser.requests.length;
        refusedUntouched(await command(next), browser.since(from), `acted_after_refusal:${next.op}:${answer.url}`);
      }
    });
  }

  // The page itself is refused: nothing on it is touched, and it is not asked for again.
  await withReader({ env: VIRTUAL, before: (message, browser) => {
    if (message.method === 'Page.navigate') {
      browser.answerSeen({ url: SEARCH, status: 429, type: 'Document', loaderId: `loader-${browser.loads + 1}` });
    }
  } }, async ({ browser, command }) => {
    const found = await command({ op: 'search', url: SEARCH });
    const asked = browser.since(0);
    if (found._response.status !== 429 || asked.pages !== 1) fail('refused_page_asked_again', { response: found._response, asked });
    refusedUntouched(found, { ...asked, pages: 0 }, 'refused_page_touched');
  });

  // The page is refused after the address moved to another host: still a refusal of the page.
  await withReader({ env: VIRTUAL, before: (message, browser) => {
    if (message.method === 'Page.navigate') {
      browser.answerSeen({ url: 'https://elsewhere.example.test/blocked', status: 999, type: 'Document',
        loaderId: `loader-${browser.loads + 1}` });
    }
  } }, async ({ browser, command }) => {
    const found = await command({ op: 'search', url: SEARCH });
    refusedUntouched(found, { ...browser.since(0), pages: 0 }, 'refused_moved_page_touched');
  });

  // The same, with the browser reporting the page's answer only after it has
  // said the page arrived: still caught before anything on the page is touched.
  {
    let reported = false;
    await withReader({ env: VIRTUAL, before: (message, browser) => {
      if (message.method === 'Runtime.evaluate' && browser.loads === 1 && !reported) {
        reported = true;
        browser.answerSeen({ url: 'https://elsewhere.example.test/blocked', status: 429, type: 'Document', loaderId: 'loader-1' });
      }
    } }, async ({ browser, command }) => {
      const found = await command({ op: 'search', url: SEARCH });
      if (found._response.status !== 429) fail('late_page_answer_missed', found._response);
      refusedUntouched(found, { ...browser.since(0), pages: 0 }, 'late_refused_page_touched');
    });
  }

  // Refused while the reader is idle between two commands: the next command
  // says so and does nothing.
  await withReader({ env: VIRTUAL }, async ({ browser, command }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'search_before_idle_refusal_wrong');
    browser.answerSeen(OWN_HOSTS[0]);
    await quiet(50);
    const from = browser.requests.length;
    refusedUntouched(await command({ op: 'details', jobId: JOB_ID }), browser.since(from), 'acted_after_idle_refusal');
  });
}

// ---- Whose account: the name in the account menu, and the session cookie. ---

if (wanted('account')) {
  // LinkedIn's current layout shows the account name only inside the account
  // menu. The reader opens that menu with a real click, and in a reading keeps
  // the name for later pages only while the browser's session cookie is the one
  // it was when the name was read.
  const MODERN = { modern: true, emptyResults: true, cookie: COOKIE_A };
  const EVIDENCE = ['authenticated', 'challenge', 'identities', 'linkedin', 'pathname', 'title'];
  /** Opens one more result page; it must name exactly `name`, or nobody when `name` is null. */
  const resultPage = async (command, name, code) => {
    const found = await command({ op: 'search', url: SEARCH });
    const names = JSON.stringify(found.auth?.identities);
    if (JSON.stringify(Object.keys(found.auth ?? {}).sort()) !== JSON.stringify(EVIDENCE) ||
        (name === null ? found.auth.authenticated !== false || names !== '[]' || found.stopReason !== 'authentication_required'
          : found.auth.authenticated !== true || names !== JSON.stringify([name]) || found.stopReason !== null)) {
      fail(code, { auth: found.auth, stop: found.stopReason });
    }
    return found;
  };
  const menuOpened = (browser, times, code) => {
    if (browser.menuOpens !== times || browser.menu) fail(code, { opened: browser.menuOpens, expected: times, leftOpen: browser.menu });
  };

  // (a) The same session cookie on every page of a reading: the menu is opened
  // once, on the first page, and every page still reports the one account.
  await withReader({ env: VIRTUAL, site: MODERN }, async ({ browser, command }) => {
    const first = await resultPage(command, ACCOUNT, 'first_page_not_named');
    // One click opens the menu and one closes it; the cookie is looked at just
    // before the menu is opened and just after the name is read.
    if (first._pace.clicks !== 2 || first._pace.accountMenus !== 1 || browser.cookieReads !== 2) {
      fail('first_page_menu_wrong', { pace: first._pace, reads: browser.cookieReads });
    }
    for (let page = 2; page <= 6; page++) {
      const later = await resultPage(command, ACCOUNT, `later_page_not_named:${page}`);
      // No click and no pointer move for the name: the cookie is looked at once.
      if (later._pace.clicks !== 0 || later._pace.pointerMoves !== 0 || later._pace.accountMenus !== 0 ||
          browser.cookieReads !== page + 1) {
        fail('later_page_touched_for_the_name', { page, pace: later._pace, reads: browser.cookieReads });
      }
    }
    menuOpened(browser, 1, 'menu_opened_again_with_the_same_cookie');
    if (browser.loads !== 6) fail('pages_not_separate_documents', browser.loads);
  });

  // The same with a whole result list read on each page.
  await withReader({ env: VIRTUAL, site: { ...MODERN, emptyResults: false } }, async ({ browser, command }) => {
    for (let page = 1; page <= 2; page++) {
      const found = await command({ op: 'search', url: SEARCH });
      wholeList(found, `list_not_read_on_the_current_layout:${page}`);
      if (JSON.stringify(found.auth.identities) !== JSON.stringify([ACCOUNT])) fail('list_page_not_named', found.auth);
    }
    menuOpened(browser, 1, 'menu_opened_again_while_reading_lists');
  });

  // (b) The cookie changes between two pages: the menu is opened again on the
  // next page, and the name read there is the one reported, so another account
  // is seen as another account.
  await withReader({ env: VIRTUAL, site: MODERN }, async ({ browser, command }) => {
    await resultPage(command, ACCOUNT, 'page_before_the_change_not_named');
    await resultPage(command, ACCOUNT, 'second_page_before_the_change_not_named');
    menuOpened(browser, 1, 'menu_count_before_the_change_wrong');
    browser.cookie = COOKIE_B;
    browser.account = OTHER_ACCOUNT;
    const changed = await resultPage(command, OTHER_ACCOUNT, 'earlier_name_given_to_another_session');
    if (changed._pace.clicks !== 2) fail('changed_session_not_read_with_the_menu', changed._pace);
    menuOpened(browser, 2, 'menu_not_opened_after_the_cookie_changed');
    // That session's name is then kept in the same way.
    await resultPage(command, OTHER_ACCOUNT, 'new_session_name_not_kept');
    menuOpened(browser, 2, 'menu_opened_again_in_the_new_session');
    // A new cookie for the same account is still a change: the name is read again.
    browser.cookie = COOKIE_C;
    await resultPage(command, OTHER_ACCOUNT, 'page_after_a_renewed_cookie_not_named');
    menuOpened(browser, 3, 'menu_not_opened_after_the_cookie_was_renewed');
    // Back to the first cookie: its name was dropped when the cookie changed.
    browser.cookie = COOKIE_A;
    browser.account = ACCOUNT;
    await resultPage(command, ACCOUNT, 'page_back_on_the_first_session_not_named');
    menuOpened(browser, 4, 'dropped_name_used_again');
  });

  // The cookie changes while the name is being read: nobody can say which
  // session that name belongs to, so it is not accepted. The page names
  // nobody, the menu is not tried a second time, and the reading ends there.
  {
    let reads = 0;
    await withReader({ env: VIRTUAL, site: MODERN, before: (message, browser) => {
      if (message.method === 'Network.getCookies' && ++reads === 2) browser.cookie = COOKIE_B;
    } }, async ({ browser, command }) => {
      const moving = await resultPage(command, null, 'name_accepted_across_a_cookie_that_moved');
      if (moving._pace.accountMenus !== 1 || moving._pace.clicks !== 2) fail('moving_cookie_menu_wrong', moving._pace);
      menuOpened(browser, 1, 'menu_tried_again_after_the_cookie_moved');
      if (browser.loads !== 1) fail('page_asked_again_after_the_cookie_moved', browser.loads);
      await nothingLater(browser, command, 'acted_after_an_unaccepted_name');
      menuOpened(browser, 1, 'menu_opened_after_the_reading_ended');
    });
  }

  // The same page, no new one loaded: a result list and the jobs opened beside
  // it are one page. The cookie is looked at before the name is used for the
  // job, and while it is unchanged the menu stays shut.
  const LISTED = { ...MODERN, emptyResults: false };
  const jobFromList = async (command, name, code) => {
    const job = await command({ op: 'details', jobId: JOB_ID });
    if (job.fromList !== 'opened' || job.via !== 'pane' || job.auth?.authenticated !== true ||
        JSON.stringify(job.auth.identities) !== JSON.stringify([name])) fail(code, { auth: job.auth, from: job.fromList, via: job.via });
    return job;
  };
  await withReader({ env: VIRTUAL, site: LISTED }, async ({ browser, command }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_a_job_not_read');
    const reads = browser.cookieReads;
    const job = await jobFromList(command, ACCOUNT, 'job_on_the_same_page_not_named');
    if (browser.cookieReads !== reads + 1 || job._pace.accountMenus !== 0) {
      fail('name_used_on_the_same_page_without_the_cookie', { reads: browser.cookieReads - reads, pace: job._pace });
    }
    menuOpened(browser, 1, 'menu_opened_again_on_the_same_page');
    if (browser.loads !== 1) fail('job_from_the_list_loaded_a_page', browser.loads);
  });
  // The cookie and the account change under that one page: the job opened next
  // is read as the account the browser is in now, never as the earlier one.
  await withReader({ env: VIRTUAL, site: LISTED }, async ({ browser, command }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_the_session_changed_not_read');
    browser.cookie = COOKIE_B;
    browser.account = OTHER_ACCOUNT;
    const reads = browser.cookieReads;
    const job = await jobFromList(command, OTHER_ACCOUNT, 'earlier_name_given_to_another_session_on_the_same_page');
    if (browser.cookieReads < reads + 2 || job._pace.accountMenus !== 1) {
      fail('changed_session_on_the_same_page_not_read_with_the_menu', { reads: browser.cookieReads - reads, pace: job._pace });
    }
    menuOpened(browser, 2, 'menu_not_opened_after_the_session_changed_on_the_same_page');
    if (browser.loads !== 1) fail('session_change_loaded_a_page', browser.loads);
  });
  // With no cookie to go by, the name is read from the menu at every look,
  // on the same page too.
  await withReader({ env: VIRTUAL, site: { ...LISTED, cookie: null } }, async ({ browser, command }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_without_a_cookie_not_read');
    await jobFromList(command, ACCOUNT, 'job_without_a_cookie_not_named');
    menuOpened(browser, 2, 'name_used_on_the_same_page_with_no_cookie');
  });

  // (c) No evidence about the session: the menu is opened on every new page.
  // No session cookie at all, or one with no value.
  for (const cookie of [null, '']) {
    await withReader({ env: VIRTUAL, site: { ...MODERN, cookie } }, async ({ browser, command }) => {
      for (let page = 1; page <= 3; page++) {
        const found = await resultPage(command, ACCOUNT, `page_without_a_cookie_not_named:${page}`);
        if (found._pace.clicks !== 2 || found._pace.accountMenus !== 1) fail('menu_not_used_without_a_cookie', { page, pace: found._pace });
      }
      menuOpened(browser, 3, 'name_kept_without_a_session_cookie');
      // Once there is a cookie, the next page reads the name with it and later pages keep it.
      browser.cookie = COOKIE_A;
      await resultPage(command, ACCOUNT, 'page_with_a_new_cookie_not_named');
      await resultPage(command, ACCOUNT, 'page_after_a_new_cookie_not_named');
      menuOpened(browser, 4, 'menu_count_once_a_cookie_exists_wrong');
    });
  }
  // The browser refuses to say what the cookie is.
  {
    let refuse = true;
    await withReader({ env: VIRTUAL, site: MODERN, before: message =>
      (refuse && message.method === 'Network.getCookies' ? { error: { code: -32000, message: 'Not allowed' } } : undefined),
    }, async ({ browser, command }) => {
      for (let page = 1; page <= 3; page++) await resultPage(command, ACCOUNT, `page_with_an_unreadable_cookie_not_named:${page}`);
      menuOpened(browser, 3, 'name_kept_with_an_unreadable_cookie');
      refuse = false;
      await resultPage(command, ACCOUNT, 'page_with_a_readable_cookie_not_named');
      await resultPage(command, ACCOUNT, 'page_after_a_readable_cookie_not_named');
      menuOpened(browser, 4, 'menu_count_once_the_cookie_is_readable_wrong');
    });
  }
  // The browser does not answer the question in the time the reader waits for
  // any answer (shortened here, on the real clock), with time left for the
  // command: the menu is opened, as for a refused question.
  await withReader({ env: { COMPASS_TEST_CDP_TIMEOUT_MS: '40' }, site: MODERN,
    before: message => (message.method === 'Network.getCookies' ? 'silent' : undefined),
  }, async ({ browser, command }) => {
    for (let page = 1; page <= 2; page++) await resultPage(command, ACCOUNT, `page_with_an_unanswered_cookie_not_named:${page}`);
    menuOpened(browser, 2, 'name_kept_with_an_unanswered_cookie');
  });
  // No answer and no time left: the command ran out of time, and says that. It
  // names the question it was waiting on, and nothing more.
  await withReader({ env: { COMPASS_TEST_PACE_SCALE: '0' }, site: MODERN,
    before: message => (message.method === 'Network.getCookies' ? 'silent' : undefined),
  }, async ({ browser, attempt }) => {
    const cut = await attempt({ op: 'search', url: SEARCH, budgetMs: 600 });
    if (JSON.stringify(cut.reply) !== JSON.stringify({ ok: false, error: 'time_budget',
      browserDiagnostic: { method: 'Network.getCookies', category: 'command_failed' } }) || cut.ms < 450 || cut.ms > 2_500) {
      fail('unanswered_cookie_outlasted_the_time_limit', { reply: cut.reply, ms: cut.ms });
    }
    const asked = browser.requests.length;
    await quiet(150);
    if (browser.menuOpens !== 0 || browser.since(0).input !== 0 || browser.requests.length !== asked) {
      fail('acted_while_out_of_time', { opened: browser.menuOpens, input: browser.since(0).input });
    }
  });
  // LinkedIn refuses a request while the cookie is being asked for: the page is
  // reported as refused, and the menu is not opened.
  {
    let refusedAt = null;
    await withReader({ env: VIRTUAL, site: MODERN, before: (message, browser) => {
      if (message.method !== 'Network.getCookies') return undefined;
      browser.answerSeen(OWN_HOSTS[0]);
      refusedAt = browser.requests.length;
      return { error: { code: -32000, message: 'Not allowed' } };
    } }, async ({ browser, command }) => {
      const found = await command({ op: 'search', url: SEARCH });
      if (refusedAt === null) fail('cookie_never_asked_for');
      refusedThere(found, browser.since(refusedAt), 'kept_going_after_a_refusal_at_the_cookie');
      if (browser.menuOpens !== 0 || found._pace.clicks !== 0) fail('menu_opened_after_a_refusal', { opened: browser.menuOpens, pace: found._pace });
    });
  }

  // (d) A sign-in session (no reading command): the name is never carried from
  // one page to the next, whatever the cookie. On the page it was read on it
  // is used again only after the cookie has been looked at and found unchanged.
  await withReader({ env: VIRTUAL, site: MODERN }, async ({ browser, command }) => {
    const signedInAs = (result, name, code) => {
      if (result.authenticated !== true || JSON.stringify(result.identities) !== JSON.stringify([name])) fail(code, result);
    };
    for (let page = 1; page <= 3; page++) {
      const opened = await command({ op: 'desktop' });
      signedInAs(opened, ACCOUNT, `sign_in_page_not_named:${page}`);
      if (opened._pace.clicks !== 2) fail('sign_in_page_did_not_use_the_menu', { page, pace: opened._pace });
      menuOpened(browser, page, `sign_in_menu_count_wrong:${page}`);
      // Looking again at the same page needs no second opening: one look at the cookie.
      const reads = browser.cookieReads;
      const again = await command({ op: 'probe' });
      signedInAs(again, ACCOUNT, `sign_in_page_not_named_on_a_second_look:${page}`);
      if (again._pace.clicks !== 0 || browser.cookieReads !== reads + 1) {
        fail('second_look_at_a_sign_in_page_wrong', { page, pace: again._pace, reads: browser.cookieReads - reads });
      }
      menuOpened(browser, page, `sign_in_menu_opened_on_a_second_look:${page}`);
    }
    // The first page of a reading that follows in the same browser session reads
    // the name again as well: a name from a sign-in page is good for that page only.
    await resultPage(command, ACCOUNT, 'first_reading_page_after_sign_in_not_named');
    menuOpened(browser, 4, 'sign_in_name_carried_into_a_reading');
    await resultPage(command, ACCOUNT, 'second_reading_page_after_sign_in_not_named');
    menuOpened(browser, 4, 'reading_name_not_kept_after_sign_in');
  });
  // The owner signs in to another account on the page the worker is watching:
  // the next look names that account, not the one seen before.
  await withReader({ env: VIRTUAL, site: MODERN }, async ({ browser, command }) => {
    const first = await command({ op: 'desktop' });
    if (JSON.stringify(first.identities) !== JSON.stringify([ACCOUNT])) fail('sign_in_page_before_a_switch_not_named', first);
    browser.cookie = COOKIE_B;
    browser.account = OTHER_ACCOUNT;
    const switched = await command({ op: 'probe' });
    if (switched.authenticated !== true || JSON.stringify(switched.identities) !== JSON.stringify([OTHER_ACCOUNT])) {
      fail('earlier_name_given_after_a_switch_on_the_sign_in_page', switched);
    }
    menuOpened(browser, 2, 'menu_not_opened_after_a_switch_on_the_sign_in_page');
    // With no cookie to go by, every look opens the menu.
    browser.cookie = null;
    await command({ op: 'probe' });
    await command({ op: 'probe' });
    menuOpened(browser, 4, 'sign_in_name_used_again_with_no_cookie');
  });

  // (e) A page that shows a name itself, and one that draws its navigation
  // late, are still signed-in pages. A name on the page is the one reported,
  // and it drops the name kept from the menu: the next plain signed-in page
  // opens the menu again, even with the same cookie.
  await withReader({ env: VIRTUAL, site: MODERN }, async ({ browser, command }) => {
    let opened = 0;
    const signedIn = async code => {
      browser.kind = 'signed-in';
      await resultPage(command, ACCOUNT, code);
    };
    await signedIn('page_before_a_named_page_not_named');
    menuOpened(browser, opened += 1, 'menu_count_before_a_named_page_wrong');

    // A page that shows a name itself reports that name, not the one kept.
    browser.kind = 'named';
    browser.account = OTHER_ACCOUNT;
    await resultPage(command, OTHER_ACCOUNT, 'name_on_the_page_not_reported');
    menuOpened(browser, opened, 'menu_opened_for_a_name_on_the_page');
    browser.account = ACCOUNT;
    await signedIn('page_after_a_named_page_not_named');
    menuOpened(browser, opened += 1, 'name_kept_across_a_named_page');

    // A signed-in page that draws its navigation a moment late is still a plain
    // signed-in page once it has: the name is kept, and the menu stays shut.
    browser.kind = 'late';
    const late = await resultPage(command, ACCOUNT, 'late_navigation_page_not_named');
    if (late._pace.clicks !== 0) fail('menu_opened_for_a_late_navigation', late._pace);
    await signedIn('page_after_a_late_navigation_not_named');
    menuOpened(browser, opened, 'menu_count_after_a_late_navigation_wrong');
    // With another cookie by then, the late page reads the name with the menu.
    browser.cookie = COOKIE_B;
    browser.kind = 'late';
    await resultPage(command, ACCOUNT, 'late_page_in_another_session_not_named');
    menuOpened(browser, opened += 1, 'late_page_kept_a_name_across_sessions');
  });

  // A check, or a page without the English navigation, names nobody, and it
  // ends the reading: no later command opens a page, presses or scrolls, so a
  // name kept from before is never used again in this session.
  for (const kind of ['check', 'translated']) {
    await withReader({ env: VIRTUAL, site: MODERN }, async ({ browser, command }) => {
      await resultPage(command, ACCOUNT, `page_before_a_${kind}_page_not_named`);
      menuOpened(browser, 1, `menu_count_before_a_${kind}_page_wrong`);
      browser.kind = kind;
      const from = browser.requests.length;
      const unnamed = await command({ op: 'search', url: SEARCH });
      if (unnamed.auth.challenge !== (kind === 'check') || unnamed.auth.authenticated !== false ||
          unnamed.auth.identities.length !== 0 || unnamed.stopReason !== 'authentication_required' ||
          unnamed.items.length !== 0 || unnamed._pace.clicks !== 0 || browser.since(from).input !== 0) {
        fail(`${kind}_page_wrong`, { auth: unnamed.auth, pace: unnamed._pace, asked: browser.since(from) });
      }
      menuOpened(browser, 1, `menu_opened_on_a_${kind}_page`);
      // The page is a plain signed-in one again, and the cookie is the same:
      // still nothing is opened, and the earlier name is not given to anything.
      browser.kind = 'signed-in';
      browser.shown = 'signed-in';
      const loads = browser.loads;
      await nothingLater(browser, command, `acted_after_a_${kind}_page`);
      if (browser.loads !== loads) fail(`page_opened_after_a_${kind}_page`, browser.loads - loads);
      menuOpened(browser, 1, `menu_opened_after_a_${kind}_page`);
    });
  }
}

// ---- Sign-in trouble during a reading: the reader stops and stays stopped. ---

if (wanted('stop')) {
  /** Calls `act` once, just before the browser answers the `nth` wheel event sent while a job is open. */
  const atJobWheel = (nth, act) => {
    let seen = 0;
    return (message, browser) => {
      if (message.method === 'Input.dispatchMouseEvent' && message.params.type === 'mouseWheel' &&
          browser.selected !== null && ++seen === nth) act(browser);
    };
  };
  const isCheck = (result, code) => {
    if (result.auth.challenge !== true || result.auth.authenticated !== false) fail(code, result.auth);
  };

  // The ways a page can turn while its list is being scrolled: it shows a check
  // where it stands, or the browser reports that it went to a check's address,
  // as a new page or without loading one.
  const TURNS = {
    page_shows_a_check: browser => { browser.shown = 'check'; },
    page_goes_to_a_check: browser => browser.addressChanged(CHECK_ADDRESS),
    page_address_becomes_a_check: browser => browser.addressChanged(CHECK_ADDRESS, { within: true }),
    page_goes_to_sign_in: browser => browser.addressChanged('https://www.linkedin.com/login?session_redirect=fixture'),
  };
  for (const [name, turn] of Object.entries(TURNS)) {
    // Mid-scroll. The page turns while the browser is answering one wheel or
    // pointer event; that event is the last input of the session.
    let turnedAt = null;
    await withReader({ env: VIRTUAL, before: atInput(6, browser => {
      turn(browser);
      turnedAt = browser.requests.length;
    }) }, async ({ browser, command }) => {
      const found = await command({ op: 'search', url: SEARCH });
      if (turnedAt === null) fail('page_never_turned', name);
      // Nothing of the list it had read so far comes back.
      stoppedThere(found, browser.since(turnedAt), `kept_scrolling_after:${name}`);
      isCheck(found, `turned_page_not_reported_as_a_check:${name}`);
      if (name === 'page_goes_to_sign_in' && !found.auth.pathname.startsWith('/login')) fail('sign_in_address_not_kept', found.auth);
      if (name === 'page_goes_to_a_check' && !found.auth.pathname.startsWith('/checkpoint/')) fail('check_address_not_kept', found.auth);
      await nothingLater(browser, command, `acted_after:${name}`);
      if (browser.loads !== 1) fail(`page_opened_after:${name}`, browser.loads);
    });

    // Mid-job-read. The job was opened from the list and is being scrolled.
    turnedAt = null;
    await withReader({ env: VIRTUAL, before: atJobWheel(2, browser => {
      turn(browser);
      turnedAt = browser.requests.length;
    }) }, async ({ browser, command }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), `list_before_a_job_not_read:${name}`);
      const job = await command({ op: 'details', jobId: JOB_ID });
      if (turnedAt === null) fail('page_never_turned_under_a_job', name);
      // The job's text, read before the page turned, is not handed over.
      stoppedThere(job, browser.since(turnedAt), `kept_reading_a_job_after:${name}`);
      isCheck(job, `turned_job_not_reported_as_a_check:${name}`);
      if ('fromList' in job || 'via' in job) fail(`job_handed_over_after:${name}`, Object.keys(job));
      await nothingLater(browser, command, `acted_after_a_job:${name}`);
      if (browser.loads !== 1) fail(`page_opened_after_a_job:${name}`, browser.loads);
    });

    // Between two commands, while the reader is idle.
    await withReader({ env: VIRTUAL }, async ({ browser, command }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), `list_before_idle_not_read:${name}`);
      turn(browser);
      await quiet(50);
      const from = browser.requests.length;
      const next = await command({ op: 'details', jobId: JOB_ID });
      // The one thing the reader may still do is look at the page.
      const asked = browser.since(from);
      stoppedThere(next, asked, `acted_after_idle:${name}`);
      isCheck(next, `idle_turn_not_reported_as_a_check:${name}`);
      if (browser.requests.slice(from).some(item => item.method !== 'Runtime.evaluate') || asked.total > 2) {
        fail(`browser_asked_more_than_a_look_after_idle:${name}`, browser.requests.slice(from));
      }
      await nothingLater(browser, command, `acted_later_after_idle:${name}`);
    });
  }

  // The job's own page, asked for by its address, is a check: the same.
  await withReader({ env: VIRTUAL }, async ({ browser, command }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_a_check_page_not_read');
    browser.kind = 'check';
    const from = browser.requests.length;
    const job = await command({ op: 'details', jobId: JOB_ID, byAddress: true });
    isCheck(job, 'check_page_not_reported');
    if (job.stopReason === undefined && job.auth.authenticated !== false) fail('check_page_wrong', job);
    if (browser.since(from).input !== 0 || browser.since(from).pages !== 1) fail('check_page_touched', browser.since(from));
    await nothingLater(browser, command, 'acted_after_a_check_page');
  });

  // What is not sign-in trouble: a frame inside the page going to such an
  // address (an embedded sign-in box is not the page), and the page going to
  // another ordinary address. The list is read whole.
  for (const [name, turn] of Object.entries({
    inner_frame: browser => browser.addressChanged(CHECK_ADDRESS, { parent: true }),
    ordinary_address: browser => browser.addressChanged(`${SEARCH}&currentJobId=${JOB_ID}`, { within: true }),
  })) {
    await withReader({ env: VIRTUAL, before: atInput(6, turn) }, async ({ command }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), `stopped_for:${name}`);
      const sure = await command({ op: 'acknowledge' });
      if (sure.clear !== true) fail(`not_clear_after:${name}`, sure);
    });
  }

  // A sign-in session is the owner's: its pages are sign-in pages, and nothing
  // there stops the session.
  await withReader({ env: VIRTUAL, site: { modern: true, cookie: COOKIE_A } }, async ({ browser, command }) => {
    await command({ op: 'login' });
    browser.addressChanged('https://www.linkedin.com/login');
    browser.addressChanged(CHECK_ADDRESS);
    await quiet(30);
    const seen = await command({ op: 'desktop' });
    if (seen.authenticated !== true || seen.signInStop !== undefined) fail('sign_in_session_stopped', seen);
    if ((await command({ op: 'acknowledge' })).clear !== true) fail('sign_in_session_not_clear');
  });

  // The reader looks at the page before every pointer or wheel event of a reading.
  await withReader({ env: VIRTUAL }, async ({ browser, command }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_for_the_look_count_not_read');
    let looked = false;
    for (const asked of browser.requests) {
      if (asked.method === 'Runtime.evaluate') looked = looked || asked.check;
      else if (asked.method === 'Input.dispatchMouseEvent') {
        if (!looked) fail('input_sent_without_a_look_at_the_page', asked.type);
        looked = false;
      }
    }
  });
}

// ---- Ending a session: the last question, and closing the tab. --------------

if (wanted('ending')) {
  const closing = async (attempt, code) => {
    const { reply, ms } = await attempt({ op: 'close' });
    if (reply.ok !== true || typeof reply.result?.closed !== 'boolean') fail(code, reply);
    return { closed: reply.result.closed, ms };
  };

  // Nothing happened: the last question says so, and asks the page nothing
  // but one look. Then the tab is closed and the browser no longer lists it.
  await withReader({ env: VIRTUAL }, async ({ browser, command, attempt }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_the_end_not_read');
    const from = browser.requests.length;
    const sure = await command({ op: 'acknowledge' });
    if (sure.clear !== true || sure.refused !== undefined || sure.signInStop !== undefined) fail('quiet_session_not_clear', sure);
    if (browser.since(from).input !== 0 || browser.since(from).pages !== 0 || browser.since(from).total > 1) {
      fail('last_question_touched_the_page', browser.requests.slice(from));
    }
    const end = await closing(attempt, 'close_not_answered');
    if (end.closed !== true || browser.targets.size !== 0 || browser.closes !== 1) {
      fail('tab_not_closed', { end, left: browser.targets.size, closes: browser.closes });
    }
  });

  // LinkedIn refuses a request after the last answer the worker got: the last
  // question reports it, exactly as a command would have.
  for (const answer of OWN_HOSTS) {
    await withReader({ env: VIRTUAL }, async ({ browser, command }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_a_late_refusal_not_read');
      browser.answerSeen(answer);
      await quiet(50);
      const from = browser.requests.length;
      refusedUntouched(await command({ op: 'acknowledge' }), browser.since(from), `late_refusal_not_reported:${answer.url}`);
    });
  }
  // A refusal from a host that is not LinkedIn's is still nothing.
  await withReader({ env: VIRTUAL }, async ({ browser, command }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_another_hosts_refusal_not_read');
    for (const answer of NOT_A_REFUSAL) browser.answerSeen(answer);
    await quiet(50);
    if ((await command({ op: 'acknowledge' })).clear !== true) fail('another_hosts_refusal_reported_at_the_end');
  });
  // The page turns into a check after the last answer: reported too, by the
  // look the last question takes or by the address the browser reported.
  for (const turn of [browser => { browser.shown = 'check'; }, browser => browser.addressChanged(CHECK_ADDRESS)]) {
    await withReader({ env: VIRTUAL }, async ({ browser, command }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_a_late_check_not_read');
      turn(browser);
      await quiet(50);
      const from = browser.requests.length;
      const sure = await command({ op: 'acknowledge' });
      stoppedThere(sure, browser.since(from), 'late_check_not_reported');
      if (sure.auth.challenge !== true) fail('late_check_not_a_check', sure.auth);
    });
  }
  // A session that read nothing has nothing to report.
  await withReader({ env: VIRTUAL }, async ({ browser, command }) => {
    const sure = await command({ op: 'acknowledge' });
    if (sure.clear !== true || browser.since(0).input !== 0 || browser.since(0).pages !== 0) fail('idle_session_not_clear', sure);
  });

  // A command that ran out of the time the worker gave it does not leave the
  // tab open: closing has its own short time.
  await withReader({ env: VIRTUAL }, async ({ browser, attempt }) => {
    const cut = await attempt({ op: 'search', url: SEARCH, budgetMs: 5_000 });
    if (cut.reply.error !== 'time_budget') fail('command_not_cut_short', cut.reply);
    const end = await closing(attempt, 'close_after_time_ran_out_not_answered');
    if (end.closed !== true || browser.targets.size !== 0) fail('tab_left_open_after_time_ran_out', { end, left: browser.targets.size });
  });
  // The same when the worker simply ends the session without asking.
  {
    const left = await withReader({ env: VIRTUAL }, async ({ browser, attempt }) => {
      const cut = await attempt({ op: 'search', url: SEARCH, budgetMs: 5_000 });
      if (cut.reply.error !== 'time_budget') fail('command_not_cut_short_before_the_end', cut.reply);
      return browser;
    });
    if (left.targets.size !== 0 || left.closes !== 1) fail('tab_left_open_when_the_session_ended', { left: left.targets.size, closes: left.closes });
  }
  // After a refusal and after sign-in trouble the tab is closed as well.
  for (const trouble of [browser => browser.answerSeen(OWN_HOSTS[0]), browser => { browser.shown = 'check'; }]) {
    await withReader({ env: VIRTUAL, before: atInput(4, trouble) }, async ({ browser, command, attempt }) => {
      const found = await command({ op: 'search', url: SEARCH });
      if (found.refused !== true && found.signInStop !== true) fail('trouble_not_reported_before_the_end', found);
      const end = await closing(attempt, 'close_after_trouble_not_answered');
      if (end.closed !== true || browser.targets.size !== 0) fail('tab_left_open_after_trouble', { end, left: browser.targets.size });
    });
  }

  // The browser does not confirm: the answer says the tab is not known to be
  // closed, and it comes within the short time closing has (real clock here).
  const SHORT = { COMPASS_TEST_CDP_TIMEOUT_MS: '40', COMPASS_TEST_PACE_SCALE: '0' };
  const unconfirmed = {
    close_unanswered: message => (message.method === 'Target.closeTarget' ? 'silent' : undefined),
    list_unanswered: message => (message.method === 'Target.getTargets' ? 'silent' : undefined),
    close_refused: message => (message.method === 'Target.closeTarget' ? { error: { code: -32000, message: 'No target' } } : undefined),
    tab_still_listed: (message, browser) => {
      if (message.method === 'Target.closeTarget') browser.targets.add('fixture-target-copy');
      if (message.method === 'Target.getTargets') browser.targets.add('fixture-target');
    },
    // The connection ends before the browser said it closed the tab.
    connection_lost: (message, browser) => {
      if (message.method !== 'Target.closeTarget') return undefined;
      browser.socket.close();
      return 'silent';
    },
  };
  for (const [name, before] of Object.entries(unconfirmed)) {
    await withReader({ env: SHORT, site: { emptyResults: true }, before }, async ({ command, attempt }) => {
      await command({ op: 'search', url: SEARCH });
      const end = await closing(attempt, `close_not_answered:${name}`);
      if (end.closed !== false || end.ms > 3_000) fail(`unconfirmed_close_wrong:${name}`, end);
    });
  }
  // The browser says it closed the tab and then ends the connection itself, as
  // one whose last tab this was does: the tab is gone with it.
  await withReader({ env: SHORT, site: { emptyResults: true }, before: (message, browser) => {
    if (message.method !== 'Target.getTargets') return undefined;
    browser.socket.close();
    return 'silent';
  } }, async ({ command, attempt }) => {
    await command({ op: 'search', url: SEARCH });
    const end = await closing(attempt, 'close_not_answered:browser_left');
    if (end.closed !== true || end.ms > 3_000) fail('browser_that_left_not_taken_as_closed', end);
  });

  // ---- Told to end by a signal: from the worker, or from whatever stops it. ----

  // Part-way down a list. The browser is still answering one wheel event when
  // the signal comes: the command stops there, nothing more is sent to the
  // page, and the reader stays to answer the worker's last question and to
  // close its tab.
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    let tell = null, toldAt = null;
    const midScroll = (message, browser) => {
      if (toldAt !== null || message.method !== 'Input.dispatchMouseEvent' || message.params.type !== 'mouseWheel' ||
          ++midScroll.seen < 6) return undefined;
      toldAt = browser.requests.length;
      tell(name);
      return 'silent';
    };
    midScroll.seen = 0;
    await withReader({ env: VIRTUAL, before: midScroll }, async ({ browser, command, attempt, signal, exited }) => {
      tell = signal;
      const cut = await attempt({ op: 'search', url: SEARCH });
      if (toldAt === null) fail('reader_never_signalled', name);
      if (cut.reply.ok !== false || cut.reply.error !== 'reader_ending') fail(`signalled_command_not_ended:${name}`, cut.reply);
      if (browser.since(toldAt).total !== 0) fail(`acted_after_the_signal:${name}`, browser.requests.slice(toldAt));
      // A reading command sent afterwards is refused and asks the browser nothing.
      for (const next of [{ op: 'search', url: SEARCH }, { op: 'details', jobId: JOB_ID }, { op: 'probe' }]) {
        const later = await attempt(next);
        if (later.reply.ok !== false || later.reply.error !== 'reader_ending' || browser.since(toldAt).total !== 0) {
          fail(`command_ran_after_the_signal:${name}:${next.op}`, { reply: later.reply, asked: browser.since(toldAt) });
        }
      }
      // The last question is still answered, with one look at the page and nothing touched.
      const sure = await command({ op: 'acknowledge' });
      const asked = browser.since(toldAt);
      if (sure.clear !== true || asked.input !== 0 || asked.pages !== 0 || asked.total !== 1) {
        fail(`last_question_after_the_signal_wrong:${name}`, { sure, asked });
      }
      const end = await closing(attempt, `close_after_the_signal_not_answered:${name}`);
      if (end.closed !== true || browser.targets.size !== 0) fail(`tab_left_open_after_the_signal:${name}`, end);
      const code = await within(exited, 3_000);
      if (code !== 0) fail(`signalled_reader_did_not_end_cleanly:${name}`, code);
    });
  }

  // The same while the reader waits between two events, on the real clock and
  // with the browser answering everything: the wait ends there and no further
  // event follows it, beyond one that was already on its way.
  {
    let tell = null, toldAt = null, wheel = 0;
    const midWait = (message, browser) => {
      if (toldAt === null && message.method === 'Input.dispatchMouseEvent' && message.params.type === 'mouseWheel' && ++wheel === 4) {
        toldAt = browser.requests.length;
        tell('SIGTERM');
      }
      return undefined;
    };
    await withReader({ env: { COMPASS_TEST_PACE_SCALE: '0.2' }, before: midWait }, async ({ browser, attempt, signal }) => {
      tell = signal;
      const cut = await attempt({ op: 'search', url: SEARCH }, 30_000);
      if (toldAt === null) fail('waiting_reader_never_signalled');
      if (cut.reply.ok !== false || cut.reply.error !== 'reader_ending') fail('waiting_reader_not_ended', cut.reply);
      await quiet(400);
      const asked = browser.since(toldAt);
      if (asked.input > 1 || asked.pages !== 0) fail('went_on_after_a_wait_was_ended', asked);
      const end = await closing(attempt, 'close_after_an_ended_wait_not_answered');
      if (end.closed !== true || browser.targets.size !== 0) fail('tab_left_open_after_an_ended_wait', end);
    });
  }

  // Told to end while idle, and then LinkedIn refuses a request or the page
  // turns into a check: the last question still reports it.
  for (const trouble of [browser => browser.answerSeen(OWN_HOSTS[0]), browser => { browser.shown = 'check'; }]) {
    await withReader({ env: VIRTUAL }, async ({ browser, command, signal }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_the_signal_not_read');
      signal('SIGTERM');
      await quiet(50);
      trouble(browser);
      await quiet(50);
      const from = browser.requests.length;
      const sure = await command({ op: 'acknowledge' });
      if (sure.refused !== true && sure.signInStop !== true) fail('trouble_after_the_signal_not_reported', sure);
      if (browser.since(from).input !== 0 || browser.since(from).pages !== 0) fail('page_touched_after_the_signal', browser.since(from));
    });
  }

  // Told to end, and the worker never asks anything more (it is gone, or
  // busy): the reader closes its own tab and ends, in a short time of its own.
  await withReader({ env: SHORT, site: { emptyResults: true } }, async ({ browser, command, signal, exited }) => {
    await command({ op: 'search', url: SEARCH });
    if (browser.targets.size !== 1) fail('no_tab_before_the_signal', browser.targets.size);
    const from = browser.requests.length;
    signal('SIGTERM');
    const code = await within(exited, 4_000);
    if (code === 'still_running' || code === 0) fail('reader_left_alone_did_not_end', code);
    if (browser.targets.size !== 0 || browser.closes !== 1) fail('reader_left_alone_kept_its_tab', { left: browser.targets.size, closes: browser.closes });
    if (browser.since(from).input !== 0 || browser.since(from).pages !== 0) fail('reader_left_alone_touched_the_page', browser.since(from));
  });

  // A sign-in session is told to end the same way: the look it was taking at
  // the page stops, and the tab is closed.
  {
    let tell = null, toldAt = null;
    const midLook = (message, browser) => {
      if (toldAt !== null || message.method !== 'Runtime.evaluate' || !message.params.expression.includes('needsAccountMenu')) return undefined;
      toldAt = browser.requests.length;
      tell('SIGTERM');
      return 'silent';
    };
    await withReader({ env: VIRTUAL, before: midLook }, async ({ browser, attempt, signal }) => {
      tell = signal;
      const cut = await attempt({ op: 'probe' });
      if (toldAt === null) fail('sign_in_reader_never_signalled');
      if (cut.reply.ok !== false || cut.reply.error !== 'reader_ending') fail('signalled_sign_in_look_not_ended', cut.reply);
      if (browser.since(toldAt).total !== 0 || browser.menuOpens !== 0) fail('sign_in_page_touched_after_the_signal', browser.since(toldAt));
      const end = await closing(attempt, 'close_of_a_signalled_sign_in_not_answered');
      if (end.closed !== true || browser.targets.size !== 0) fail('sign_in_tab_left_open_after_the_signal', end);
    });
  }
}

process.stdout.write(JSON.stringify({ ok: true }) + '\n');
