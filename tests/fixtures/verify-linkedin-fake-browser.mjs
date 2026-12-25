// The reader against a scripted browser: no Chrome and no network. A local
// WebSocket server plays the browser's side of the debugging protocol, so the
// check can decide exactly what the browser reports and when, and count
// everything the reader asks of it.
//
// The addresses below are only text sent to this file's own scripted browser.
// Nothing here opens a page: there is no browser to open one.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import nextWebSocket from 'next/dist/compiled/ws/index.js';

const [transportPath, ...chosenParts] = process.argv.slice(2);
if (!transportPath) throw new Error('usage: verify-linkedin-fake-browser.mjs TRANSPORT [PART...]');
// The parts of this check, each of which can be run by itself: 'clock',
// 'refusals' and 'account'. With none named, all of them run.
const PARTS = ['clock', 'refusals', 'account'];
for (const part of chosenParts) if (!PARTS.includes(part)) throw new Error(`unknown_part:${part}`);
const wanted = part => chosenParts.length === 0 || chosenParts.includes(part);
const { WebSocketServer } = nextWebSocket;

const fail = (code, detail) => { throw new Error(`${code}:${JSON.stringify(detail ?? null)}`); };
const SESSION = 'fixture-session';
const SEARCH = 'https://www.linkedin.com/jobs/search/?keywords=fixture';
const RESULT_COUNT = 25;
const LIST_LENGTH = 1500;
const JOB_ID = '4455000003';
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
 */
async function withReader({ env = {}, before = () => {}, site = {} }, run) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  const browser = { requests: [], top: 0, loads: 0, socket: null,
    modern: false, kind: 'signed-in', shown: 'signed-in', account: ACCOUNT, cookie: null, emptyResults: false,
    menu: false, menuOpens: 0, looks: 0, cookieReads: 0, cookieQuestions: new Set(), secrets: new Set(), ...site,
    /** What the reader asked for since `from`, by kind. */
    since(from = 0) {
      const asked = this.requests.slice(from);
      return { input: asked.filter(item => item.method === 'Input.dispatchMouseEvent').length,
        pages: asked.filter(item => item.method === 'Page.navigate').length, total: asked.length };
    },
    /** The browser reports an answer it received for some request of the page. */
    answerSeen({ url, status, type = 'XHR', loaderId }) {
      this.socket.send(JSON.stringify({ method: 'Network.responseReceived', sessionId: SESSION,
        params: { type, ...(loaderId ? { loaderId } : {}), response: { url, status } } }));
    } };
  const accountButtonShown = () => browser.modern && browser.shown !== 'check' && browser.shown !== 'translated' &&
    browser.shown !== 'named' && !(browser.shown === 'late' && browser.looks < 2);
  const look = expression => {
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
    return fail('unknown_expression', expression.slice(0, 80));
  };
  server.on('connection', socket => {
    browser.socket = socket;
    socket.on('message', payload => {
      const text = payload.toString();
      const message = JSON.parse(text);
      browser.requests.push({ method: message.method, type: message.params?.type ?? null });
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
        if (message.method === 'Target.createTarget') result = { targetId: 'fixture-target' };
        else if (message.method === 'Target.attachToTarget') result = { sessionId: SESSION };
        else if (message.method === 'Page.navigate') {
          // Another page: the account menu is closed on it.
          browser.loads += 1;
          browser.top = 0;
          browser.menu = false;
          browser.looks = 0;
          browser.shown = browser.kind;
          result = { loaderId: `loader-${browser.loads}` };
        } else if (message.method === 'Input.dispatchMouseEvent' && message.params.type === 'mouseWheel') {
          browser.top = Math.max(0, Math.min(LIST_LENGTH, browser.top + message.params.deltaY));
        } else if (message.method === 'Input.dispatchMouseEvent' && message.params.type === 'mousePressed' &&
            accountButtonShown() && onAccountButton(message.params)) {
          browser.menu = !browser.menu;
          if (browser.menu) browser.menuOpens += 1;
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

  const transport = spawn(process.execPath, [transportPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, NODE_ENV: 'test', COMPASS_TEST_PACE_SEED: '20260511', ...env },
  });
  const exited = new Promise(resolve => transport.once('close', resolve));
  const replies = [];
  // Everything the reader writes, to either stream, for the whole session.
  const written = { stdout: '', stderr: '' };
  let buffered = '', wake = null;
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
    outcome = await run({ browser, command, attempt });
  } finally {
    transport.stdin.end();
    const killTimer = setTimeout(() => transport.kill('SIGKILL'), 2000);
    killTimer.unref();
    await exited;
    clearTimeout(killTimer);
    for (const client of server.clients) client.terminate();
    await new Promise(resolve => server.close(resolve));
    if (written.stderr) process.stderr.write(written.stderr);
  }
  if (browser.failure) throw browser.failure;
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

  // The cookie changes while the name is being read: that name goes with no
  // cookie, so the next page opens the menu again.
  {
    let reads = 0;
    await withReader({ env: VIRTUAL, site: MODERN, before: (message, browser) => {
      if (message.method === 'Network.getCookies' && ++reads === 2) browser.cookie = COOKIE_B;
    } }, async ({ browser, command }) => {
      await resultPage(command, ACCOUNT, 'page_with_a_moving_cookie_not_named');
      await resultPage(command, ACCOUNT, 'page_after_a_moving_cookie_not_named');
      menuOpened(browser, 2, 'name_kept_across_a_cookie_that_moved');
      await resultPage(command, ACCOUNT, 'page_once_the_cookie_settled_not_named');
      menuOpened(browser, 2, 'name_not_kept_once_the_cookie_settled');
    });
  }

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
  // one page to the next, whatever the cookie, and the cookie is never asked for.
  await withReader({ env: VIRTUAL, site: MODERN }, async ({ browser, command }) => {
    const signedInAs = (result, code) => {
      if (result.authenticated !== true || JSON.stringify(result.identities) !== JSON.stringify([ACCOUNT])) fail(code, result);
    };
    for (let page = 1; page <= 3; page++) {
      const opened = await command({ op: 'desktop' });
      signedInAs(opened, `sign_in_page_not_named:${page}`);
      if (opened._pace.clicks !== 2) fail('sign_in_page_did_not_use_the_menu', { page, pace: opened._pace });
      menuOpened(browser, page, `sign_in_menu_count_wrong:${page}`);
      // Looking again at the same page needs no second opening.
      const again = await command({ op: 'probe' });
      signedInAs(again, `sign_in_page_not_named_on_a_second_look:${page}`);
      if (again._pace.clicks !== 0) fail('menu_opened_twice_on_one_page', { page, pace: again._pace });
      menuOpened(browser, page, `sign_in_menu_opened_on_a_second_look:${page}`);
    }
    if (browser.cookieReads !== 0) fail('sign_in_session_asked_for_the_cookie', browser.cookieReads);
    // The first page of a reading that follows in the same browser session reads
    // the name again as well: the name from the sign-in pages went with no cookie.
    await resultPage(command, ACCOUNT, 'first_reading_page_after_sign_in_not_named');
    menuOpened(browser, 4, 'sign_in_name_carried_into_a_reading');
    await resultPage(command, ACCOUNT, 'second_reading_page_after_sign_in_not_named');
    menuOpened(browser, 4, 'reading_name_not_kept_after_sign_in');
  });

  // (e) A page that is not a plain signed-in page drops the name: the next
  // signed-in page opens the menu again, even with the same cookie.
  await withReader({ env: VIRTUAL, site: MODERN }, async ({ browser, command }) => {
    let opened = 0;
    const signedIn = async code => {
      browser.kind = 'signed-in';
      await resultPage(command, ACCOUNT, code);
    };
    await signedIn('page_before_a_check_not_named');
    menuOpened(browser, opened += 1, 'menu_count_before_a_check_wrong');

    // A check.
    browser.kind = 'check';
    const check = await command({ op: 'search', url: SEARCH });
    if (check.auth.challenge !== true || check.auth.authenticated !== false || check.auth.identities.length !== 0 ||
        check.stopReason !== 'authentication_required' || check._pace.clicks !== 0) fail('check_page_wrong', { auth: check.auth, pace: check._pace });
    menuOpened(browser, opened, 'menu_opened_on_a_check');
    await signedIn('page_after_a_check_not_named');
    menuOpened(browser, opened += 1, 'name_kept_across_a_check');

    // A page without the English navigation names nobody.
    browser.kind = 'translated';
    const translated = await resultPage(command, null, 'page_without_english_navigation_named');
    if (translated._pace.clicks !== 0) fail('menu_pressed_without_english_navigation', translated._pace);
    await signedIn('page_after_another_language_not_named');
    menuOpened(browser, opened += 1, 'name_kept_across_another_language');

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
}

process.stdout.write(JSON.stringify({ ok: true }) + '\n');
