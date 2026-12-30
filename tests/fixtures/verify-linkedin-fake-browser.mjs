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
// 'refusals', 'account', 'stop', 'ending' and 'fresh'. With none named, all of
// them run.
const PARTS = ['clock', 'refusals', 'account', 'stop', 'ending', 'fresh'];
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
// Two of them concern cookies and no more: one reads LinkedIn's cookies, the
// other removes one, and the reader's source uses that one in a single place
// (before a sign-in that has to be seen to happen).
const COOKIE_METHODS = [...LISTED_METHODS].filter(method => /cookie/i.test(method)).sort();
if (JSON.stringify(COOKIE_METHODS) !== JSON.stringify(['Network.deleteCookies', 'Network.getCookies'])) {
  fail('cookie_methods_not_listed_exactly', [...LISTED_METHODS]);
}
{
  const source = readFileSync(transportPath, 'utf8');
  const removals = [...source.matchAll(/cdp\('Network\.deleteCookies'/g)].length;
  const inForget = /async function forgetSession\(\) \{[\s\S]*?cdp\('Network\.deleteCookies', \{ name: 'li_at',[\s\S]*?\n\}\n/.test(source);
  if (removals !== 1 || !inForget || /Network\.(setCookie|setCookies|clearBrowserCookies)|Storage\./.test(source)) {
    fail('cookie_removed_elsewhere_or_changed', { removals, inForget });
  }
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
 *                  navigation is drawn after the first look), 'slow' (drawn
 *                  only after five looks of any kind at the page) or 'named'
 *                  (the page itself shows the name in `account`).
 *     account      whose account the browser is signed in to.
 *     cookie       the LinkedIn session cookie, or null for none.
 *     emptyResults result pages say "no matching jobs".
 *     cardFound    whether the result list still holds the job's card.
 *     announces    whether the browser says when a tab is made or destroyed,
 *                  once asked to (Chrome does).
 *     keepsCookie  the browser answers a request to remove the session cookie
 *                  and keeps it.
 *     offsite      the page is no longer LinkedIn's own: it went to another site.
 *     navBeforeForm the sign-in page first shows LinkedIn's navigation with its
 *                  account button, and its form only from the second look on.
 * `expected` is the account name the worker gives the reader when it connects
 * (null for none, as in a sign-in session). With `connect: false` the check
 * sends the first command itself.
 * A check may also change the page that is already open: `shown` is what that
 * page is now ('check' turns it into a check with no new page loaded), and
 * `addressChanged(url)` has the browser report that the page went to `url`.
 */
async function withReader({ env = {}, before = () => {}, site = {}, expected = ACCOUNT, connect = true }, run) {
  const { server, browser } = await startBrowser({ before, site });
  return await readWith({ server, browser, env, expected, connect }, run);
}

/** The scripted browser alone: a server for one reader to connect to, and the browser's state. */
async function startBrowser({ before = () => {}, site = {} }) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  const browser = { requests: [], top: 0, loads: 0, socket: null,
    modern: false, kind: 'signed-in', shown: 'signed-in', account: ACCOUNT, cookie: COOKIE_A, emptyResults: false,
    menu: false, menuOpens: 0, looks: 0, cookieReads: 0, cookieQuestions: new Set(), secrets: new Set(),
    targets: new Map(), made: 0, closes: 0, selected: null, paneTop: 0, pointer: { x: 0, y: 0 },
    cardFound: true, announces: true, discovering: false, keepsCookie: false, removals: [], offsite: false,
    navBeforeForm: false,
    // A site that shows its sign-in page to a browser without a session cookie.
    needsCookie: false, ...site,
    /** What the reader asked for since `from`, by kind. */
    since(from = 0) {
      const asked = this.requests.slice(from);
      return { input: asked.filter(item => item.method === 'Input.dispatchMouseEvent').length,
        wheel: asked.filter(item => item.type === 'mouseWheel').length,
        pages: asked.filter(item => item.method === 'Page.navigate').length, total: asked.length,
        // Anything but a look at the page or at the cookie, neither of which touches the page.
        beyondLooks: asked.filter(item => !['Runtime.evaluate', 'Network.getCookies'].includes(item.method)).length };
    },
    /** The browser's own notice about one of its tabs, when it gives such notices. */
    tabNotice(method, params) {
      if (this.announces && this.discovering) this.socket.send(JSON.stringify({ method, params }));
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
  // What the open page shows of the session. LinkedIn's older layout (not
  // `modern`) and a 'named' page show the account name themselves; the current
  // layout shows it only while the account menu is open.
  const navigationShown = () => browser.shown !== 'check' && browser.shown !== 'sign-in' &&
    browser.shown !== 'translated' && !(browser.shown === 'late' && browser.looks < 2) &&
    !(browser.shown === 'slow' && browser.glances < 6);
  const accountButtonShown = () => browser.modern && browser.shown !== 'named' && navigationShown();
  const seen = () => {
    // A check, or LinkedIn's own sign-in page: nobody is signed in on either.
    const check = browser.shown === 'check', signIn = browser.shown === 'sign-in';
    const shell = navigationShown();
    const named = shell && (!browser.modern || browser.shown === 'named' || browser.menu);
    return { signInCheck: check || signIn, pathname: check ? '/checkpoint/challenge/' : signIn ? '/login' : '/jobs/search/',
      shell, names: named ? [browser.account] : [], linkedin: !browser.offsite };
  };
  // The sign-in page that still shows a signed-in account's navigation, before its form.
  const navFirst = () => browser.shown === 'sign-in' && browser.navBeforeForm && browser.looks < 1;
  // What a page showed that a sign-in which has to be seen could not accept
  // as LinkedIn's sign-in page: facts only.
  const pageFacts = () => {
    const form = browser.shown === 'sign-in' && !navFirst(), check = browser.shown === 'check';
    return { kind: check ? 'checkpoint' : browser.shown === 'sign-in' ? 'login' : 'jobs', forms: form ? 1 : 0,
      usernameField: form, emailField: false, passwordField: form, submitButton: form, markedButton: false,
      navigation: navigationShown() || navFirst(), dialog: false, frame: false };
  };
  const inside = (box, point) => point.x >= box.x && point.x <= box.x + box.width &&
    point.y >= box.y && point.y <= box.y + box.height;
  const paneLink = () => `https://www.linkedin.com/jobs/view/${browser.selected}/`;
  const look = expression => {
    // The full look at a page: whose account it shows.
    if (expression.includes('needsAccountMenu')) {
      // A look for a sign-in that has to be seen also says what the page showed, in the same moment.
      const withPage = expression.includes('usernameField: inForm(');
      const facts = withPage ? pageFacts() : null, early = navFirst();
      browser.looks += 1;
      browser.glances = (browser.glances ?? 0) + 1;
      const page = seen();
      return { authenticated: page.shell && page.names.length === 1, challenge: page.signInCheck, identities: page.names,
        pathname: page.pathname, title: 'Jobs', linkedin: page.linkedin,
        ...(browser.shown === 'sign-in' && !early ? { signInForm: true } : {}), needsAccountMenu: accountButtonShown() && !browser.menu,
        signInCheck: page.signInCheck, shell: page.shell, names: page.names, page: browser.loads,
        ...(withPage ? { accountNavigation: navigationShown() || early, signInPage: facts } : {}) };
    }
    // The same facts asked for on their own: what the page shows now.
    if (expression.includes('usernameField: inForm(')) return pageFacts();
    if (expression.includes('menuOpen: seen.accountMenus.length === 1')) {
      if (!accountButtonShown()) return { look: seen(), button: null };
      const aim = JSON.parse(/const aim = (\{[^}]*\}|null);/.exec(expression)?.[1] ?? 'null');
      return { look: seen(), button: { ...ME_BUTTON, menuOpen: browser.menu, hit: Boolean(aim) && onAccountButton(aim) } };
    }
    // The reader's look before each pointer or wheel event and each page it opens.
    if (expression.includes('signInCheck')) {
      browser.checkLooks = (browser.checkLooks ?? 0) + 1;
      browser.glances = (browser.glances ?? 0) + 1;
      return seen();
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
      if (!browser.cardFound) return { found: false };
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
      const expression = message.method === 'Runtime.evaluate' ? message.params.expression : '';
      // Which look at the page a question is: the full look ('auth'), where
      // the account button is ('button'), or the look before an event ('look').
      const asks = !expression ? null : expression.includes('needsAccountMenu') ? 'auth'
        : expression.includes('menuOpen: seen.accountMenus.length === 1') ? 'button'
        : expression.includes('signInCheck') ? 'look' : 'other';
      browser.requests.push({ method: message.method, type: message.params?.type ?? null, asks, check: asks === 'look' });
      let result = {}, answerLost = false;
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
        // The browser answers this and does nothing of what was asked.
        if (scripted?.result) {
          socket.send(JSON.stringify({ id: message.id, result: scripted.result }));
          return;
        }
        // 'lost': the browser does what was asked, and its answer never arrives.
        answerLost = scripted === 'lost';
        if (message.method === 'Target.setDiscoverTargets') browser.discovering = message.params.discover === true;
        else if (message.method === 'Target.createTarget') {
          // A tab opens at the address it was asked for, as in a real browser.
          const targetId = browser.made === 0 ? 'fixture-target' : `fixture-target-${browser.made + 1}`;
          browser.made += 1;
          browser.targets.set(targetId, message.params.url ?? 'about:blank');
          browser.tabNotice('Target.targetCreated', { targetInfo: { targetId, type: 'page', url: browser.targets.get(targetId) } });
          result = { targetId };
        } else if (message.method === 'Target.closeTarget') {
          browser.closes += 1;
          const gone = browser.targets.delete(message.params.targetId);
          if (gone) browser.tabNotice('Target.targetDestroyed', { targetId: message.params.targetId });
          result = { success: gone };
        } else if (message.method === 'Target.getTargets') {
          result = { targetInfos: [...browser.targets].map(([targetId, url]) => ({ targetId, type: 'page', url })) };
        } else if (message.method === 'Target.attachToTarget') result = { sessionId: SESSION };
        else if (message.method === 'Page.navigate') {
          // Another page: the account menu is closed on it, and no job is open.
          browser.loads += 1;
          browser.top = 0;
          browser.menu = false;
          browser.looks = 0;
          browser.glances = 0;
          browser.selected = null;
          browser.paneTop = 0;
          browser.shown = browser.needsCookie && browser.cookie === null ? 'sign-in' : browser.kind;
          browser.cardFound = true;
          if (browser.targets.has('fixture-target')) browser.targets.set('fixture-target', message.params.url);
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
        } else if (message.method === 'Network.deleteCookies') {
          // The one cookie the reader may remove is LinkedIn's session cookie,
          // named in full: never a pattern, another name or another site's.
          const { name, domain, url, path, ...more } = message.params;
          if (name !== 'li_at' || Object.keys(more).length !== 0 || (path !== undefined && path !== '/') ||
              (domain === undefined ? url !== 'https://www.linkedin.com/' : domain !== '.www.linkedin.com')) {
            fail('another_cookie_removed', message.params);
          }
          browser.removals.push(message.params);
          if (!browser.keepsCookie) browser.cookie = null;
        } else if (message.method === 'Runtime.evaluate') {
          result = { result: { value: look(message.params.expression) } };
        }
      } catch (error) {
        browser.failure ??= error;
        return;
      }
      if (answerLost) return;
      socket.send(JSON.stringify({ id: message.id, result }));
    });
  });
  return { server, browser };
}

/** Starts the reader against a scripted browser, runs `run` with it, and ends both. */
async function readWith({ server, browser, env, expected = ACCOUNT, connect = true }, run) {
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
    // What the worker sends first: where the browser is, and whose account it expects.
    const first = { op: 'connect', endpoint: `ws://127.0.0.1:${address.port}`,
      ...(expected === null ? {} : { expectedAccount: expected }) };
    if (connect) await command(first);
    // `signal` sends the reader's process a signal, as the worker or the
    // system does; `exited` resolves with its exit code once it has ended.
    outcome = await run({ browser, command, attempt, signal: name => transport.kill(name), exited, first });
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
const stoppedUntouched = (result, asked, code, looks = 0) => {
  stoppedThere(result, asked, code);
  if (asked.total !== looks || result._pace.clicks !== 0 || result._pace.pointerMoves !== 0 || result._pace.wheelNotches !== 0 ||
      result._pace.wheelBackNotches !== 0) fail(code, { asked, pace: result._pace });
};
/**
 * The reading ended because the reader could not establish what the page
 * shows or what the session cookie is: the answer says that, hands over
 * nothing that was read, and from that moment on (`asked`) the reader sent no
 * pointer or wheel event and asked for no page.
 */
const unknownThere = (result, asked, code) => {
  if (result.stateUnknown !== true || result.stopReason !== 'page_state_unknown' || result.signInStop !== undefined ||
      result.refused !== undefined || result.auth?.authenticated !== false || result.items?.length !== 0 ||
      result.fullyLoaded !== false || 'description' in result || 'title' in result || asked.input !== 0 || asked.pages !== 0) {
    fail(code, { result, asked });
  }
};
/** Every later command of the session answers the same trouble and touches nothing. */
const LATER = [{ op: 'details', jobId: JOB_ID }, { op: 'details', jobId: JOB_ID, byAddress: true },
  { op: 'open_job', jobId: JOB_ID }, { op: 'search', url: SEARCH }, { op: 'acknowledge' }];
const nothingLater = async (browser, command, code, verify = stoppedUntouched) => {
  for (const next of LATER) {
    const from = browser.requests.length;
    const result = await command(next);
    const asked = browser.since(from);
    // After a plain sign-out, the closing look still checks for a worse stop.
    const lastLook = next.op === 'acknowledge' && result.kind === 'signed_out' && asked.total;
    if (lastLook && (asked.total !== 2 || asked.beyondLooks)) fail('more_than_one_look_after_sign_out', asked);
    verify(result, asked, `${code}:${next.op}${next.byAddress ? ':by_address' : ''}`, lastLook ? 2 : 0);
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

// At Page.navigate, report the refusal of the document about to load.
const refusePage = (browser, status) => browser.answerSeen({
  url: SEARCH, status, type: 'Document', loaderId: `loader-${browser.loads + 1}`,
});

// ---- Playing the browser for a reader someone else starts. -------------------

/**
 * Prints `{"endpoint": "ws://..."}`, then answers one instruction a line:
 *   {"do":"set","values":{...}}       change the browser's state (see `site` above)
 *   {"do":"refuse","url":U,"status":N} the browser reports that answer to a request of the page
 *   {"do":"refusePage","status":N}    the search page itself is refused at Page.navigate
 *   {"do":"address","url":U}          the browser reports that the page went to U
 *   {"do":"hold","methods":[...]}     requests the browser leaves unanswered from now on
 *   {"do":"blind"}                    the page no longer answers a look at it (whose page it is,
 *                                     whether it shows a check); everything else is answered.
 *                                     With "off": true it answers looks again
 *   {"do":"when","method":M,"nth":N,"then":[...]}
 *                                     carries out the instructions in `then` at the moment the
 *                                     reader's Nth request of that kind arrives (the first when
 *                                     no N is given), before the browser acts on it
 *   {"do":"state"}                    what the reader has asked for so far
 * Each is answered with one line, after it has taken effect. The end of the
 * input ends the browser.
 */
async function serve() {
  const held = new Set();
  const waiting = [];
  let blind = false;
  const perform = (browser, asked) => {
    if (asked.do === 'set') Object.assign(browser, asked.values);
    else if (asked.do === 'blind') blind = asked.off !== true;
    else if (asked.do === 'refuse') browser.answerSeen({ url: asked.url, status: asked.status });
    else if (asked.do === 'refusePage') refusePage(browser, asked.status);
    else if (asked.do === 'address') browser.addressChanged(asked.url);
    else if (asked.do === 'hold') for (const method of asked.methods) held.add(method);
    else if (asked.do === 'when') waiting.push({ method: asked.method, left: asked.nth ?? 1, then: asked.then ?? [] });
    else return false;
    return true;
  };
  const { server, browser } = await startBrowser({ before: (message, browser) => {
    for (const item of waiting) {
      if (item.method !== message.method || item.left <= 0) continue;
      item.left -= 1;
      if (item.left === 0) for (const asked of item.then) perform(browser, asked);
    }
    if (blind && message.method === 'Runtime.evaluate' && message.params.expression.includes('signInCheck')) return 'silent';
    return held.has(message.method) ? 'silent' : undefined;
  } });
  const say = value => process.stdout.write(JSON.stringify(value) + '\n');
  say({ endpoint: `ws://127.0.0.1:${server.address().port}` });
  for await (const line of createInterface({ input: process.stdin })) {
    let answer = { done: true };
    try {
      const asked = JSON.parse(line);
      if (asked.do === 'state') {
        answer = { state: { ...browser.since(0), targets: browser.targets.size, closes: browser.closes,
          loads: browser.loads, menuOpens: browser.menuOpens, connected: Boolean(browser.socket),
          // Whether the browser holds a session cookie, and how often one was removed. Never the cookie.
          signedIn: browser.cookie !== null, removals: browser.removals.length,
          methods: [...new Set(browser.requests.map(item => item.method))].sort() } };
      } else if (!perform(browser, asked)) answer = { error: 'unknown_instruction' };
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
  // menu. The reader opens that menu with a real click, once in a reading, and
  // goes on only while the browser's session cookie is the one it was when the
  // name was read: another cookie, or none, ends the reading.
  const MODERN = { modern: true, emptyResults: true, cookie: COOKIE_A };
  const LISTED = { ...MODERN, emptyResults: false };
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
  const menuOpened = (browser, times, code, leftOpen = false) => {
    if (browser.menuOpens !== times || browser.menu !== leftOpen) {
      fail(code, { opened: browser.menuOpens, expected: times, open: browser.menu });
    }
  };
  /**
   * The reading ended because the browser is no longer in the session the
   * name was read in ('signed_out'), or shows another account
   * ('different_account', with that account's name): the answer says which,
   * hands over nothing that was read, and from that moment on (`asked`) the
   * reader sent no pointer or wheel event and asked for no page.
   */
  const sessionEnded = (result, asked, kind, code, names = []) => {
    if (result.signInStop !== true || result.kind !== kind || result.stopReason !== 'authentication_required' ||
        result.auth?.challenge !== false || result.auth.authenticated !== (kind === 'different_account') ||
        JSON.stringify(result.auth.identities) !== JSON.stringify(names) ||
        result.items?.length !== 0 || result.fullyLoaded !== false || 'description' in result || 'title' in result ||
        'sourceUrl' in result || 'fromList' in result || asked.input !== 0 || asked.pages !== 0) {
      fail(code, { stopped: result.signInStop, kind: result.kind, stop: result.stopReason, auth: result.auth,
        items: result.items?.length, keys: Object.keys(result), asked });
    }
  };
  /** The same for a command that began after the reading ended: it asked the browser nothing at all. */
  const endedUntouched = (kind, names = []) => (result, asked, code, looks = 0) => {
    sessionEnded(result, asked, kind, code, names);
    if (asked.total !== looks || result._pace.clicks !== 0 || result._pace.pointerMoves !== 0 || result._pace.wheelNotches !== 0) {
      fail(code, { asked, pace: result._pace });
    }
  };
  /** Calls `act` once, just before the browser answers the reader's `nth` wheel event. */
  const atWheel = (nth, act) => {
    let seen = 0;
    return (message, browser) => {
      if (message.method === 'Input.dispatchMouseEvent' && message.params.type === 'mouseWheel' && ++seen === nth) act(browser);
    };
  };

  // One conclusive half must survive a failed peer. The page and cookie
  // look normal again on every subsequent question.
  for (const kind of ['challenge', 'different_account', 'signed_out']) {
    for (const interrupted of [false, true]) {
      let paired = false, injected = false;
      const failed = { error: { code: -32000, message: 'Unanswered' } };
      await withReader({ env: VIRTUAL, before: (message, browser) => {
        if (injected) return;
        if (browser.requests.at(-1).asks === 'auth') {
          paired = true;
          if (kind === 'signed_out') return interrupted ? 'silent' : failed;
          browser.shown = kind === 'challenge' ? 'check' : 'named';
          browser.account = OTHER_ACCOUNT;
        } else if (paired && message.method === 'Network.getCookies') {
          injected = true;
          browser.shown = 'signed-in';
          browser.account = ACCOUNT;
          if (interrupted) setImmediate(() => browser.answerSeen(OWN_HOSTS[0]));
          if (kind === 'signed_out') return { result: { cookies: [] } };
          return interrupted ? 'silent' : failed;
        }
      } }, async ({ browser, command }) => {
        const first = await command({ op: 'search', url: SEARCH });
        if (!injected || first.kind !== kind || !first.signInStop || first.items.length ||
            browser.since().input || browser.loads !== 1 || (interrupted && !first.refused)) {
          fail('lost_half_of_look', { kind, interrupted, found: first.kind, asked: browser.since() });
        }
        const last = await command({ op: 'acknowledge' });
        if (last.kind !== kind || last.clear) fail('forgot_half_of_look', { kind, last });
      });
    }
  }

  // (a) The same session cookie on every page of a reading: the menu is opened
  // once, on the first page, and every page still reports the one account.
  await withReader({ env: VIRTUAL, site: MODERN }, async ({ browser, command }) => {
    const first = await resultPage(command, ACCOUNT, 'first_page_not_named');
    // One click opens the menu and one closes it; the cookie is looked at
    // before the menu is opened, before each event and when the name is read.
    if (first._pace.clicks !== 2 || first._pace.accountMenus !== 1 || browser.cookieReads < 2) {
      fail('first_page_menu_wrong', { pace: first._pace, reads: browser.cookieReads });
    }
    for (let page = 2; page <= 6; page++) {
      const reads = browser.cookieReads;
      const later = await resultPage(command, ACCOUNT, `later_page_not_named:${page}`);
      // No click and no pointer move for the name, and the cookie was looked at.
      if (later._pace.clicks !== 0 || later._pace.pointerMoves !== 0 || later._pace.accountMenus !== 0 ||
          browser.cookieReads <= reads) {
        fail('later_page_touched_for_the_name', { page, pace: later._pace, reads: browser.cookieReads - reads });
      }
    }
    menuOpened(browser, 1, 'menu_opened_again_with_the_same_cookie');
    if (browser.loads !== 6) fail('pages_not_separate_documents', browser.loads);
  });

  // The same with a whole result list read on each page.
  await withReader({ env: VIRTUAL, site: LISTED }, async ({ browser, command }) => {
    for (let page = 1; page <= 2; page++) {
      const found = await command({ op: 'search', url: SEARCH });
      wholeList(found, `list_not_read_on_the_current_layout:${page}`);
      if (JSON.stringify(found.auth.identities) !== JSON.stringify([ACCOUNT])) fail('list_page_not_named', found.auth);
    }
    menuOpened(browser, 1, 'menu_opened_again_while_reading_lists');
  });

  // (b) The cookie is another one, or gone, between two pages. The reading
  // ends there: the page that is open is not left, nothing is pressed to ask
  // who this is, and nothing later is opened either, whatever the cookie is by
  // then. Where the page itself names another account, that is what is said.
  const CHANGES = {
    another_cookie: { change: browser => { browser.cookie = COOKIE_B; }, kind: 'signed_out' },
    renewed_cookie_same_account: { change: browser => { browser.cookie = COOKIE_C; }, kind: 'signed_out', named: true },
    no_cookie: { change: browser => { browser.cookie = null; }, kind: 'signed_out' },
    empty_cookie: { change: browser => { browser.cookie = ''; }, kind: 'signed_out', named: true },
    // The current layout shows no name with its menu shut: all that is known is that the session is another one.
    another_account_behind_the_menu: { change: browser => { browser.cookie = COOKIE_B; browser.account = OTHER_ACCOUNT; },
      kind: 'signed_out' },
    another_account_named: { change: browser => { browser.cookie = COOKIE_B; browser.account = OTHER_ACCOUNT; },
      kind: 'different_account', named: true, names: [OTHER_ACCOUNT] },
    // The same cookie and another name on the page: still another account.
    another_name_same_cookie: { change: browser => { browser.account = OTHER_ACCOUNT; },
      kind: 'different_account', named: true, names: [OTHER_ACCOUNT] },
  };
  for (const [name, { change, kind, named = false, names = [] }] of Object.entries(CHANGES)) {
    await withReader({ env: VIRTUAL, site: { ...MODERN, modern: !named } }, async ({ browser, command }) => {
      await resultPage(command, ACCOUNT, `page_before_the_change_not_named:${name}`);
      await resultPage(command, ACCOUNT, `second_page_before_the_change_not_named:${name}`);
      const opened = browser.menuOpens;
      if (opened !== (named ? 0 : 1)) fail('menu_count_before_the_change_wrong', { name, opened });
      change(browser);
      const from = browser.requests.length, loads = browser.loads;
      const ended = await command({ op: 'search', url: SEARCH });
      sessionEnded(ended, browser.since(from), kind, `went_on_in_another_session:${name}`, names);
      if (browser.loads !== loads || ended._pace.clicks !== 0 || ended._pace.pointerMoves !== 0 ||
          browser.since(from).beyondLooks !== 0) {
        fail(`page_touched_in_another_session:${name}`, { loads: browser.loads - loads, pace: ended._pace, asked: browser.requests.slice(from) });
      }
      menuOpened(browser, opened, `menu_opened_in_another_session:${name}`);
      // Back in the first session: the reading stays ended.
      browser.cookie = COOKIE_A;
      browser.account = ACCOUNT;
      await nothingLater(browser, command, `acted_after_the_session_changed:${name}`, endedUntouched(kind, names));
      if (browser.loads !== loads) fail(`page_opened_after_the_session_changed:${name}`, browser.loads - loads);
      menuOpened(browser, opened, `menu_opened_after_the_session_changed:${name}`);
    });
  }

  // The cookie changes while the name is being read, with the menu open:
  // nobody can say which session that name belongs to. Nothing more is sent,
  // not even the click that would shut the menu, and the page names nobody.
  {
    let changedAt = null;
    await withReader({ env: VIRTUAL, site: MODERN, before: (message, browser) => {
      if (changedAt === null && browser.menu && message.method === 'Runtime.evaluate' &&
          message.params.expression.includes('needsAccountMenu')) {
        browser.cookie = COOKIE_B;
        changedAt = browser.requests.length;
      }
    } }, async ({ browser, command }) => {
      const moving = await command({ op: 'search', url: SEARCH });
      if (changedAt === null) fail('cookie_never_changed_under_the_menu');
      sessionEnded(moving, browser.since(changedAt), 'signed_out', 'name_accepted_across_a_cookie_that_moved');
      if (moving._pace.accountMenus !== 1 || moving._pace.clicks !== 1) fail('moving_cookie_menu_wrong', moving._pace);
      menuOpened(browser, 1, 'menu_touched_after_the_cookie_moved', true);
      if (browser.loads !== 1) fail('page_asked_again_after_the_cookie_moved', browser.loads);
      await nothingLater(browser, command, 'acted_after_an_unaccepted_name', endedUntouched('signed_out'));
      menuOpened(browser, 1, 'menu_touched_after_the_reading_ended', true);
    });
  }
  // The cookie is another one for that one look only and then the first again:
  // the name is not accepted and the menu is not touched again.
  {
    let flipped = false, from;
    await withReader({ env: VIRTUAL, site: MODERN, before: (message, browser) => {
      if (!flipped && browser.menu && message.method === 'Runtime.evaluate' && message.params.expression.includes('needsAccountMenu')) {
        flipped = true;
        from = browser.requests.length;
        browser.cookie = COOKIE_B;
      } else if (flipped && message.method === 'Network.getCookies' && browser.cookie === COOKIE_B) {
        // Answered with the other cookie this once; the first one is back for the next question.
        setImmediate(() => { browser.cookie = COOKIE_A; });
      }
    } }, async ({ browser, command }) => {
      const moving = await command({ op: 'search', url: SEARCH });
      sessionEnded(moving, browser.since(from), 'signed_out', 'name_accepted_across_a_cookie_that_flipped');
      if (!flipped) fail('cookie_never_flipped_under_the_menu');
      if (moving._pace.accountMenus !== 1 || moving._pace.clicks !== 1) fail('flipped_cookie_menu_wrong', moving._pace);
      menuOpened(browser, 1, 'menu_tried_again_after_the_cookie_flipped', true);
      if (browser.loads !== 1) fail('page_asked_again_after_the_cookie_flipped', browser.loads);
      await nothingLater(browser, command, 'acted_after_a_flipped_cookie');
      menuOpened(browser, 1, 'menu_opened_after_a_flipped_cookie', true);
    });
  }

  // The same page, no new one loaded: a result list and the jobs opened beside
  // it are one page. The cookie is looked at before the name is used for the
  // job, and while it is unchanged the menu stays shut.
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
    if (browser.cookieReads <= reads || job._pace.accountMenus !== 0) {
      fail('name_used_on_the_same_page_without_the_cookie', { reads: browser.cookieReads - reads, pace: job._pace });
    }
    menuOpened(browser, 1, 'menu_opened_again_on_the_same_page');
    if (browser.loads !== 1) fail('job_from_the_list_loaded_a_page', browser.loads);
  });
  // The title moves away while the reader takes its look before the press: the
  // control is judged again after that look, and no press is sent. The job is
  // then opened by its address instead, as for any title that cannot be pressed.
  {
    // The first judgement finds the title under the pointer. The look that
    // follows it is where the page moves: from then on the title is elsewhere.
    let titleChecks = 0, judged = false, moved = false;
    await withReader({ env: VIRTUAL, site: LISTED, before: message => {
      const expression = message.method === 'Runtime.evaluate' ? message.params.expression : '';
      if (judged && expression.includes('signInCheck') && !expression.includes('needsAccountMenu')) moved = true;
      if (!expression.includes("top.closest('a') === link")) return undefined;
      titleChecks += 1;
      judged = true;
      return moved ? { result: { result: { value: false } } } : undefined;
    } }, async ({ browser, command }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_a_moving_title_not_read');
      const from = browser.requests.length;
      const job = await command({ op: 'details', jobId: JOB_ID });
      const presses = browser.requests.slice(from).filter(item => item.type === 'mousePressed').length;
      if (!moved) fail('title_never_moved', { titleChecks });
      if (presses !== 0) fail('pressed_after_the_title_moved', { presses, titleChecks });
      if (titleChecks < 2) fail('title_not_judged_again_after_the_look', { titleChecks });
      if (job.fromList !== 'none' || job.via !== 'page' || job.auth?.authenticated !== true) {
        fail('moved_title_job_not_read_by_address', { from: job.fromList, via: job.via, auth: job.auth });
      }
      if (browser.loads !== 2) fail('moved_title_pages_wrong', browser.loads);
    });
  }

  // The cookie and the account change under that one page: no job is opened
  // from it, and nothing is read as the earlier account or as the new one.
  await withReader({ env: VIRTUAL, site: LISTED }, async ({ browser, command }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_the_session_changed_not_read');
    browser.cookie = COOKIE_B;
    browser.account = OTHER_ACCOUNT;
    const from = browser.requests.length;
    const job = await command({ op: 'details', jobId: JOB_ID });
    sessionEnded(job, browser.since(from), 'signed_out', 'job_read_in_another_session_on_the_same_page');
    if (browser.since(from).beyondLooks !== 0 || browser.selected !== null) fail('job_opened_in_another_session', browser.requests.slice(from));
    menuOpened(browser, 1, 'menu_opened_after_the_session_changed_on_the_same_page');
    if (browser.loads !== 1) fail('session_change_loaded_a_page', browser.loads);
  });

  // (c) A browser with no session cookie is signed in to nothing, whatever a
  // page shows: no page may be opened at all.
  for (const cookie of [null, '']) {
    for (const site of [MODERN, LISTED, { cookie: COOKIE_A }]) {
      await withReader({ env: VIRTUAL, site: { ...site, cookie } }, async ({ browser, command }) => {
        const found = await command({ op: 'search', url: SEARCH });
        const asked = browser.since(0);
        sessionEnded(found, asked, 'signed_out', 'read_with_no_session_cookie');
        if (asked.pages !== 0 || browser.menuOpens !== 0 || found._pace.clicks !== 0) {
          fail('page_touched_with_no_session_cookie', { asked, opened: browser.menuOpens, pace: found._pace });
        }
        // A cookie that appears afterwards changes nothing: the reading ended.
        browser.cookie = COOKIE_A;
        await nothingLater(browser, command, 'acted_after_no_session_cookie', endedUntouched('signed_out'));
      });
    }
  }
  // The browser refuses to say what the cookie is: that is not "no cookie" and
  // not "the same cookie". Nothing is pressed or scrolled; the reader asks
  // again a few times and then ends the reading as a page it cannot make out.
  for (const site of [MODERN, LISTED, { cookie: COOKIE_A }]) {
    await withReader({ env: VIRTUAL, site,
      before: message => (message.method === 'Network.getCookies' ? { error: { code: -32000, message: 'Not allowed' } } : undefined),
    }, async ({ browser, command }) => {
      const found = await command({ op: 'search', url: SEARCH });
      const asked = browser.since(0);
      unknownThere(found, asked, 'read_with_an_unreadable_cookie');
      const questions = browser.requests.filter(item => item.method === 'Network.getCookies').length;
      if (asked.pages !== 0 || browser.menuOpens !== 0 || questions < 2 || questions > 6) {
        fail('unreadable_cookie_not_asked_again_within_bounds', { asked, opened: browser.menuOpens, questions });
      }
      for (const next of LATER.filter(next => next.op !== 'acknowledge')) {
        const from = browser.requests.length;
        unknownThere(await command(next), browser.since(from), `acted_after_an_unreadable_cookie:${next.op}`);
        if (browser.since(from).total !== 0) fail('browser_asked_after_an_unreadable_cookie', browser.requests.slice(from));
      }
    });
  }
  // It refuses twice and then answers: the reading goes on, and nothing was
  // pressed or scrolled before the cookie was known.
  {
    let refusals = 2, early = 0;
    await withReader({ env: VIRTUAL, site: LISTED, before: message => {
      if (message.method === 'Input.dispatchMouseEvent' && refusals > 0) early += 1;
      return message.method === 'Network.getCookies' && refusals-- > 0 ? { error: { code: -32000, message: 'Not allowed' } } : undefined;
    } }, async ({ browser, command }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), 'list_not_read_once_the_cookie_was_readable');
      if (early !== 0) fail('acted_before_the_cookie_was_readable', early);
      menuOpened(browser, 1, 'menu_count_once_the_cookie_is_readable_wrong');
    });
  }
  // The cookie stops being readable in the middle of a reading: from one of
  // the reader's own events on, the browser refuses to say what it is, or
  // answers with something that is no list of cookies. That event was on its
  // way; not one more follows it, no page is asked for, what was read so far
  // is not handed over, and the reading ends as a page the reader cannot make
  // out. It asks again a few times first, which touches nothing.
  for (const [how, answer] of Object.entries({
    refused: () => ({ error: { code: -32000, message: 'Not allowed' } }),
    no_list: () => ({ result: { cookies: 'none' } }),
  })) {
    // During the two clicks on the account button, and further and further down the list.
    for (const nth of [1, 5, 14, 40]) {
      let seen = 0, from = null;
      await withReader({ env: VIRTUAL, site: LISTED, before: (message, browser) => {
        if (message.method === 'Input.dispatchMouseEvent' && ++seen === nth) from = browser.requests.length;
        return from !== null && message.method === 'Network.getCookies' ? answer() : undefined;
      } }, async ({ browser, command }) => {
        const found = await command({ op: 'search', url: SEARCH });
        if (from === null) fail('reading_too_short_for_the_case', { how, nth, seen });
        const asked = browser.since(from);
        unknownThere(found, asked, `acted_with_a_cookie_that_became_unreadable:${how}:${nth}`);
        const questions = browser.requests.slice(from).filter(item => item.method === 'Network.getCookies').length;
        if (seen !== nth || asked.beyondLooks !== 0 || questions < 2 || questions > 7) {
          fail(`cookie_that_became_unreadable_wrong:${how}:${nth}`, { seen, asked, questions });
        }
        for (const next of LATER.filter(next => next.op !== 'acknowledge')) {
          const later = browser.requests.length;
          unknownThere(await command(next), browser.since(later), `acted_later_with_an_unreadable_cookie:${how}:${nth}:${next.op}`);
          if (browser.since(later).total !== 0) fail('browser_asked_later_with_an_unreadable_cookie', browser.requests.slice(later));
        }
      });
    }
  }
  // The browser does not answer the question in the time the reader waits for
  // an answer (shortened here, on the real clock): the same, and within the
  // time the reader has for looking again.
  await withReader({ env: { COMPASS_TEST_CDP_TIMEOUT_MS: '40' }, site: MODERN,
    before: message => (message.method === 'Network.getCookies' ? 'silent' : undefined),
  }, async ({ browser, command }) => {
    const found = await command({ op: 'search', url: SEARCH });
    unknownThere(found, browser.since(0), 'read_with_an_unanswered_cookie');
    if (browser.menuOpens !== 0 || found.ms > 2_000) fail('unanswered_cookie_wrong', { opened: browser.menuOpens, ms: found.ms });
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
  // After a sign-in on a phone, LinkedIn's Jobs page draws its navigation well
  // after it loaded: the desktop check waits for it, only looking, and then
  // reads the name (29 December 2026: a real sign-in was never confirmed).
  await withReader({ env: VIRTUAL, site: { ...MODERN, kind: 'slow' } }, async ({ browser, command }) => {
    const seen = await command({ op: 'desktop' });
    if (seen.authenticated !== true || JSON.stringify(seen.identities) !== JSON.stringify([ACCOUNT])) fail('slow_sign_in_page_not_named', seen);
    if (seen._pace.clicks !== 2) fail('slow_sign_in_page_did_not_use_the_menu', seen._pace);
    menuOpened(browser, 1, 'slow_sign_in_page_menu_count_wrong');
  });
  // The owner closes LinkedIn's tab in the live view during a sign-in (29
  // December 2026): the browser is still there, so the reader opens the
  // sign-in page again in a new tab of its own, and only then.
  await withReader({ env: VIRTUAL, site: MODERN }, async ({ browser, command }) => {
    await command({ op: 'login' });
    const kept = await command({ op: 'reopen' });
    if (kept.reopened !== false || browser.made !== 1) fail('sign_in_tab_reopened_while_it_was_there', { kept, made: browser.made });
    browser.targets.delete('fixture-target');
    browser.tabNotice('Target.targetDestroyed', { targetId: 'fixture-target' });
    const loads = browser.loads;
    const reopened = await command({ op: 'reopen' });
    if (reopened.reopened !== true || browser.made !== 2 || !browser.targets.has('fixture-target-2') || browser.loads !== loads + 1) {
      fail('closed_sign_in_tab_not_reopened', { reopened, made: browser.made, loads: browser.loads - loads });
    }
    const seen = await command({ op: 'desktop' });
    if (seen.authenticated !== true || JSON.stringify(seen.identities) !== JSON.stringify([ACCOUNT])) fail('reopened_sign_in_tab_not_read', seen);
  });
  // The browser makes the new tab and its answer is lost (30 December 2026
  // review): the next reopen finds that tab by the address only it was opened
  // with, or by the browser's notice, and uses it; no second tab is made, and
  // closing the session leaves no tab behind. A tab that cannot be found is
  // not replaced by another.
  const QUICK = { ...VIRTUAL, COMPASS_TEST_CDP_TIMEOUT_MS: '40' };
  for (const [name, { site = {}, lose, made, closed }] of Object.entries({
    announced: { lose: 'lost', made: 2, closed: true },
    listed: { site: { announces: false }, lose: 'lost', made: 2, closed: true },
    never_made: { lose: 'silent', made: 1, closed: false },
  })) {
    let losing = false;
    await withReader({ env: QUICK, site: { ...MODERN, ...site },
      before: message => (losing && message.method === 'Target.createTarget' ? (losing = false, lose) : undefined) },
    async ({ browser, command, attempt }) => {
      await command({ op: 'login' });
      browser.targets.delete('fixture-target');
      browser.tabNotice('Target.targetDestroyed', { targetId: 'fixture-target' });
      losing = true;
      const unanswered = await attempt({ op: 'reopen' });
      if (unanswered.reply.ok !== false || browser.made !== made) fail(`lost_reopen_wrong:${name}`, { reply: unanswered.reply, made: browser.made });
      const loads = browser.loads;
      const again = await attempt({ op: 'reopen' });
      if (made === 2) {
        if (again.reply.ok !== true || again.reply.result.reopened !== true || browser.made !== 2 || browser.loads !== loads + 1) {
          fail(`pending_tab_not_used:${name}`, { reply: again.reply, made: browser.made });
        }
        const seen = await command({ op: 'desktop' });
        if (JSON.stringify(seen.identities) !== JSON.stringify([ACCOUNT])) fail(`pending_tab_not_read:${name}`, seen);
      } else if (again.reply.ok !== false || browser.made !== 1) {
        fail(`tab_made_while_one_may_exist:${name}`, { reply: again.reply, made: browser.made });
      }
      const end = await attempt({ op: 'close' });
      if (end.reply.ok !== true || end.reply.result.closed !== closed || browser.targets.size !== 0) {
        fail(`tab_left_after_a_lost_reopen:${name}`, { end: end.reply, left: [...browser.targets.keys()] });
      }
    });
  }
  // At most three new tabs in a session, however often the tab is closed.
  await withReader({ env: QUICK, site: MODERN }, async ({ browser, command, attempt }) => {
    await command({ op: 'login' });
    for (let round = 1; round <= 4; round++) {
      const current = [...browser.targets.keys()][0];
      browser.targets.delete(current);
      browser.tabNotice('Target.targetDestroyed', { targetId: current });
      const reopened = await attempt({ op: 'reopen' });
      if (reopened.reply.ok !== (round <= 3) || browser.made !== 1 + Math.min(round, 3)) {
        fail('new_tabs_not_capped', { round, reply: reopened.reply, made: browser.made });
      }
    }
  });
  // The owner signs in to another account on the page the worker is watching:
  // the next look names that account, not the one seen before.
  await withReader({ env: VIRTUAL, site: MODERN, expected: null }, async ({ browser, command }) => {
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
  // A sign-in session presses the account button only on a page that answered
  // and shows no check: on a check, or a page that does not say, it presses
  // nothing and names nobody.
  for (const [name, script] of Object.entries({
    check: { site: { ...MODERN, kind: 'check' } },
    look_refused: { before: message => (message.method === 'Runtime.evaluate' && message.params.expression.includes('signInCheck') &&
      !message.params.expression.includes('needsAccountMenu') && !message.params.expression.includes('menuOpen:')
      ? { error: { code: -32000, message: 'Cannot find context' } } : undefined) },
  })) {
    await withReader({ env: VIRTUAL, site: MODERN, expected: null, ...script }, async ({ browser, command }) => {
      const shown = await command({ op: 'desktop' });
      if (shown.authenticated !== false || shown.identities.length !== 0 || browser.since(0).input !== 0 || browser.menuOpens !== 0) {
        fail(`sign_in_page_pressed_without_a_clear_look:${name}`, { shown, asked: browser.since(0) });
      }
    });
  }

  // (e) A page that shows the name itself, and one that draws its navigation
  // late, are still signed-in pages of the same session: the menu stays shut.
  await withReader({ env: VIRTUAL, site: MODERN }, async ({ browser, command }) => {
    await resultPage(command, ACCOUNT, 'page_before_a_named_page_not_named');
    menuOpened(browser, 1, 'menu_count_before_a_named_page_wrong');
    browser.kind = 'named';
    const named = await resultPage(command, ACCOUNT, 'name_on_the_page_not_reported');
    if (named._pace.clicks !== 0) fail('menu_opened_for_a_name_on_the_page', named._pace);
    // A signed-in page that draws its navigation a moment late is still a plain
    // signed-in page once it has: the name is kept, and the menu stays shut.
    browser.kind = 'late';
    const late = await resultPage(command, ACCOUNT, 'late_navigation_page_not_named');
    if (late._pace.clicks !== 0) fail('menu_opened_for_a_late_navigation', late._pace);
    browser.kind = 'signed-in';
    await resultPage(command, ACCOUNT, 'page_after_a_late_navigation_not_named');
    menuOpened(browser, 1, 'menu_count_after_a_late_navigation_wrong');
    // A page that names another account, with the cookie unchanged: the
    // reading ends as another account, and that name is what is reported.
    browser.kind = 'named';
    browser.account = OTHER_ACCOUNT;
    const from = browser.requests.length;
    const other = await command({ op: 'search', url: SEARCH });
    sessionEnded(other, { ...browser.since(from), pages: 0 }, 'different_account', 'another_name_on_the_page_read', [OTHER_ACCOUNT]);
    if (browser.since(from).pages !== 1 || other._pace.clicks !== 0) fail('other_named_page_touched', browser.since(from));
    browser.kind = 'signed-in';
    browser.account = ACCOUNT;
    await nothingLater(browser, command, 'acted_after_another_name_on_the_page', endedUntouched('different_account', [OTHER_ACCOUNT]));
    menuOpened(browser, 1, 'menu_opened_after_another_name_on_the_page');
  });
  // The first page of a reading draws its navigation late: the name is read
  // from the menu once the navigation is there.
  await withReader({ env: VIRTUAL, site: { ...MODERN, kind: 'late' } }, async ({ browser, command }) => {
    const late = await resultPage(command, ACCOUNT, 'late_first_page_not_named');
    if (late._pace.clicks !== 2) fail('late_first_page_did_not_use_the_menu', late._pace);
    menuOpened(browser, 1, 'late_first_page_menu_count_wrong');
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

  // ---- Whose account the worker expects. -------------------------------------

  // The browser is signed in to another account than the one the worker
  // expects. The reader finds that out itself, before anything of the page is
  // read: nothing is scrolled, no job is opened, and nothing read is handed
  // over. On the current layout the click that opens the menu is the last input.
  for (const site of [{}, { emptyResults: true }, LISTED, MODERN]) {
    await withReader({ env: VIRTUAL, site: { ...site, account: OTHER_ACCOUNT } }, async ({ browser, command }) => {
      const found = await command({ op: 'search', url: SEARCH });
      const asked = browser.since(0);
      sessionEnded(found, { ...asked, input: 0, pages: 0 }, 'different_account', 'another_account_read', [OTHER_ACCOUNT]);
      const presses = browser.requests.filter(item => item.type === 'mousePressed').length;
      if (asked.wheel !== 0 || asked.pages !== 1 || presses !== (site.modern ? 1 : 0) || (!site.modern && asked.input !== 0) ||
          found._pace.wheelNotches !== 0 || browser.selected !== null) {
        fail('another_account_given_input', { asked, presses, pace: found._pace });
      }
      menuOpened(browser, site.modern ? 1 : 0, 'menu_count_for_another_account_wrong', Boolean(site.modern));
      await nothingLater(browser, command, 'acted_after_another_account', endedUntouched('different_account', [OTHER_ACCOUNT]));
    });
  }
  // Capitals and spacing do not make another account.
  for (const expected of ['avery example', '  AVERY   EXAMPLE ', 'Avery\tExample']) {
    await withReader({ env: VIRTUAL, site: LISTED, expected }, async ({ command }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), `same_account_refused:${JSON.stringify(expected)}`);
    });
  }
  // A longer or shorter name is another account.
  for (const expected of ['Avery', 'Avery Example Jr', 'Avery Exampl']) {
    await withReader({ env: VIRTUAL, site: LISTED, expected }, async ({ browser, command }) => {
      const found = await command({ op: 'search', url: SEARCH });
      sessionEnded(found, { ...browser.since(0), input: 0, pages: 0 }, 'different_account', `near_name_read:${expected}`, [ACCOUNT]);
      if (browser.since(0).wheel !== 0) fail('near_name_scrolled', browser.since(0));
    });
  }
  // The worker named no account: nothing is read, and the browser is asked nothing.
  for (const expected of [null, '', '   ']) {
    await withReader({ env: VIRTUAL, site: LISTED, expected, connect: false }, async ({ browser, command, attempt, first }) => {
      await command(expected === null ? first : { ...first, expectedAccount: expected });
      const from = browser.requests.length;
      for (const next of LATER.filter(next => next.op !== 'acknowledge')) {
        const refused = await attempt(next);
        if (refused.reply.ok !== false || refused.reply.error !== 'expected_account_missing' || browser.since(from).total !== 0) {
          fail('read_without_an_expected_account', { op: next.op, reply: refused.reply, asked: browser.requests.slice(from) });
        }
      }
    });
  }

  // ---- The session is lost while the reader is at work on a page. -------------

  // What a look can find. `kind` is what the reading ends as; `names` whom the
  // answer names. The older layout shows the account name on the page itself.
  const LOSSES = {
    // The reviewer's case: the cookie and the English navigation go together.
    cookie_and_navigation_gone: { lose: browser => { browser.cookie = null; browser.shown = 'translated'; }, kind: 'signed_out' },
    cookie_gone: { lose: browser => { browser.cookie = null; }, kind: 'signed_out' },
    cookie_changed: { lose: browser => { browser.cookie = COOKIE_B; }, kind: 'signed_out' },
    navigation_gone: { lose: browser => { browser.shown = 'translated'; }, kind: 'signed_out' },
    another_account_named: { lose: browser => { browser.account = OTHER_ACCOUNT; }, kind: 'different_account', names: [OTHER_ACCOUNT] },
    another_account_and_cookie: { lose: browser => { browser.cookie = COOKIE_B; browser.account = OTHER_ACCOUNT; },
      kind: 'different_account', names: [OTHER_ACCOUNT] },
  };
  for (const [name, { lose, kind, names = [] }] of Object.entries(LOSSES)) {
    // While the result list is being scrolled: the event the browser was
    // answering is the last input of the session, and nothing of the list
    // read so far is handed over. At the first wheel event and at a later one.
    for (const nth of [1, 7]) {
      let lostAt = null;
      await withReader({ env: VIRTUAL, before: atWheel(nth, browser => {
        lose(browser);
        lostAt = browser.requests.length;
      }) }, async ({ browser, command }) => {
        const found = await command({ op: 'search', url: SEARCH });
        if (lostAt === null) fail('session_never_lost', name);
        sessionEnded(found, browser.since(lostAt), kind, `kept_scrolling_after:${name}:${nth}`, names);
        const loads = browser.loads;
        browser.cookie = COOKIE_A;
        browser.account = ACCOUNT;
        browser.shown = 'signed-in';
        await nothingLater(browser, command, `acted_after:${name}:${nth}`, endedUntouched(kind, names));
        if (browser.loads !== loads) fail(`page_opened_after:${name}`, browser.loads - loads);
      });
    }

    // While a job opened from the list is being read: the same, and the job's
    // text, read before, is not handed over.
    {
      let lostAt = null, seen = 0;
      await withReader({ env: VIRTUAL, before: (message, browser) => {
        if (message.method === 'Input.dispatchMouseEvent' && message.params.type === 'mouseWheel' &&
            browser.selected !== null && ++seen === 2) {
          lose(browser);
          lostAt = browser.requests.length;
        }
      } }, async ({ browser, command }) => {
        wholeList(await command({ op: 'search', url: SEARCH }), `list_before_a_job_not_read:${name}`);
        const job = await command({ op: 'details', jobId: JOB_ID });
        if (lostAt === null) fail('session_never_lost_under_a_job', name);
        sessionEnded(job, browser.since(lostAt), kind, `kept_reading_a_job_after:${name}`, names);
        if ('via' in job) fail(`job_handed_over_after:${name}`, Object.keys(job));
      });
    }

    // After the last event of a command and before it answers: what it read
    // does not leave the reader, because the evidence did not hold at its end.
    {
      let lostAt = null;
      await withReader({ env: VIRTUAL, before: (message, browser) => {
        if (lostAt === null && message.method === 'Runtime.evaluate' && message.params.expression.includes('pageNumbers: pages')) {
          lose(browser);
          lostAt = browser.requests.length;
        }
      } }, async ({ browser, command }) => {
        const found = await command({ op: 'search', url: SEARCH });
        if (lostAt === null) fail('session_never_lost_at_the_end', name);
        sessionEnded(found, browser.since(lostAt), kind, `list_handed_over_after:${name}`, names);
      });
    }
    {
      let lostAt = null;
      await withReader({ env: VIRTUAL, before: (message, browser) => {
        const expression = message.method === 'Runtime.evaluate' ? message.params.expression : '';
        // The last thing a job read asks of the page: the address its own pane links to.
        if (lostAt === null && expression.includes('return link ? link.href : null') && !expression.includes('return Boolean(main) && (')) {
          lose(browser);
          lostAt = browser.requests.length;
        }
      } }, async ({ browser, command }) => {
        wholeList(await command({ op: 'search', url: SEARCH }), `list_before_a_read_job_not_read:${name}`);
        const job = await command({ op: 'details', jobId: JOB_ID });
        if (lostAt === null) fail('session_never_lost_at_the_end_of_a_job', name);
        sessionEnded(job, browser.since(lostAt), kind, `job_handed_over_at_the_end_after:${name}`, names);
      });
    }

    // While the reader is idle between two commands: the next command looks,
    // says so, and neither opens the job from the list nor asks for its page.
    for (const next of [{ op: 'details', jobId: JOB_ID }, { op: 'details', jobId: JOB_ID, byAddress: true },
      { op: 'search', url: SEARCH }]) {
      await withReader({ env: VIRTUAL }, async ({ browser, command }) => {
        wholeList(await command({ op: 'search', url: SEARCH }), `list_before_idle_not_read:${name}`);
        lose(browser);
        const from = browser.requests.length;
        const found = await command(next);
        sessionEnded(found, browser.since(from), kind, `acted_after_idle:${name}:${next.op}`, names);
        if (browser.since(from).beyondLooks !== 0) fail(`browser_asked_more_than_looks_after_idle:${name}`, browser.requests.slice(from));
      });
    }
  }

  // The navigation is gone for a moment and comes back, with the same cookie:
  // nothing is sent while it is gone, and then the list is read to its end.
  {
    let gone = false, sentWhileGone = 0, looksWhileGone = 0;
    await withReader({ env: VIRTUAL, before: (message, browser) => {
      if (message.method === 'Input.dispatchMouseEvent') {
        if (gone) sentWhileGone += 1;
        else if (message.params.type === 'mouseWheel' && browser.shown === 'signed-in' && looksWhileGone === 0) {
          browser.shown = 'translated';
          gone = true;
        }
      } else if (gone && message.method === 'Runtime.evaluate' && message.params.expression.includes('signInCheck') &&
          ++looksWhileGone === 3) {
        browser.shown = 'signed-in';
        gone = false;
      }
    } }, async ({ command }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), 'list_not_read_after_the_navigation_came_back');
      if (looksWhileGone !== 3 || sentWhileGone !== 0) fail('acted_while_the_navigation_was_gone', { looksWhileGone, sentWhileGone });
    });
  }

  // Every pointer and wheel event of a reading comes after a look at the page
  // and a look at the cookie that were both answered, on both layouts and
  // with a job opened from the list.
  for (const site of [{}, LISTED]) {
    await withReader({ env: VIRTUAL, site }, async ({ browser, command }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), 'list_for_the_evidence_count_not_read');
      await jobFromList(command, ACCOUNT, 'job_for_the_evidence_count_not_read');
      let page = false, cookie = false, events = 0;
      for (const asked of browser.requests) {
        if (asked.method === 'Runtime.evaluate' && asked.check) page = true;
        else if (asked.method === 'Network.getCookies') cookie = true;
        else if (asked.method === 'Input.dispatchMouseEvent') {
          events += 1;
          if (!page || !cookie) fail('input_sent_without_current_evidence', { type: asked.type, page, cookie });
          page = cookie = false;
        }
      }
      if (events < 20) fail('too_few_events_to_judge', events);
    });
  }

  // While a reading waits for LinkedIn to draw a page's navigation, each look
  // is its usual paired look at the page and the session cookie. Trouble seen
  // at any of them (a check, the sign-in page, another account, the cookie
  // gone) ends the reading before anything is pressed, even when the page
  // looks fine a moment later; a page that only draws its navigation late is
  // read as before (30 December 2026 review).
  const pageLook = message => message.method === 'Runtime.evaluate' && message.params.expression.includes('signInCheck');
  const undrawn = { authenticated: false, challenge: false, identities: [], pathname: '/jobs/search/', linkedin: true,
    signInCheck: false, shell: false, names: [] };
  const troubleShown = {
    check: { challenge: true, restricted: true, signInCheck: true },
    sign_in_page: { challenge: true, signInCheck: true, pathname: '/login', signInForm: true },
    another_account: { authenticated: true, identities: [OTHER_ACCOUNT], shell: true, names: [OTHER_ACCOUNT] },
    check_on_a_later_look: { challenge: true, restricted: true, signInCheck: true },
  };
  for (const [name, kind] of Object.entries({ check: 'challenge', sign_in_page: 'signed_out',
    another_account: 'different_account', cookie_gone: 'signed_out', check_on_a_later_look: 'challenge',
    late_navigation: null })) {
    const troubleAt = name === 'check_on_a_later_look' ? 3 : 1;
    let opened = false, looks = 0, shown = false;
    await withReader({ env: VIRTUAL, before(message) {
      if (message.method === 'Page.navigate') opened = true;
      if (!opened) return undefined;
      if (name === 'cookie_gone' && message.method === 'Network.getCookies' && looks === 1 && !shown) {
        shown = true;
        return { result: { cookies: [] } };
      }
      if (!pageLook(message)) return undefined;
      looks += 1;
      if (name === 'late_navigation' ? looks < 5 : looks < troubleAt) return { result: { result: { value: undrawn } } };
      if (looks !== troubleAt || !troubleShown[name]) return undefined;
      shown = true;
      const page = { ...undrawn, ...troubleShown[name] };
      // The quick look answers only what it asks.
      if (!message.params.expression.includes('needsAccountMenu')) {
        for (const field of ['challenge', 'authenticated', 'identities', 'linkedin', 'signInForm']) delete page[field];
      }
      return { result: { result: { value: page } } };
    } }, async ({ browser, command }) => {
      const found = await command({ op: 'search', url: SEARCH });
      const end = await command({ op: 'acknowledge' });
      const close = await command({ op: 'close' });
      const asked = browser.since();
      if (kind === null) {
        if (found.items.length !== RESULT_COUNT || found.stopReason != null || end.clear !== true || asked.input === 0) {
          fail('late_navigation_not_read', { items: found.items.length, stop: found.stopReason, end, asked });
        }
        return;
      }
      if (!shown || asked.input !== 0 || found.items.length !== 0 || found.stopReason !== 'authentication_required' ||
          found.kind !== kind || end.kind !== kind || close.stopReason !== 'authentication_required') {
        fail(`trouble_while_waiting_for_the_navigation_not_kept:${name}`,
          { shown, asked, items: found.items.length, stop: found.stopReason, kind: found.kind, end: end.kind, close: close.stopReason });
      }
    });
  }

  // The wait for the navigation, and for the sign-in page's form, ends six
  // seconds after it began even when a look is never answered: each look is
  // given only the time left (real time, 30 December 2026 review).
  for (const op of ['search', 'login']) {
    let firstLook = null, waitEnded = null, looks = 0;
    await withReader({ env: { COMPASS_TEST_PACE_SCALE: '0' }, expected: op === 'login' ? null : ACCOUNT,
      site: { emptyResults: true }, before(message, browser) {
        if (!browser.loads || !pageLook(message) || waitEnded) return undefined;
        looks += 1;
        firstLook ??= Date.now();
        // Undrawn for three seconds, then a look that is never answered.
        if (Date.now() - firstLook < 3_000) {
          return { result: { result: { value: op === 'login' ? { ...undrawn, pathname: '/login', signInForm: false } : undrawn } } };
        }
        if (looks > 1 && !browser.stalled) {
          browser.stalled = Date.now();
          return 'silent';
        }
        waitEnded = Date.now();
        return undefined;
      } }, async ({ browser, attempt }) => {
      const { reply } = await attempt(op === 'login' ? { op } : { op: 'search', url: SEARCH }, 25_000);
      const waited = (waitEnded ?? Date.now()) - firstLook;
      if (!browser.stalled || reply.ok !== true || waited > 6_400 || waited < 5_500 || browser.since().input !== 0) {
        fail(`wait_not_capped:${op}`, { stalled: Boolean(browser.stalled), ok: reply.ok, error: reply.error, waited });
      }
    });
  }
  // A page that does not answer ends the reading about ten seconds after its
  // first unanswered look, however that time falls between the wait for the
  // navigation and the look after it, and an answer that comes later changes
  // nothing (real time, 30 December 2026 review: the two periods added up to
  // 18.5 seconds, and a page that answered at 17.5 seconds was read).
  for (const [name, answersAfter] of Object.entries({ silent: null, answers_after_the_limit: 12_000 })) {
    let firstLook = null;
    await withReader({ env: { COMPASS_TEST_PACE_SCALE: '0' }, before(message, browser) {
      if (!browser.loads || !pageLook(message)) return undefined;
      firstLook ??= Date.now();
      return answersAfter !== null && Date.now() - firstLook >= answersAfter ? undefined : 'silent';
    } }, async ({ browser, attempt }) => {
      const { reply } = await attempt({ op: 'search', url: SEARCH }, 30_000);
      const stoppedAfter = Date.now() - firstLook;
      const found = reply.result;
      if (reply.ok !== true || found?.stopReason !== 'page_state_unknown' || found.items?.length !== 0 ||
          browser.since().input !== 0 || stoppedAfter < 9_000 || stoppedAfter > 12_000) {
        fail(`unanswered_limit_not_kept:${name}`, { ok: reply.ok, error: reply.error, stop: found?.stopReason,
          items: found?.items?.length, input: browser.since().input, stoppedAfter });
      }
    });
  }

  // A sign-in session's page goes to another site after the account button
  // was found under the pointer and before it is pressed: nothing is pressed
  // there, at the click that opens the menu or at the one that closes it, and
  // a press already sent keeps its release (30 December 2026 review).
  const elsewhere = 'https://elsewhere.example.test/jobs/offsite/';
  for (const click of ['opening', 'closing']) {
    await withReader({ env: VIRTUAL, site: MODERN, expected: null, before(message, browser) {
      const expression = message.method === 'Runtime.evaluate' ? message.params.expression : '';
      if (!browser.offsite && expression.includes('menuOpen: seen.accountMenus.length === 1') &&
          !expression.includes('const aim = null;') && browser.menu === (click === 'closing')) {
        browser.offsite = true;
        browser.addressChanged(elsewhere);
      }
      return undefined;
    } }, async ({ browser, command }) => {
      const shown = await command({ op: 'desktop' });
      const presses = browser.requests.filter(item => item.type === 'mousePressed').length;
      const releases = browser.requests.filter(item => item.type === 'mouseReleased').length;
      const wanted = click === 'closing' ? 1 : 0;
      if (!browser.offsite || presses !== wanted || releases !== wanted || browser.menuOpens !== wanted ||
          (click === 'opening' && shown.authenticated !== false)) {
        fail(`pressed_after_the_page_left_linkedin:${click}`, { presses, releases, opens: browser.menuOpens, shown });
      }
    });
  }
  // The same for the sign-in diagnostic's own press on "Me"; a "Me" that is
  // a link (or holds or sits in one) it does not press at all, and one that
  // gains a link once the pointer is on it (on hover, say) it does not press
  // at that click, the opening or the closing one (30 December 2026 review).
  for (const click of ['opening', 'closing', 'link', 'link_on_opening', 'link_on_closing']) {
    const gainsLink = click.startsWith('link_on_');
    const atPress = click === 'closing' || click === 'link_on_closing' ? 1 : 0;
    let pressed = 0, released = 0, pressedOff = 0, aimed = false, off = false;
    await withReader({ env: VIRTUAL, expected: null, before(message, browser) {
      if (message.method === 'Input.dispatchMouseEvent') {
        if (message.params.type === 'mousePressed') {
          pressed += 1;
          if (off) pressedOff += 1;
        }
        if (message.params.type === 'mouseReleased') released += 1;
        return undefined;
      }
      if (message.method !== 'Runtime.evaluate' || !browser.loads) return undefined;
      const expression = message.params.expression;
      const structure = expression.includes('return seen.diagnose(');
      // The look just before the press, once the control was found under the pointer.
      if ((click === 'opening' || click === 'closing') && !off && aimed && !structure && pageLook(message) &&
          !expression.includes('needsAccountMenu') && pressed === atPress) {
        off = true;
        browser.addressChanged(elsewhere);
      }
      let value;
      if (structure) {
        aimed = !expression.includes('return seen.diagnose(null)');
        // With the pointer on it (a point is given), the control now holds a link outside that point.
        const linked = click === 'link' || (gainsLink && aimed && pressed === atPress);
        value = { page: { linkedin: !off, check: false, restricted: false, signInForm: false, path: 'jobs' },
          candidate: { count: 1, ...ME_BUTTON, navigable: linked, hit: true, expanded: pressed % 2 ? 'true' : 'false' },
          accountMenu: { found: pressed % 2, menus: [] } };
      } else if (expression.includes('needsAccountMenu')) {
        value = { authenticated: false, challenge: false, identities: [], pathname: '/jobs/', linkedin: !off,
          needsAccountMenu: false, signInCheck: false, shell: false, names: [], page: 1 };
      } else if (pageLook(message)) {
        value = { signInCheck: false, restricted: false, pathname: '/jobs/', shell: false, names: [], linkedin: !off };
      }
      return value === undefined ? undefined : { result: { result: { value } } };
    } }, async ({ command }) => {
      const checked = await command({ op: 'desktop' });
      const wanted = atPress;
      const menu = checked.structure?.menu;
      if (click === 'link' ? pressed !== 0 || released !== 0 || menu?.navigable !== true || menu?.tried !== false
        : gainsLink ? pressed !== wanted || released !== wanted || menu?.tried !== true ||
          (click === 'link_on_opening' ? menu?.hit !== false : menu?.closed !== false)
        : !off || pressed !== wanted || released !== wanted || pressedOff !== 0 || menu?.withheld !== true) {
        fail(`diagnostic_pressed_after_the_page_left_linkedin:${click}`, { pressed, released, pressedOff, menu: checked.structure?.menu });
      }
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
      // A look at the page and at the cookie touch nothing and send nothing to LinkedIn.
      if (asked.beyondLooks !== 0 || asked.total > 3) {
        fail(`browser_asked_more_than_a_look_after_idle:${name}`, browser.requests.slice(from));
      }
      await nothingLater(browser, command, `acted_later_after_idle:${name}`);
    });

    // The same when the next command would open a page of its own: the job by
    // its address, or another result page. The check is not left behind.
    for (const next of [{ op: 'details', jobId: JOB_ID, byAddress: true }, { op: 'search', url: SEARCH }]) {
      await withReader({ env: VIRTUAL }, async ({ browser, command }) => {
        wholeList(await command({ op: 'search', url: SEARCH }), `list_before_idle_not_read:${name}`);
        turn(browser);
        await quiet(50);
        const from = browser.requests.length;
        const found = await command(next);
        stoppedThere(found, browser.since(from), `check_left_behind_after_idle:${name}:${next.op}`);
        isCheck(found, `idle_turn_before_a_page_not_reported_as_a_check:${name}`);
        if (browser.since(from).beyondLooks !== 0 || browser.loads !== 1) fail(`page_opened_from_a_check:${name}`, browser.requests.slice(from));
      });
    }

    // The reviewer's case. The page turns while the reader is looking for the
    // job's card in the list, and the card is no longer there. The reader
    // would open the job's own address next: it looks at the page first, and
    // does not. The check is still on screen when the session ends.
    turnedAt = null;
    await withReader({ env: VIRTUAL, before: (message, browser) => {
      if (turnedAt === null && message.method === 'Runtime.evaluate' && message.params.expression.includes('inView: box.height > 8')) {
        browser.cardFound = false;
        turn(browser);
        turnedAt = browser.requests.length;
      }
    } }, async ({ browser, command }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), `list_before_a_missing_card_not_read:${name}`);
      const job = await command({ op: 'details', jobId: JOB_ID });
      if (turnedAt === null) fail('card_never_looked_for', name);
      stoppedThere(job, browser.since(turnedAt), `check_left_behind_by_the_job_address:${name}`);
      isCheck(job, `check_before_the_job_address_not_reported:${name}`);
      if ('fromList' in job || 'via' in job || browser.loads !== 1) fail(`job_address_opened_from_a_check:${name}`, { keys: Object.keys(job), loads: browser.loads });
      await nothingLater(browser, command, `acted_after_a_check_before_the_job_address:${name}`);
    });
  }

  // A card that is gone from a page that is fine: the job's own address is
  // opened, as before, and the job is read there.
  await withReader({ env: VIRTUAL, before: (message, browser) => {
    if (message.method === 'Runtime.evaluate' && message.params.expression.includes('inView: box.height > 8')) browser.cardFound = false;
  } }, async ({ browser, command }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_a_plain_missing_card_not_read');
    const job = await command({ op: 'details', jobId: JOB_ID });
    if (job.via !== 'page' || job.fromList !== 'none' || job.auth?.authenticated !== true || browser.loads !== 2) {
      fail('job_address_not_opened_for_a_missing_card', { via: job.via, from: job.fromList, auth: job.auth, loads: browser.loads });
    }
  });

  // The page turns into a check between the look a command takes when it
  // starts and the page it opens: the look just before the page is asked for
  // finds it.
  {
    let looks = 0, turnedAt = null, counting = false;
    await withReader({ env: VIRTUAL, before: (message, browser) => {
      if (counting && turnedAt === null && message.method === 'Runtime.evaluate' &&
          message.params.expression.includes('signInCheck') && ++looks === 2) {
        browser.shown = 'check';
        turnedAt = browser.requests.length;
      }
    } }, async ({ browser, command }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_a_check_between_looks_not_read');
      counting = true;
      const found = await command({ op: 'search', url: SEARCH });
      if (turnedAt === null) fail('page_never_turned_between_looks');
      stoppedThere(found, browser.since(turnedAt), 'check_left_behind_between_two_looks');
      if (browser.loads !== 1) fail('page_opened_after_a_check_between_looks', browser.loads);
    });
  }

  // ---- A look that is not answered is not a clear look. ----------------------

  // The page is a check and the reader's looks at it get no usable answer: the
  // browser refuses them, fails them, or answers something that cannot be
  // read. Nothing more is sent to the page. The reader looks again a few
  // times and then ends the reading as a page it cannot make out. When the
  // page answers again, the last question finds the check.
  const said = value => ({ result: { result: value } });
  const BLIND = {
    refused: () => ({ error: { code: -32000, message: 'Cannot find context with specified id' } }),
    failed: () => ({ result: { result: { type: 'object', subtype: 'error' }, exceptionDetails: { text: 'Uncaught' } } }),
    unreadable: () => said({ value: { signInCheck: 'no', shell: true, names: [] } }),
    nothing: () => said({}),
    not_an_answer: () => said({ value: 'ok' }),
  };
  const aLook = message => message.method === 'Runtime.evaluate' && message.params.expression.includes('signInCheck');
  for (const [name, answer] of Object.entries(BLIND)) {
    // Mid-scroll, mid-job and idle.
    for (const where of ['scrolling', 'reading_a_job', 'idle']) {
      let blind = false, turnedAt = null, wheels = 0;
      const turn = browser => {
        browser.shown = 'check';
        blind = true;
        turnedAt = browser.requests.length;
      };
      await withReader({ env: VIRTUAL, before: (message, browser) => {
        if (blind && aLook(message)) return answer();
        if (turnedAt === null && message.method === 'Input.dispatchMouseEvent' && message.params.type === 'mouseWheel' &&
            (where === 'scrolling' || (where === 'reading_a_job' && browser.selected !== null)) && ++wheels === 3) turn(browser);
        return undefined;
      } }, async ({ browser, command }) => {
        let found = await command({ op: 'search', url: SEARCH });
        if (where !== 'scrolling') {
          wholeList(found, `list_before_a_blind_check_not_read:${name}:${where}`);
          if (where === 'idle') turn(browser);
          found = await command({ op: 'details', jobId: JOB_ID });
        }
        if (turnedAt === null) fail('page_never_turned_blind', { name, where });
        unknownThere(found, browser.since(turnedAt), `acted_on_a_page_that_did_not_answer:${name}:${where}`);
        if ('fromList' in found || 'via' in found) fail(`job_handed_over_from_a_blind_page:${name}`, Object.keys(found));
        const looks = browser.requests.slice(turnedAt).filter(item => item.method === 'Runtime.evaluate').length;
        if (looks < 2 || looks > 6) fail(`blind_page_not_looked_at_again_within_bounds:${name}:${where}`, looks);
        // Later commands touch nothing and ask the browser nothing.
        for (const next of LATER.filter(next => next.op !== 'acknowledge')) {
          const from = browser.requests.length;
          unknownThere(await command(next), browser.since(from), `acted_after_a_blind_page:${name}:${next.op}`);
          if (browser.since(from).total !== 0) fail(`browser_asked_after_a_blind_page:${name}`, browser.requests.slice(from));
        }
        // The worker's last question, still unanswered by the page: unanswered, never clear.
        let from = browser.requests.length;
        const unsure = await command({ op: 'acknowledge' });
        if (unsure.stateUnknown !== true || unsure.lastLook !== 'unanswered' || unsure.clear !== undefined ||
            browser.since(from).beyondLooks !== 0) fail(`blind_last_question_wrong:${name}`, { unsure, asked: browser.requests.slice(from) });
        // The page answers again: it is a check, and that is what is said from then on.
        blind = false;
        from = browser.requests.length;
        const sure = await command({ op: 'acknowledge' });
        stoppedThere(sure, browser.since(from), `check_behind_a_blind_page_not_reported:${name}`);
        isCheck(sure, `check_behind_a_blind_page_not_a_check:${name}`);
        if (sure.lastLook !== 'answered') fail(`answered_last_look_not_said:${name}`, sure.lastLook);
      });
    }
  }
  // The looks are never answered at all (real clock, shortened patience): the
  // same, within the time the reader has for looking again.
  {
    let blind = false, turnedAt = null, wheels = 0;
    await withReader({ env: { COMPASS_TEST_CDP_TIMEOUT_MS: '40', COMPASS_TEST_PACE_SCALE: '0' }, before: (message, browser) => {
      if (blind && aLook(message)) return 'silent';
      if (turnedAt === null && message.method === 'Input.dispatchMouseEvent' && message.params.type === 'mouseWheel' && ++wheels === 3) {
        browser.shown = 'check';
        blind = true;
        turnedAt = browser.requests.length;
      }
      return undefined;
    } }, async ({ browser, command }) => {
      const found = await command({ op: 'search', url: SEARCH });
      if (turnedAt === null) fail('page_never_went_silent');
      unknownThere(found, browser.since(turnedAt), 'acted_on_a_page_that_went_silent');
      if (found.ms > 2_000) fail('silent_page_outlasted_the_looking_time', found.ms);
      const unsure = await command({ op: 'acknowledge' });
      if (unsure.stateUnknown !== true || unsure.lastLook !== 'unanswered' || unsure.clear !== undefined) fail('silent_last_question_wrong', unsure);
      blind = false;
      const sure = await command({ op: 'acknowledge' });
      if (sure.signInStop !== true || sure.auth.challenge !== true) fail('check_behind_a_silent_page_not_reported', sure);
    });
  }
  // A page that is fine and misses two looks in a row, then answers: nothing
  // is sent while it does not answer, and the list is read to its end.
  for (const [name, answer] of Object.entries(BLIND)) {
    let missing = 0, wheels = 0, sentBlind = 0;
    await withReader({ env: VIRTUAL, before: message => {
      if (missing > 0 && aLook(message)) { missing -= 1; return answer(); }
      if (message.method === 'Input.dispatchMouseEvent') {
        if (missing > 0) sentBlind += 1;
        if (message.params.type === 'mouseWheel' && ++wheels === 3) missing = 2;
      }
      return undefined;
    } }, async ({ command }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), `list_not_read_after_two_missed_looks:${name}`);
      if (wheels < 3 || missing !== 0 || sentBlind !== 0) fail(`acted_between_missed_looks:${name}`, { wheels, missing, sentBlind });
    });
  }

  // The job's own page, asked for by its address, is a check: the same.
  await withReader({ env: VIRTUAL }, async ({ browser, command }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_a_check_page_not_read');
    browser.kind = 'check';
    const from = browser.requests.length;
    const job = await command({ op: 'details', jobId: JOB_ID, byAddress: true });
    isCheck(job, 'check_page_not_reported');
    if (job.stopReason !== 'authentication_required') fail('check_page_wrong', job);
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
  // Two errors between commands must prevent even the address fallback.
  await withReader({ env: VIRTUAL }, async ({ browser, command }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_errors_not_read');
    const from = browser.requests.length;
    browser.cardFound = false;
    for (let n = 0; n < 2; n++) browser.answerSeen({ ...NOT_A_REFUSAL[6], status: 500 });
    await quiet(30);
    for (const next of LATER) {
      const end = await command(next);
      if (end.backoff !== 'errors' || end.items.length || browser.since(from).beyondLooks) {
        fail('acted_after_two_errors', { next, asked: browser.since(from) });
      }
    }
  });

  // The other threshold is a second slow or unfinished page. No scrolling
  // or third page is allowed once its load wait ends.
  await withReader({ env: VIRTUAL, before: message => {
    if (message.params?.expression === 'document.readyState === "complete"') return { result: { result: { value: false } } };
  } }, async ({ browser, command }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'first_slow_page_not_read');
    const from = browser.requests.length;
    const second = await command({ op: 'search', url: SEARCH });
    if (second.backoff !== 'slow' || second.items.length || browser.since(from).input || browser.loads !== 2) {
      fail('acted_after_two_slow_pages', { asked: browser.since(from), stop: second.backoff });
    }
    const last = await command({ op: 'details', jobId: JOB_ID, byAddress: true });
    if (last.backoff !== 'slow' || browser.loads !== 2 || browser.since(from).input) fail('third_page_after_slow_pages');
  });

  /** Ends the session as the worker does. The answer says whether the tab is confirmed closed, and what was seen up to then. */
  const closing = async (attempt, code) => {
    const { reply, ms } = await attempt({ op: 'close' });
    if (reply.ok !== true || typeof reply.result?.closed !== 'boolean' ||
        !['none', 'answered', 'unanswered'].includes(reply.result.lastLook) ||
        !Number.isInteger(reply.result._response?.refused) || !Number.isInteger(reply.result._response?.serverErrors)) fail(code, reply);
    return { ...reply.result, ms };
  };
  const noTrouble = end => end.refused === undefined && end.signInStop === undefined && end.stateUnknown === undefined &&
    end.stopReason === undefined && end._response.refused === 0;

  // A refusal page has no account navigation. That alone says nothing about
  // the session, but a lost cookie or a check still needs the owner.
  for (const status of [429, 999]) {
    for (const change of ['none', 'cookie_gone', 'check']) {
      await withReader({ env: VIRTUAL, site: { kind: 'translated' }, before: (message, browser) => {
        if (message.method === 'Page.navigate') refusePage(browser, status);
      } }, async ({ browser, command, attempt }) => {
        const found = await command({ op: 'search', url: SEARCH });
        const asked = browser.since();
        if (found._response.status !== status || asked.pages !== 1) fail(`page_not_refused_once:${status}`, found._response);
        refusedUntouched(found, { ...asked, pages: 0 }, `refusal_page_touched:${status}`);

        if (change === 'cookie_gone') browser.cookie = null;
        if (change === 'check') browser.shown = 'check';
        const from = browser.requests.length;
        const sure = await command({ op: 'acknowledge' });
        if (browser.since(from).beyondLooks) fail(`refusal_page_touched_at_the_end:${status}:${change}`, browser.since(from));
        if (change !== 'none') {
          stoppedThere(sure, browser.since(from), `sign_in_stop_after_refused_page_missed:${status}:${change}`);
          if (sure.refused !== true || sure.lastLook !== 'answered' ||
              (change === 'cookie_gone' ? sure.kind !== 'signed_out' : sure.auth.challenge !== true)) {
            fail(`wrong_sign_in_stop_after_refused_page:${status}:${change}`, sure);
          }
          return;
        }
        const stillRefused = end => end.refused === true && end.stopReason === 'refused' && end.lastLook === 'answered' &&
          end.signInStop === undefined && end.kind === undefined;
        if (!stillRefused(sure)) fail(`refused_page_wrong_at_last_question:${status}`, sure);
        const end = await closing(attempt, `refused_page_close_not_answered:${status}`);
        if (!stillRefused(end) || end.closed !== true || browser.since(from).input || browser.since(from).pages) {
          fail(`refused_page_wrong_at_close:${status}`, end);
        }
      });
    }
  }

  // The page loses its navigation after two server errors between commands.
  await withReader({ env: VIRTUAL }, async ({ browser, command }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_errors_and_lost_navigation_not_read');
    const from = browser.requests.length;
    for (let n = 0; n < 2; n++) browser.answerSeen(NOT_A_REFUSAL[6]);
    await quiet(30);
    browser.shown = 'translated';
    const sure = await command({ op: 'acknowledge' });
    if (sure.backoff !== 'errors' || sure.stopReason !== 'source_backoff' || sure.signInStop !== undefined ||
        sure.lastLook !== 'answered' || browser.since(from).beyondLooks) fail('errors_lost_without_navigation', sure);
  });

  // A quiet reading whose page has lost its navigation by the last question:
  // that alone ends it as signed out (the rule a refusal leaves alone).
  await withReader({ env: VIRTUAL }, async ({ browser, command }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_the_navigation_went_not_read');
    browser.shown = 'translated';
    const from = browser.requests.length;
    const sure = await command({ op: 'acknowledge' });
    if (sure.kind !== 'signed_out' || sure.stopReason !== 'authentication_required' || sure.refused !== undefined ||
        sure.lastLook !== 'answered' || browser.since(from).beyondLooks) fail('quiet_reading_without_navigation_not_signed_out', sure);
  });

  // Nothing happened: the last question says so, and asks the page nothing
  // but one look. Then the tab is closed and the browser no longer lists it.
  await withReader({ env: VIRTUAL }, async ({ browser, command, attempt }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_the_end_not_read');
    const from = browser.requests.length;
    const sure = await command({ op: 'acknowledge' });
    if (sure.clear !== true || sure.refused !== undefined || sure.signInStop !== undefined) fail('quiet_session_not_clear', sure);
    // One look at the page and at the cookie: nothing is touched, and nothing is sent to LinkedIn.
    if (browser.since(from).beyondLooks !== 0 || browser.since(from).total > 2) {
      fail('last_question_touched_the_page', browser.requests.slice(from));
    }
    const end = await closing(attempt, 'close_not_answered');
    if (end.closed !== true || end.lastLook !== 'answered' || !noTrouble(end) || browser.targets.size !== 0 || browser.closes !== 1) {
      fail('tab_not_closed', { end, left: browser.targets.size, closes: browser.closes });
    }
    // Closing looked once more and pressed, scrolled and opened nothing.
    if (browser.since(from).input !== 0 || browser.since(from).pages !== 0) fail('closing_touched_the_page', browser.since(from));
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

  // ---- Closing the tab: confirmed only on evidence. ---------------------------

  // The tab is confirmed closed when the browser's own list of tabs was
  // answered and no longer has it, or when the browser itself said the tab was
  // destroyed. Either is enough.
  const SHORT = { COMPASS_TEST_CDP_TIMEOUT_MS: '40', COMPASS_TEST_PACE_SCALE: '0' };
  const accepted = { result: { success: true } };
  const noAnswer = method => message => (message.method === method ? 'silent' : undefined);
  const refusedBy = method => message => (message.method === method ? { error: { code: -32000, message: 'Not allowed' } } : undefined);
  const confirmed = {
    list_alone: { site: { announces: false } },
    notice_alone: { before: noAnswer('Target.getTargets') },
    notice_and_a_refused_list: { before: refusedBy('Target.getTargets') },
    // The browser will not give notices at all: its list still says.
    notices_refused: { before: refusedBy('Target.setDiscoverTargets') },
    // The browser said the tab is destroyed, and then ended the connection.
    notice_then_connection_lost: { before: (message, browser) => {
      if (message.method !== 'Target.getTargets') return undefined;
      browser.socket.close();
      return 'silent';
    } },
  };
  for (const [name, script] of Object.entries(confirmed)) {
    await withReader({ env: SHORT, ...script, site: { emptyResults: true, ...script.site } }, async ({ browser, command, attempt }) => {
      await command({ op: 'search', url: SEARCH });
      const end = await closing(attempt, `close_not_answered:${name}`);
      if (end.closed !== true || end.ms > 3_000 || browser.targets.size !== 0) fail(`confirmed_close_wrong:${name}`, { end, left: browser.targets.size });
    });
  }

  // Everything else leaves it unconfirmed, and the answer says so within the
  // short time closing has (real clock here). In particular: the browser
  // saying that it will close the tab proves nothing, and neither does a
  // connection that ended.
  const unconfirmed = {
    close_unanswered: { before: noAnswer('Target.closeTarget') },
    close_refused: { before: refusedBy('Target.closeTarget') },
    // The browser accepts the request, and its list still has the tab.
    tab_still_listed: { before: message => (message.method === 'Target.closeTarget' ? accepted : undefined) },
    // The browser closed the tab, says nothing of it, and does not give its list.
    list_unanswered_without_a_notice: { site: { announces: false }, before: noAnswer('Target.getTargets') },
    list_refused_without_a_notice: { site: { announces: false }, before: refusedBy('Target.getTargets') },
    // The connection ends before the browser said anything about the tab.
    connection_lost_at_the_request: { before: (message, browser) => {
      if (message.method !== 'Target.closeTarget') return undefined;
      browser.socket.close();
      return 'silent';
    } },
    // The browser accepted the request and then ended the connection, as one
    // whose last tab this was may do. Nobody saw the tab go.
    accepted_then_connection_lost: { site: { announces: false }, before: (message, browser) => {
      if (message.method !== 'Target.getTargets') return undefined;
      browser.socket.close();
      return 'silent';
    } },
    // The reviewer's case: the request is accepted, the list still has the
    // tab, and then the connection ends.
    accepted_still_listed_then_connection_lost: { before: (() => {
      let lists = 0;
      return (message, browser) => {
        if (message.method === 'Target.closeTarget') return accepted;
        if (message.method === 'Target.getTargets' && ++lists === 2) {
          browser.socket.close();
          return 'silent';
        }
        return undefined;
      };
    })() },
  };
  for (const [name, script] of Object.entries(unconfirmed)) {
    await withReader({ env: SHORT, ...script, site: { emptyResults: true, ...script.site } }, async ({ command, attempt }) => {
      await command({ op: 'search', url: SEARCH });
      const end = await closing(attempt, `close_not_answered:${name}`);
      if (end.closed !== false || end.ms > 3_000) fail(`unconfirmed_close_wrong:${name}`, end);
    });
  }

  // The reader asked for its tab and never got the answer. The tab may exist:
  // it was asked for at an address no other tab has, so it can be found in the
  // browser's list, or by the browser's own notice, and is then closed like
  // any other. Where it cannot be found, nobody can say it does not exist.
  const lostCreation = {
    // The reviewer's case: the browser made the tab and its answer was lost.
    made_and_announced: { before: message => (message.method === 'Target.createTarget' ? 'lost' : undefined), closed: true, left: 0 },
    made_and_listed: { site: { announces: false }, before: message => (message.method === 'Target.createTarget' ? 'lost' : undefined),
      closed: true, left: 0 },
    made_and_the_list_unanswered: { site: { announces: false }, before: message =>
      (message.method === 'Target.createTarget' ? 'lost' : message.method === 'Target.getTargets' ? 'silent' : undefined),
      closed: false, left: 1 },
    made_and_the_close_unanswered: { before: message =>
      (message.method === 'Target.createTarget' ? 'lost' : message.method === 'Target.closeTarget' ? 'silent' : undefined),
      closed: false, left: 1 },
    // The request was never answered and no such tab is in the list (yet).
    never_seen: { before: noAnswer('Target.createTarget'), closed: false, left: 0 },
    // The browser said no: there is no tab, and nothing to close.
    refused: { before: refusedBy('Target.createTarget'), closed: true, left: 0, error: 'browser_command_failed' },
  };
  for (const [name, { closed, left, error = 'browser_timeout', ...script }] of Object.entries(lostCreation)) {
    await withReader({ env: SHORT, connect: false, ...script }, async ({ browser, attempt, first }) => {
      const opened = await attempt(first);
      if (opened.reply.ok !== false || opened.reply.error !== error) fail(`lost_creation_not_reported:${name}`, opened.reply);
      const end = await closing(attempt, `close_after_a_lost_creation_not_answered:${name}`);
      if (end.closed !== closed || browser.targets.size !== left || end.ms > 3_000) {
        fail(`close_after_a_lost_creation_wrong:${name}`, { end, left: browser.targets.size });
      }
      // The reader closed its own tab and no other.
      if (closed && left === 0 && name !== 'refused' && browser.closes !== 1) fail(`own_tab_not_closed:${name}`, browser.closes);
    });
  }
  // The same when the worker ends the session without asking: the reader still closes the tab it was never told of.
  {
    const left = await withReader({ env: SHORT, connect: false, before: message => (message.method === 'Target.createTarget' ? 'lost' : undefined) },
      async ({ browser, attempt, first }) => {
        await attempt(first);
        return browser;
      });
    if (left.targets.size !== 0 || left.closes !== 1) fail('unnamed_tab_left_open_when_the_session_ended', { left: left.targets.size, closes: left.closes });
  }
  // A session that never asked for a tab has none to close.
  await withReader({ env: SHORT, connect: false, before: noAnswer('Target.setDiscoverTargets') }, async ({ browser, attempt, first }) => {
    const opened = await attempt(first);
    if (opened.reply.ok !== false) fail('connect_without_an_answer_succeeded', opened.reply);
    const end = await closing(attempt, 'close_without_a_tab_not_answered');
    if (end.closed !== true || end.lastLook !== 'none' || browser.closes !== 0) fail('close_without_a_tab_wrong', end);
  });
  // The reader's tab is not the only one: another tab of the browser is never closed.
  await withReader({ env: SHORT, site: { emptyResults: true } }, async ({ browser, command, attempt }) => {
    browser.targets.set('somebody-elses-tab', 'https://www.linkedin.com/feed/');
    await command({ op: 'search', url: SEARCH });
    const end = await closing(attempt, 'close_beside_another_tab_not_answered');
    if (end.closed !== true || browser.targets.size !== 1 || !browser.targets.has('somebody-elses-tab')) {
      fail('another_tab_closed', { end, left: [...browser.targets.keys()] });
    }
  });

  // ---- Trouble after the worker's last question, up to the confirmed close. ---

  // The reader keeps noticing until its tab is gone, and the answer to `close`
  // carries what it saw since the answer before.
  const LATE = {
    refused: { trouble: browser => browser.answerSeen(OWN_HOSTS[0]),
      seen: end => end.refused === true && end.stopReason === 'refused' && end.signInStop === undefined && end._response.refused === 1 },
    goes_to_a_check: { trouble: browser => browser.addressChanged(CHECK_ADDRESS),
      seen: end => end.signInStop === true && end.stopReason === 'authentication_required' && end.auth.challenge === true &&
        end.auth.pathname.startsWith('/checkpoint/') },
    shows_a_check: { trouble: browser => { browser.shown = 'check'; }, notWhileClosing: true,
      seen: end => end.signInStop === true && end.auth.challenge === true && end.lastLook === 'answered' },
    cookie_gone: { trouble: browser => { browser.cookie = null; }, notWhileClosing: true,
      seen: end => end.signInStop === true && end.kind === 'signed_out' && end.auth.challenge === false },
    another_account: { trouble: browser => { browser.account = OTHER_ACCOUNT; }, notWhileClosing: true,
      seen: end => end.signInStop === true && end.kind === 'different_account' && end.auth.identities[0] === OTHER_ACCOUNT },
    refused_then_a_check: { trouble: browser => { browser.answerSeen(OWN_HOSTS[0]); browser.addressChanged(CHECK_ADDRESS); },
      seen: end => end.signInStop === true && end.refused === true && end.stopReason === 'authentication_required' },
    server_errors: { trouble: browser => { for (let n = 0; n < 2; n++) browser.answerSeen(NOT_A_REFUSAL[6]); },
      seen: end => end.backoff === 'errors' && end._response.serverErrors === 2 },
    nothing: { trouble: () => {}, seen: end => noTrouble(end) && end._response.serverErrors === 0 && end.lastLook === 'answered' },
  };
  for (const [name, { trouble, seen, notWhileClosing = false }] of Object.entries(LATE)) {
    // After the last question was answered "clear" and before the worker closes.
    await withReader({ env: VIRTUAL }, async ({ browser, command, attempt }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), `list_before_late_trouble_not_read:${name}`);
      const sure = await command({ op: 'acknowledge' });
      if (sure.clear !== true) fail(`not_clear_before_late_trouble:${name}`, sure);
      trouble(browser);
      await quiet(50);
      const from = browser.requests.length;
      const end = await closing(attempt, `close_after_late_trouble_not_answered:${name}`);
      if (!seen(end) || end.closed !== true || browser.targets.size !== 0) fail(`late_trouble_not_in_the_closing_answer:${name}`, end);
      if (browser.since(from).input !== 0 || browser.since(from).pages !== 0) fail(`closing_touched_the_page:${name}`, browser.since(from));
    });
    // While the tab is closing: the browser reports it just before it answers the request to close.
    if (notWhileClosing) continue;
    let done = false;
    await withReader({ env: VIRTUAL, before: (message, browser) => {
      if (!done && message.method === 'Target.closeTarget') {
        done = true;
        trouble(browser);
      }
    } }, async ({ browser, command, attempt }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), `list_before_trouble_while_closing_not_read:${name}`);
      if ((await command({ op: 'acknowledge' })).clear !== true) fail(`not_clear_before_trouble_while_closing:${name}`);
      const end = await closing(attempt, `close_with_trouble_while_closing_not_answered:${name}`);
      if (!done || !seen({ ...end, lastLook: 'answered' }) || end.closed !== true || browser.targets.size !== 0) {
        fail(`trouble_while_closing_not_in_the_answer:${name}`, end);
      }
    });
  }
  // Trouble the worker was already told about is not counted twice, and still said.
  await withReader({ env: VIRTUAL, before: atInput(4, browser => browser.answerSeen(OWN_HOSTS[0])) }, async ({ command, attempt }) => {
    const found = await command({ op: 'search', url: SEARCH });
    if (found.refused !== true || found._response.refused !== 1) fail('refusal_not_reported_before_the_end', found);
    const sure = await command({ op: 'acknowledge' });
    if (sure.refused !== true || sure._response.refused !== 1) fail('refusal_not_said_again_at_the_last_question', sure);
    const end = await closing(attempt, 'close_after_a_told_refusal_not_answered');
    if (end.refused !== true || end.stopReason !== 'refused' || end._response.refused !== 1 || end.closed !== true) fail('told_refusal_wrong_at_the_close', end);
  });

  // After a refusal the reader does nothing more on the page, and it still
  // notices what is worse: a session cookie that is gone or another one, or
  // another account's name on the page. The last question says so beside the
  // refusal, and so does closing when it happened after the last question.
  const WORSE = {
    cookie_gone: { trouble: browser => { browser.cookie = null; }, kind: 'signed_out', names: [] },
    cookie_changed: { trouble: browser => { browser.cookie = COOKIE_B; }, kind: 'signed_out', names: [] },
    another_account: { trouble: browser => { browser.account = OTHER_ACCOUNT; }, kind: 'different_account', names: [OTHER_ACCOUNT] },
  };
  for (const [name, { trouble, kind, names }] of Object.entries(WORSE)) {
    for (const moment of ['last_question', 'close']) {
      await withReader({ env: VIRTUAL, before: atInput(4, browser => browser.answerSeen(OWN_HOSTS[0])) }, async ({ browser, command, attempt }) => {
        const found = await command({ op: 'search', url: SEARCH });
        if (found.refused !== true || found.signInStop !== undefined) fail(`refusal_before_worse_not_reported:${name}`, found);
        if (moment === 'close') {
          const sure = await command({ op: 'acknowledge' });
          if (sure.refused !== true || sure.signInStop !== undefined) fail(`refusal_alone_wrong_at_the_last_question:${name}`, sure);
        }
        trouble(browser);
        const from = browser.requests.length;
        const said = moment === 'close' ? await closing(attempt, `close_after_worse_than_a_refusal_not_answered:${name}`)
          : await command({ op: 'acknowledge' });
        if (said.signInStop !== true || said.refused !== true || said.kind !== kind || said.stopReason !== 'authentication_required' ||
            said.auth?.challenge !== false || JSON.stringify(said.auth.identities) !== JSON.stringify(names) ||
            said.lastLook !== 'answered' || said._response.refused !== 1) {
          fail(`worse_than_a_refusal_not_said:${name}:${moment}`, said);
        }
        if (browser.since(from).input !== 0 || browser.since(from).pages !== 0) fail(`page_touched_after_a_refusal:${name}:${moment}`, browser.since(from));
        if (moment === 'close' && (said.closed !== true || browser.targets.size !== 0)) fail(`tab_left_open_after_worse_than_a_refusal:${name}`, said);
      });
    }
  }

  // A check is on screen, and the last look at the page gets no answer: the
  // last question says "unanswered", never "clear", and so does closing.
  const blindLook = {
    refused: () => ({ error: { code: -32000, message: 'Cannot find context with specified id' } }),
    failed: () => ({ result: { result: { type: 'object', subtype: 'error' }, exceptionDetails: { text: 'Uncaught' } } }),
    unreadable: () => ({ result: { result: { value: null } } }),
  };
  for (const [name, answer] of Object.entries(blindLook)) {
    let blind = false;
    await withReader({ env: VIRTUAL, before: message =>
      (blind && message.method === 'Runtime.evaluate' && message.params.expression.includes('signInCheck') ? answer() : undefined),
    }, async ({ browser, command, attempt }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), `list_before_a_blind_end_not_read:${name}`);
      browser.shown = 'check';
      blind = true;
      const from = browser.requests.length;
      const sure = await command({ op: 'acknowledge' });
      if (sure.unanswered !== true || sure.clear !== undefined || Object.keys(sure).some(key => ['refused', 'signInStop', 'stateUnknown'].includes(key))) {
        fail(`unanswered_last_look_taken_as_clear:${name}`, sure);
      }
      if (browser.since(from).beyondLooks !== 0) fail(`blind_last_question_touched_the_page:${name}`, browser.requests.slice(from));
      const end = await closing(attempt, `close_after_a_blind_end_not_answered:${name}`);
      if (end.lastLook !== 'unanswered' || end.closed !== true) fail(`unanswered_last_look_not_said_at_the_close:${name}`, end);
    });
  }
  // The same when the cookie is what the browser will not say.
  {
    let blind = false;
    await withReader({ env: VIRTUAL, before: message =>
      (blind && message.method === 'Network.getCookies' ? { error: { code: -32000, message: 'Not allowed' } } : undefined),
    }, async ({ command, attempt }) => {
      wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_a_cookie_blind_end_not_read');
      blind = true;
      const sure = await command({ op: 'acknowledge' });
      if (sure.unanswered !== true || sure.clear !== undefined) fail('unreadable_cookie_at_the_end_taken_as_clear', sure);
      const end = await closing(attempt, 'close_after_a_cookie_blind_end_not_answered');
      if (end.lastLook !== 'unanswered' || end.closed !== true) fail('unreadable_cookie_not_said_at_the_close', end);
    });
  }
  // The last look is never answered at all (real clock): the last question
  // and closing both end in their own short time, and neither says "clear".
  {
    let blind = false;
    await withReader({ env: SHORT, site: { emptyResults: true }, before: message =>
      (blind && message.method === 'Runtime.evaluate' && message.params.expression.includes('signInCheck') ? 'silent' : undefined),
    }, async ({ browser, command, attempt }) => {
      await command({ op: 'search', url: SEARCH });
      browser.shown = 'check';
      blind = true;
      const sure = await command({ op: 'acknowledge' });
      if (sure.unanswered !== true || sure.clear !== undefined || sure.ms > 2_000) fail('silent_last_look_taken_as_clear', sure);
      const end = await closing(attempt, 'close_after_a_silent_end_not_answered');
      if (end.lastLook !== 'unanswered' || end.closed !== true || end.ms > 3_000 || browser.targets.size !== 0) fail('silent_last_look_wrong_at_the_close', end);
    });
  }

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
      if (sure.clear !== true || asked.beyondLooks !== 0 || asked.total > 2) {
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

  // And when the signal finds the reader in the middle of a wait, with nothing
  // asked of the browser and nothing owed: at its own pace on the real clock,
  // told once the browser has heard nothing from it for a while. The wait
  // ends there, and not one more request follows before the last question.
  {
    let lastAt = Date.now(), wheel = 0;
    const watch = message => {
      lastAt = Date.now();
      if (message.method === 'Input.dispatchMouseEvent' && message.params.type === 'mouseWheel') wheel += 1;
      return undefined;
    };
    await withReader({ env: { COMPASS_TEST_PACE_SCALE: '1' }, before: watch }, async ({ browser, command, attempt, signal, exited }) => {
      const running = attempt({ op: 'search', url: SEARCH }, 90_000);
      const started = Date.now();
      while (!(wheel >= 2 && Date.now() - lastAt >= 150)) {
        if (Date.now() - started > 60_000) fail('reader_never_paused_mid_scroll', { wheel });
        await quiet(5);
      }
      const toldAt = browser.requests.length;
      signal('SIGTERM');
      const cut = await within(running, 3_000);
      if (cut === 'still_running' || cut.reply.ok !== false || cut.reply.error !== 'reader_ending') fail('paused_reader_not_ended', cut?.reply ?? cut);
      await quiet(400);
      if (browser.since(toldAt).total !== 0) fail('asked_the_browser_after_a_signal_in_a_wait', browser.requests.slice(toldAt));
      const sure = await command({ op: 'acknowledge' });
      const asked = browser.since(toldAt);
      if (sure.clear !== true || asked.beyondLooks !== 0 || asked.total > 2) fail('last_question_after_a_signal_in_a_wait_wrong', { sure, asked });
      const end = await closing(attempt, 'close_after_a_signal_in_a_wait_not_answered');
      if (end.closed !== true || browser.targets.size !== 0) fail('tab_left_open_after_a_signal_in_a_wait', end);
      const code = await within(exited, 3_000);
      if (code !== 0) fail('reader_signalled_in_a_wait_did_not_end_cleanly', code);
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

  // ---- A page that was asked for and never arrives does not hold up the end. --

  // On the real clock with the reader's real patience (thirty seconds for a
  // page). Each of these ends in a few seconds or fails.
  const pageNeverArrives = message => (message.method === 'Page.navigate' ? 'silent' : undefined);
  const SOON = 3_000;

  // LinkedIn refuses a request while the page is awaited: the command answers
  // at once, and a check that follows is reported by the last question.
  await withReader({ before: pageNeverArrives }, async ({ browser, command, attempt, exited }) => {
    const waiting = attempt({ op: 'search', url: SEARCH });
    await quiet(300);
    browser.answerSeen(OWN_HOSTS[0]);
    const cut = await waiting;
    if (cut.reply.ok !== true || cut.reply.result.refused !== true || cut.ms > SOON) fail('refusal_waited_for_a_page', { reply: cut.reply, ms: cut.ms });
    browser.addressChanged(CHECK_ADDRESS);
    await quiet(50);
    const sure = await command({ op: 'acknowledge' });
    if (sure.signInStop !== true || sure.refused !== true || sure.ms > SOON) fail('check_after_a_refusal_not_reported_with_a_page_awaited', sure);
    const end = await closing(attempt, 'close_with_a_page_awaited_not_answered');
    if (end.closed !== true || end.signInStop !== true || end.ms > SOON || browser.targets.size !== 0) fail('tab_left_open_with_a_page_awaited', end);
    if (await within(exited, SOON) !== 0) fail('reader_with_a_page_awaited_did_not_end');
  });

  // Told to end while the page is awaited (the reviewer's case, in either
  // order of the trouble and the signal): the command ends at once, the last
  // question reports the refusal and the check, and the tab is confirmed
  // closed, all well inside the time the worker allows.
  for (const order of ['trouble_then_signal', 'signal_then_trouble', 'signal_alone']) {
    for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      await withReader({ before: pageNeverArrives }, async ({ browser, command, attempt, signal, exited }) => {
        const started = Date.now();
        const waiting = attempt({ op: 'search', url: SEARCH });
        await quiet(300);
        const trouble = () => { browser.answerSeen(OWN_HOSTS[0]); browser.addressChanged(CHECK_ADDRESS); };
        if (order === 'trouble_then_signal') trouble();
        await quiet(30);
        signal(name);
        const cut = await waiting;
        // Refused first, the command had already answered that; otherwise it ends as told to end.
        const ended = order === 'trouble_then_signal' ? cut.reply.ok === true && cut.reply.result.refused === true
          : cut.reply.ok === false && cut.reply.error === 'reader_ending';
        if (!ended || cut.ms > SOON) fail(`awaited_page_outlasted_the_signal:${order}:${name}`, { reply: cut.reply, ms: cut.ms });
        if (order === 'signal_then_trouble') trouble();
        await quiet(50);
        const from = browser.requests.length;
        const sure = await command({ op: 'acknowledge' });
        if (order === 'signal_alone' ? sure.clear !== true : sure.signInStop !== true || sure.refused !== true) {
          fail(`last_question_wrong_with_a_page_awaited:${order}:${name}`, sure);
        }
        const end = await closing(attempt, `close_after_a_signal_with_a_page_awaited_not_answered:${order}`);
        if (end.closed !== true || browser.targets.size !== 0 || (order !== 'signal_alone' && end.signInStop !== true)) {
          fail(`tab_left_open_after_a_signal_with_a_page_awaited:${order}:${name}`, end);
        }
        if (browser.since(from).input !== 0 || browser.since(from).pages !== 0) fail(`page_touched_at_the_end:${order}`, browser.since(from));
        const code = await within(exited, SOON);
        if (code !== 0 || Date.now() - started > 6_000) fail(`end_with_a_page_awaited_too_slow:${order}:${name}`, { code, ms: Date.now() - started });
      });
    }
  }
  // Told to end while a look at the cookie, or at the page, is unanswered: the same.
  for (const method of ['Network.getCookies', 'Runtime.evaluate']) {
    let hold = false;
    await withReader({ site: { emptyResults: true }, env: { COMPASS_TEST_PACE_SCALE: '0' },
      before: message => (hold && message.method === method ? 'silent' : undefined),
    }, async ({ browser, command, attempt, signal, exited }) => {
      await command({ op: 'search', url: SEARCH });
      hold = true;
      const waiting = attempt({ op: 'search', url: SEARCH });
      await quiet(300);
      signal('SIGTERM');
      const cut = await waiting;
      if (cut.reply.ok !== false || cut.reply.error !== 'reader_ending' || cut.ms > SOON) fail(`unanswered_look_outlasted_the_signal:${method}`, cut);
      hold = false;
      if ((await command({ op: 'acknowledge' })).clear !== true) fail(`last_question_wrong_after_an_unanswered_look:${method}`);
      const end = await closing(attempt, `close_after_an_unanswered_look_not_answered:${method}`);
      if (end.closed !== true || browser.loads !== 1 || await within(exited, SOON) !== 0) fail(`end_after_an_unanswered_look_wrong:${method}`, end);
    });
  }
  // Told to end with the page awaited, and the worker never asks anything
  // more: the reader closes its own tab and ends by itself (shortened times).
  await withReader({ env: SHORT, before: pageNeverArrives }, async ({ browser, attempt, signal, exited }) => {
    const waiting = attempt({ op: 'search', url: SEARCH });
    await quiet(10);
    signal('SIGTERM');
    await waiting;
    const code = await within(exited, 4_000);
    if (code === 'still_running' || code === 0 || browser.targets.size !== 0 || browser.closes !== 1) {
      fail('reader_left_alone_with_a_page_awaited_kept_its_tab', { code, left: browser.targets.size, closes: browser.closes });
    }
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
    await withReader({ env: VIRTUAL, before: midLook, expected: null }, async ({ browser, attempt, signal }) => {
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

// ---- Before a sign-in that has to be seen to happen. -------------------------

if (wanted('fresh')) {
  const SIGN_IN = { modern: true, cookie: COOKIE_A };
  const cookieMethods = (browser, from) => browser.requests.slice(from).map(item => item.method);

  // The reader removes LinkedIn's session cookie through the browser, and that
  // cookie only; it says the cookie is gone only when the browser then
  // answered that it holds none. No page is opened and nothing is pressed.
  await withReader({ env: VIRTUAL, site: SIGN_IN, expected: null }, async ({ browser, command }) => {
    const from = browser.requests.length;
    const gone = await command({ op: 'forget_session' });
    if (gone.forgotten !== true || gone.removed !== 1 || browser.cookie !== null || browser.removals.length !== 1) {
      fail('session_cookie_not_removed', { gone, cookie: browser.cookie !== null, removals: browser.removals });
    }
    if (JSON.stringify(cookieMethods(browser, from)) !== JSON.stringify(['Network.getCookies', 'Network.deleteCookies', 'Network.getCookies'])) {
      fail('removal_asked_more_of_the_browser', cookieMethods(browser, from));
    }
    // Asked again with nothing to remove: nothing is removed, and it is still gone.
    const again = await command({ op: 'forget_session' });
    if (again.forgotten !== true || again.removed !== 0 || browser.removals.length !== 1) fail('second_removal_wrong', again);
  });
  // No session cookie to begin with.
  for (const cookie of [null]) {
    await withReader({ env: VIRTUAL, site: { ...SIGN_IN, cookie }, expected: null }, async ({ browser, command }) => {
      const gone = await command({ op: 'forget_session' });
      if (gone.forgotten !== true || gone.removed !== 0 || browser.removals.length !== 0) fail('removal_without_a_cookie_wrong', gone);
    });
  }
  // A cookie with no value is still a cookie of that name: removed too.
  await withReader({ env: VIRTUAL, site: { ...SIGN_IN, cookie: '' }, expected: null }, async ({ browser, command }) => {
    const gone = await command({ op: 'forget_session' });
    if (gone.forgotten !== true || gone.removed !== 1 || browser.cookie !== null) fail('empty_cookie_not_removed', gone);
  });
  // The browser answers the request and keeps the cookie: not gone.
  await withReader({ env: VIRTUAL, site: { ...SIGN_IN, keepsCookie: true }, expected: null }, async ({ command }) => {
    const kept = await command({ op: 'forget_session' });
    if (kept.forgotten !== false || kept.removed !== 1) fail('kept_cookie_reported_gone', kept);
  });
  // The browser does not say what cookies it holds, before or after, or
  // refuses to remove one: the command fails, which is never "gone".
  const cannot = {
    first_question_refused: (() => { let reads = 0; return message =>
      (message.method === 'Network.getCookies' && ++reads === 1 ? { error: { code: -32000, message: 'Not allowed' } } : undefined); })(),
    second_question_refused: (() => { let reads = 0; return message =>
      (message.method === 'Network.getCookies' && ++reads === 2 ? { error: { code: -32000, message: 'Not allowed' } } : undefined); })(),
    removal_refused: message => (message.method === 'Network.deleteCookies' ? { error: { code: -32000, message: 'Not allowed' } } : undefined),
  };
  for (const [name, before] of Object.entries(cannot)) {
    await withReader({ env: VIRTUAL, site: SIGN_IN, expected: null, before }, async ({ attempt }) => {
      const failed = await attempt({ op: 'forget_session' });
      if (failed.reply.ok !== false || failed.reply.error !== 'browser_command_failed') fail(`unconfirmed_removal_not_a_failure:${name}`, failed.reply);
    });
  }
  // An answer that is no list of cookies says nothing: not gone.
  for (const nth of [1, 2]) {
    let reads = 0;
    await withReader({ env: VIRTUAL, site: SIGN_IN, expected: null, before: message =>
      (message.method === 'Network.getCookies' && ++reads === nth ? { result: { cookies: 'none' } } : undefined),
    }, async ({ browser, command }) => {
      const unsure = await command({ op: 'forget_session' });
      if (unsure.forgotten !== false) fail(`unreadable_cookie_list_reported_gone:${nth}`, unsure);
      if (nth === 1 && browser.removals.length !== 0) fail('removed_without_knowing_the_cookies', browser.removals);
    });
  }
  // The name read from the account menu before is not used again afterwards,
  // whatever session cookie the browser then holds: another one, or one that
  // reads the same as the one that was removed.
  for (const cookie of [COOKIE_B, COOKIE_A]) {
    await withReader({ env: VIRTUAL, site: SIGN_IN, expected: null }, async ({ browser, command }) => {
      const before = await command({ op: 'desktop' });
      if (before.authenticated !== true || browser.menuOpens !== 1) fail('sign_in_page_before_the_removal_not_named', before);
      await command({ op: 'forget_session' });
      browser.cookie = cookie;
      browser.account = OTHER_ACCOUNT;
      const after = await command({ op: 'probe' });
      if (JSON.stringify(after.identities) !== JSON.stringify([OTHER_ACCOUNT]) || browser.menuOpens !== 2) fail('earlier_name_used_after_the_removal', after);
    });
  }
  // A reading never removes a cookie: the command is not known there, the
  // browser is asked nothing, and the reading goes on.
  await withReader({ env: VIRTUAL }, async ({ browser, command, attempt }) => {
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_before_a_removal_in_a_reading_not_read');
    const from = browser.requests.length;
    const refused = await attempt({ op: 'forget_session' });
    // At most a look at the page, which touches nothing.
    if (refused.reply.ok !== false || refused.reply.error !== 'unknown_browser_operation' || browser.since(from).beyondLooks !== 0 ||
        browser.removals.length !== 0 || browser.cookie !== COOKIE_A) {
      fail('cookie_removed_in_a_reading', { reply: refused.reply, asked: browser.requests.slice(from) });
    }
    wholeList(await command({ op: 'search', url: SEARCH }), 'list_after_a_refused_removal_not_read');
  });
  // Opening the sign-in page waits for its form, only looking. A notice, an
  // account or a check seen during that wait is kept and sent with the page's
  // facts, even when the clean form is drawn a moment later (30 December 2026
  // review): the worker then decides on what was seen first. Without one,
  // the answer says only that the page opened.
  // What each page showed, as the reader reads it in the same look: the
  // facts that come back must be those, not the next page's.
  const facts = (kind, more = {}) => ({ kind, forms: 0, usernameField: false, emailField: false, passwordField: false,
    submitButton: false, markedButton: false, navigation: false, dialog: false, frame: false, ...more });
  const firstShown = {
    a_notice: { restricted: true, challenge: true, signInCheck: true, pathname: '/login', signInForm: false,
      signInPage: facts('login', { dialog: true }) },
    an_account: { authenticated: true, identities: [OTHER_ACCOUNT], shell: true, names: [OTHER_ACCOUNT], pathname: '/feed/',
      signInPage: facts('feed', { navigation: true }) },
    an_account_navigation_on_the_sign_in_address: { challenge: true, signInCheck: true, pathname: '/login', accountNavigation: true,
      signInPage: facts('login', { navigation: true }) },
    a_check: { challenge: true, signInCheck: true, pathname: '/checkpoint/challenge/',
      signInPage: facts('checkpoint', { frame: true }) },
    nothing: null,
  };
  for (const [name, page] of Object.entries(firstShown)) {
    let opened = false, answered = false;
    await withReader({ env: VIRTUAL, site: { ...SIGN_IN, needsCookie: true }, expected: null, before(message) {
      if (message.method === 'Page.navigate') opened = true;
      if (!opened || answered || !page || message.method !== 'Runtime.evaluate' ||
          !message.params.expression.includes('needsAccountMenu')) return undefined;
      answered = true;
      return { result: { result: { value: { authenticated: false, challenge: false, identities: [], linkedin: true,
        title: 'Fixture title', page: 1, needsAccountMenu: false, signInCheck: false, shell: false, names: [], ...page } } } };
    } }, async ({ browser, command }) => {
      await command({ op: 'forget_session' });
      const from = browser.requests.length;
      const shown = await command({ op: 'login' });
      if (shown.loginPage !== true || browser.since(from).input !== 0) fail(`sign_in_page_not_opened:${name}`, shown);
      if (!page) {
        if ('earlier' in shown) fail('sign_in_page_reported_trouble_it_did_not_see', shown);
        return;
      }
      const earlier = shown.earlier;
      // Every fact, the page's own facts included, is the first page's; the form drawn after it is not described.
      if (!earlier || Object.entries(page).some(([key, value]) => JSON.stringify(earlier[key]) !== JSON.stringify(value)) ||
          'title' in earlier || 'page' in earlier) {
        fail(`first_sighting_not_kept:${name}`, shown);
      }
    });
  }
  // Told to end, the reader removes nothing either.
  await withReader({ env: VIRTUAL, site: SIGN_IN, expected: null }, async ({ browser, attempt, signal }) => {
    signal('SIGTERM');
    await quiet(50);
    const refused = await attempt({ op: 'forget_session' });
    if (refused.reply.ok !== false || refused.reply.error !== 'reader_ending' || browser.removals.length !== 0) fail('cookie_removed_after_the_signal', refused.reply);
  });
}

process.stdout.write(JSON.stringify({ ok: true }) + '\n');
