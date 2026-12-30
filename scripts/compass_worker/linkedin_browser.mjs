// Fixed read-only LinkedIn DOM transport. No storage or password inspection,
// and no cookie is set, changed, exported or kept. One cookie is looked at:
// LinkedIn's session cookie, only to tell whether the browser is still signed
// in to the same session as when the account name was read (see
// sessionCookie). Its value and its hash stay inside this process. That same
// cookie, and no other, is removed in one case: before a sign-in that has to
// be seen to happen (forgetSession), so that a session left in the profile
// cannot be taken for a new sign-in.
// The signed CDP endpoint arrives on stdin and never appears in logs or argv.
//
// The reader opens job search and job pages only, the way one person browsing
// jobs would: whole pages, no added request headers or injected page scripts,
// real pointer and wheel input, and uneven waits (linkedin_pace.mjs). None of
// that makes it undetectable. LinkedIn's terms forbid automated reading, and it
// can still restrict the account.
//
// It presses and scrolls with the pointer and the wheel only. Where a control
// cannot be reached that way, it does not act and reads less. In a reading it
// looks at the page and at the session cookie before every pointer or wheel
// event and before every page it opens itself (clearToAct). It acts only when
// the page answered, shows no check, and still shows whose session it is: the
// one navigation bar a person can see, its one account button, and the cookie
// the account name was read with. The worker says at the start whose account
// it expects, and a page that names another is never read. Once LinkedIn
// refuses a request, or a page of a reading turns out to be a sign-in page, a
// check or a page that does not show whose account it is, or the page stops
// answering, it does nothing more for the rest of the session: no pointer or
// wheel event and no new page. It never acts after the time the worker gave a
// command. Before the worker ends the session it asks once more whether
// anything of the kind was seen (`acknowledge`), and the reader closes its tab
// and says whether the browser confirmed that and what it saw up to then
// (`close`). A signal (SIGTERM, SIGINT, SIGHUP) tells it to end: it gives up
// at once whatever it is waiting for, does nothing more on the page, still
// answers those two, and closes its own tab if the worker never asks.
import { createHash, randomBytes } from 'node:crypto';
import readline from 'node:readline';
import { between, clickHold, createRng, endOfListDelay, pointerPath, randomSeed, readingPlan,
  settleDelay, summarize, targetPoint, thinkDelay, waitGroups, wheelBurst, whole } from './linkedin_pace.mjs';

let socket, sessionId, targetId;
// The reader's own tab. `tabAsked` is true from the moment the browser is
// asked to open one, whether or not it answered. `tabMarker` is the address it
// was asked to open: a blank page with a random tag that no other tab has, so
// a tab whose creation was never confirmed can still be found in the browser's
// list and closed. `tabNamed` is that tab's id when only the browser's own
// notice named it. `tabDestroyed` is true once the browser said the tab is
// gone, and `tabClosed` once its closing is confirmed.
let tabAsked = false, tabMarker = null, tabNamed = null, tabDestroyed = false, tabClosed = false;
let sequence = 0;
const pending = new Map();
const diagnosticMethods = new Set(['Target.getTargets', 'Target.createTarget',
  'Target.attachToTarget', 'Target.closeTarget', 'Target.setDiscoverTargets', 'Page.enable', 'Page.navigate',
  'Network.enable', 'Network.getCookies', 'Network.deleteCookies', 'Fetch.enable', 'Fetch.failRequest', 'Fetch.continueRequest',
  'Runtime.evaluate',
  'Emulation.setDeviceMetricsOverride', 'Emulation.clearDeviceMetricsOverride',
  'Input.dispatchMouseEvent']);
const blockedTypes = new Set(['Image', 'Media', 'Font']);
const blockingTasks = new Set();
let blockMedia = false;
let blockingFailure = null;
const blockedByType = { Image: 0, Media: 0, Font: 0 };
let staleBlockingRequests = 0;
let recoveredBlockingTimeouts = 0;
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
// The worker starts this process with a fixed environment that carries no
// NODE_ENV, so none of the test settings below can reach a real session.
const testEnvironment = process.env.NODE_ENV === 'test';
const configuredTestTimeout = Number(process.env.COMPASS_TEST_CDP_TIMEOUT_MS);
const testMode = testEnvironment && Number.isSafeInteger(configuredTestTimeout) &&
  configuredTestTimeout >= 10 && configuredTestTimeout <= 1000;
const cdpTimeoutMs = testMode ? configuredTestTimeout : 20000;
const navigateTimeoutMs = testMode ? configuredTestTimeout : 30000;
// ---- How long looking and ending may take, in one place ----------------------
// The worker's side of the ending is in browser.py (ACKNOWLEDGE_SECONDS,
// CLOSE_SECONDS, EXIT_SECONDS). It sends the time for its last question and
// for closing with each of those two commands, waits a little longer than it
// sent, and kills a reader that has not ended after that: 6 + 7 + 4 = 17
// seconds from the first of the two at the most. The numbers below are what
// the reader uses when the worker names none, and each is below the worker's.
//
//   lookMs          one look at the page and at the cookie              4 s
//   lookAgainMs     looking again while the page's state, or whose
//                   session it is, cannot be established                10 s, or six looks; then the
//                                                                       reading stops for good
//   lastQuestionMs  the worker's last question                          4 s (the worker waits 6)
//   closeMs         closing the tab and confirming it, after one last
//                   look of at most a fifth of the time for closing     4 s (5 with the look; the worker waits 7)
//   aloneMs         told to end and asked nothing more                  20 s, then the reader closes its
//                                                                       tab and ends by itself
//
// Told to end (a signal), the reader gives up at once everything it has asked
// of the browser and has not been answered, a page it asked for included, and
// asks nothing more of it except for those two commands. A page it asked for
// would otherwise be waited for up to navigateTimeoutMs.
const lookMs = testMode ? configuredTestTimeout : 4_000;
const lookAgainMs = testMode ? configuredTestTimeout * 3 : 10_000;
const LOOK_TRIES = 6;
const lookPauseMs = testMode ? 5 : 250;
const lastQuestionMs = testMode ? Math.max(250, configuredTestTimeout * 4) : 4_000;
// Closing the reader's tab has its own short time, whatever is left of the
// command that came before it: a command that ran out of time must not leave
// the tab open.
const closeMs = testMode ? Math.max(250, configuredTestTimeout * 4) : 4_000;
const aloneMs = testMode ? Math.max(400, configuredTestTimeout * 8) : 20_000;
// One command may include the time a person spends reading a page, so it gets
// longer than a bare page load. The worker waits a little longer than this.
const operationBudgetMs = testMode ? 250 : 170000;
const commandBudgetMs = testMode ? 500 : 200000;
// Tests fix the random sequence, shrink the waits and point the reader at a
// LinkedIn-shaped test page instead of LinkedIn.
const configuredSeed = Number(process.env.COMPASS_TEST_PACE_SEED);
const rng = createRng(testEnvironment && Number.isSafeInteger(configuredSeed) ? configuredSeed : randomSeed());
const configuredScale = Number(process.env.COMPASS_TEST_PACE_SCALE);
const paceScale = !testEnvironment ? 1
  : process.env.COMPASS_TEST_PACE_SCALE !== undefined && configuredScale >= 0 && configuredScale <= 1 ? configuredScale
  : testMode ? 0 : 1;
const linkedinHost = (() => {
  if (!testEnvironment || !process.env.COMPASS_TEST_LINKEDIN_ORIGIN) return 'www.linkedin.com';
  const origin = new URL(process.env.COMPASS_TEST_LINKEDIN_ORIGIN);
  if (origin.protocol !== 'https:' || /(^|\.)linkedin\.com$/i.test(origin.hostname)) throw new Error('test_origin_invalid');
  return origin.hostname;
})();
// LinkedIn's own hosts: linkedin.com and every name under it. A refusal from
// one of them is LinkedIn refusing the reader. Other hosts a page loads from
// (its content network, advertisers, analytics) say nothing about the account.
const linkedinSite = linkedinHost === 'www.linkedin.com' ? 'linkedin.com' : linkedinHost;
const linkedinOwned = host => host === linkedinSite || host.endsWith('.' + linkedinSite);
// LinkedIn answers a refused or throttled request with one of these.
const REFUSAL_STATUSES = new Set([403, 429, 999]);
// A test may replace the clock with one that moves only when the reader
// waits, so its waits are exact and take no time. A real session always runs
// on real time: the setting is read only inside the test guard above.
const virtualClock = testEnvironment && process.env.COMPASS_TEST_VIRTUAL_CLOCK === '1';
let virtualNow = 1_800_000_000_000;
const now = () => virtualClock ? virtualNow : Date.now();
const sleepers = new Set();
/** Lets time pass. Ends early when LinkedIn refuses a request meanwhile. */
function sleep(ms) {
  if (virtualClock) {
    virtualNow += ms;
    return new Promise(resolve => setImmediate(resolve));
  }
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); sleepers.delete(done); resolve(); };
    const timer = setTimeout(done, ms);
    sleepers.add(done);
  });
}
const WHEEL_NOTCH = 100;
// What the current command did, in numbers only: no page content.
let pace = newPaceLog();
let response = newResponseLog();
// Answers from LinkedIn's own hosts over the whole session, and how many of
// them the worker has been told about. Each answer to the worker carries what
// arrived since the one before, so none is lost between two commands.
// Evidence accumulates until the tab is gone. The counters sent with an
// answer are deltas, but a stop never depends on which answer carried them.
const readingEvidence = { refused: 0, serverErrors: 0, slow: 0, signIn: null, unknown: false, refusalAuth: null };
const backoff = () => readingEvidence.serverErrors >= 2 ? 'errors' : readingEvidence.slow >= 2 ? 'slow' : null;
const told = { refused: 0, serverErrors: 0 };
let pointer = null;
let viewport = null;
// The longest a job may stay on screen in the current command; the worker
// lowers it when little of the sitting is left.
let readBudgetMs = 150_000;
// Attempts in a row to open a job from the result list that did not show it.
let listFailures = 0;
// A sign-in session: the account name read from the account menu, the page it
// was read on and a one-way hash of the browser's LinkedIn session cookie as
// it was then. The name is used again only on that page and while that cookie
// is unchanged, which is checked before every use. The hash is compared here
// and goes nowhere else.
let knownAccount = null;
// The sign-in diagnostic of the current desktop check (null outside one):
// what happened when the account menu was opened. The diagnostic opens the
// menu itself at most once a session, only where the reader did not, and
// keeps what it found for the session's later checks.
let diagnosis = null;
let menuDiagnosed = false;
let lastMenu = null;
const NOT_REACHED = 'not_reached';
// A reading: the account name and that hash as they were when the name was
// read. From then on the reader acts only while the browser's cookie is that
// one; another cookie, or none, ends the reading.
let held = null;
// Bind the first page and the account menu to the session present before
// the first navigation, even before the account name is known.
let pendingSession = null;
// Whose account the worker expects, folded for comparison; null when it named
// none (a sign-in session). A reading does not start without it.
let expectedAccount = null;
const documentResponses = new Map();
// True once this session reads job pages. A sign-in session never does: the
// owner drives that page herself.
let reading = false;
// The page's own frame, so a change of address inside an embedded frame is
// not taken for the page's.
let mainFrameId = null;
// True once this session has asked the browser for a page.
let pageOpened = false;
// Whether the current command's deadline is the time the worker gave it.
let budgetBound = false;

// True once the reader was told to end by a signal: from the worker, which
// stopped waiting for a command, or from whatever stopped the worker and
// everything it started. The command that is running stops where it is, and
// nothing more is opened, pressed or scrolled in this session. The worker's
// last question and its request to close the tab are still answered. It is
// never cleared.
let ending = false;
// True while the worker's last question, or its request to close the tab, is
// being answered: the only things still done once the reader is ending.
let lastWords = false;

// One gate for all input, navigation and returning results.
const stopped = () => reading && Boolean(readingEvidence.signIn || readingEvidence.refused || readingEvidence.unknown || backoff());

function guard() {
  if (ending && !lastWords) throw new Error('reader_ending');
  if (stopped()) throw new Error('linkedin_stopped');
}

/**
 * Ends at once whatever the reader is in the middle of: a wait, and anything
 * it has asked of the page and not yet been answered, a page it asked for
 * included (a page that is being replaced may never answer, and a browser may
 * never say that a page arrived). Told to end, it gives up everything else it
 * asked of the browser as well. Only an answer the browser is owed for a
 * request it paused is still sent. Nothing new is asked afterwards (guard).
 */
function stopNow(code = 'linkedin_stopped') {
  for (const done of [...sleepers]) done();
  if (!reading && !ending) return;
  for (const [id, request] of [...pending]) {
    if (request.owed || !(ending || request.onPage)) continue;
    pending.delete(id);
    clearTimeout(request.timer);
    const error = new Error(code);
    error.cdpMethod = request.method;
    request.reject(error);
  }
}

function noteRefusal() {
  if (++readingEvidence.refused === 1) stopNow();
}

function noteSignInStop({ auth = null, pathname = null, check = true, kind = null } = {}) {
  if (!reading) return;
  const path = pathname ?? auth?.pathname;
  const plainLogin = /^\/(?:login|signup|authwall|uas\/login|m\/login)(?:\/|$)/i.test(path ?? '') &&
    !/checkpoint|challenge|captcha|verif/i.test(path);
  const word = kind ?? (check && (!plainLogin || auth?.restricted || /verif|captcha|challenge/i.test(auth?.title ?? ''))
    ? 'challenge' : 'signed_out');
  // A check or another account outranks a plain sign-out, even at close.
  const rank = word === 'signed_out' ? 3 : 4;
  if (rank <= (readingEvidence.signIn?.rank ?? 0)) return;
  readingEvidence.signIn = { auth, pathname: path, kind: word, rank };
  stopNow();
}

function noteUnknownStop() {
  if (!reading || readingEvidence.unknown) return;
  readingEvidence.unknown = true;
  stopNow();
}

// Words in an address that mean LinkedIn wants a sign-in or a check. The page
// itself is judged by the same words (PAGE_CHECK).
const CHECK_PATH = /checkpoint|challenge|authwall|login|signup/;

/**
 * The browser says the page's address changed, at any time: while a command
 * runs or between two commands. In a reading, an address that asks for a
 * sign-in or a check stops the reader for the rest of the session.
 */
function observeNavigation(method, params) {
  const frame = method === 'Page.frameNavigated' ? params?.frame : { id: params?.frameId, url: params?.url };
  if (!frame || typeof frame.id !== 'string' || typeof frame.url !== 'string') return;
  if (method === 'Page.frameNavigated') {
    if (frame.parentId) return;
    mainFrameId = frame.id;
  } else if (frame.id !== mainFrameId) return;
  let pathname;
  try { pathname = new URL(frame.url).pathname; } catch { return; }
  if (CHECK_PATH.test(pathname)) noteSignInStop({ pathname });
}

const outOfTime = () => Object.assign(new Error(budgetBound ? 'time_budget' : 'browser_timeout'), { outOfTime: true });

function newPaceLog() {
  // scriptClicks and scriptScrolls stay 0: nothing is pressed or scrolled by
  // script. They remain in the record so its shape does not change.
  // accountMenus counts how often the account menu was opened to read the
  // account name: once in a reading when the session cookie can be read and
  // stays the same, at every look at a page when it cannot be read. The
  // record shows which it was.
  return { waits: [], wheelNotches: 0, wheelBackNotches: 0, pointerMoves: 0, clicks: 0, scriptClicks: 0, scriptScrolls: 0,
    accountMenus: 0 };
}

function newResponseLog() {
  return { status: null, commitMs: null, complete: null };
}

/**
 * How LinkedIn answered, for the worker: the page of this command, and how
 * many refusals and server errors arrived since the answer before this one,
 * while a command ran or between two. Once a refusal is known every answer
 * says so. Taking the snapshot marks those as told.
 */
function responseSnapshot() {
  const snapshot = { ...response, refused: Math.max(readingEvidence.refused ? 1 : 0, readingEvidence.refused - told.refused),
    serverErrors: readingEvidence.serverErrors - told.serverErrors };
  told.refused = readingEvidence.refused;
  told.serverErrors = readingEvidence.serverErrors;
  return snapshot;
}

function paceSnapshot() {
  return { waits: summarize(pace.waits), waitGroups: waitGroups(pace.waits),
    wheelNotches: pace.wheelNotches, wheelBackNotches: pace.wheelBackNotches,
    pointerMoves: pace.pointerMoves, clicks: pace.clicks, scriptClicks: pace.scriptClicks,
    scriptScrolls: pace.scriptScrolls, accountMenus: pace.accountMenus };
}

/** Waits like a person would. Every wait in the reader goes through here. */
async function pause(ms) {
  await wait(ms * paceScale);
}

/**
 * A wait that tests cannot shrink: the page needs this long whatever the pace.
 * No wait outlasts the command's deadline, and none goes on after a refusal.
 */
async function wait(ms) {
  guard();
  const waited = Math.max(0, Math.round(ms));
  const left = operationDeadline - now();
  if (waited >= left) {
    if (left > 0) {
      pace.waits.push(Math.round(left));
      await sleep(left);
    }
    guard();
    throw outOfTime();
  }
  pace.waits.push(waited);
  if (waited > 0) await sleep(waited);
  guard();
}

// The browser glides to its new position for a moment after the wheel turns.
let lastWheelAt = 0;
async function afterWheelGlide() {
  if (testMode || virtualClock) return;
  const left = lastWheelAt + 190 - now();
  if (left > 0) await wait(left);
}

/**
 * Looks at uneven intervals until `ready` says yes or patience runs out. The
 * page gets at least a second and a half whatever the pace, so a test that
 * shrinks the waits still gives the browser time to show the page.
 */
async function until(ready, patienceMs) {
  const deadline = now() + (testMode ? 0 : Math.max(1_500, patienceMs * paceScale));
  for (;;) {
    if (await ready()) return true;
    if (now() >= deadline || now() >= operationDeadline - 5_000) return false;
    await wait(testMode ? 0 : Math.max(40, between(rng, 420, 900) * paceScale));
  }
}

/**
 * Looks at a control until two looks in a row find it in the same place, so
 * the pointer is never aimed at something that is still moving.
 */
async function settledRect(read) {
  let prior = await read();
  for (let look = 0; look < 8 && prior && !testMode; look++) {
    await wait(between(rng, 110, 190));
    const next = await read();
    if (!next || (Math.abs(next.x - prior.x) < 1 && Math.abs(next.y - prior.y) < 1)) return next;
    prior = next;
  }
  return prior;
}
let operationDeadline = Number.POSITIVE_INFINITY;
let commandDeadline = Number.POSITIVE_INFINITY;

async function cdp(method, params = {}, page = true, blockingTask = false, patienceMs = null) {
  return await new Promise((resolve, reject) => {
    // Told to end: nothing more is asked of the browser, except for the
    // worker's last question and for closing the tab.
    if (ending && !lastWords && !blockingTask) {
      const error = new Error('reader_ending');
      error.cdpMethod = method;
      reject(error);
      return;
    }
    const methodTimeout = patienceMs ?? (method === 'Page.navigate' ? navigateTimeoutMs : cdpTimeoutMs);
    const deadline = blockingTask ? commandDeadline : operationDeadline;
    const left = deadline - now();
    // Nothing is asked of the browser once the command's time is up.
    if (left <= 0) {
      const error = outOfTime();
      error.cdpMethod = method;
      reject(error);
      return;
    }
    const id = ++sequence;
    const timeoutMs = Math.max(1, Math.min(methodTimeout, left));
    const timer = setTimeout(() => {
      pending.delete(id);
      // Cut short by the time the worker gave the command, not by the browser.
      const error = timeoutMs < methodTimeout ? outOfTime() : new Error('browser_timeout');
      error.cdpMethod = method;
      reject(error);
    }, timeoutMs);
    // A look at the page, an event sent to it or a page that was asked for can
    // be given up when the reading stops. An answer the browser is owed for a
    // request it paused cannot.
    pending.set(id, { resolve, reject, timer, method, onPage: page && !blockingTask, owed: blockingTask });
    try {
      socket.send(JSON.stringify({ id, method, params, ...(page && sessionId ? { sessionId } : {}) }));
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      error.cdpMethod = method;
      reject(error);
    }
  });
}

function staleInterception(error) {
  return error?.cdpCode === -32602 && error?.cdpMessage === 'Invalid InterceptionId.';
}

function rememberBlockingFailure(error) {
  if (blockingFailure) return;
  const cdpCode = Number.isSafeInteger(error?.cdpCode) &&
    error.cdpCode >= -(2 ** 31) && error.cdpCode < 2 ** 31 ? error.cdpCode : null;
  const method = ['Fetch.failRequest', 'Fetch.continueRequest'].includes(error?.cdpMethod) ?
    error.cdpMethod : null;
  const category = cdpCode !== null ? 'cdp_error' :
    error?.message === 'browser_timeout' ? 'timeout' :
    error?.message === 'browser_closed' ? 'connection_closed' : 'transport_error';
  blockingFailure = { category, cdpCode, method };
}

function handlePausedRequest(message) {
  const { requestId, resourceType } = message.params || {};
  if (typeof requestId !== 'string') return;
  const task = (async () => {
    try {
      if (blockedTypes.has(resourceType)) {
        try {
          await cdp('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, true, true);
          blockedByType[resourceType] += 1;
        } catch (error) {
          // A page can cancel a resource after requestPaused but before this
          // response reaches Chromium. The request no longer needs handling.
          if (staleInterception(error)) {
            staleBlockingRequests += 1;
            return;
          }
          if (error?.message !== 'browser_timeout') throw error;
          // A timeout leaves the first command's outcome unknown. Retrying the
          // same block once either confirms it now succeeded or gets the exact
          // stale-ID response proving Chromium already resolved the request.
          try {
            await cdp('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, true, true);
            recoveredBlockingTimeouts += 1;
            blockedByType[resourceType] += 1;
          } catch (retryError) {
            if (!staleInterception(retryError)) throw retryError;
            recoveredBlockingTimeouts += 1;
            staleBlockingRequests += 1;
          }
        }
      } else {
        await cdp('Fetch.continueRequest', { requestId }, true, true);
      }
    } catch (error) {
      rememberBlockingFailure(error);
      // Never continue a resource that the blocking policy required us to stop.
      if (!blockedTypes.has(resourceType)) {
        await cdp('Fetch.continueRequest', { requestId }, true, true).catch(() => {});
      }
    }
  })();
  blockingTasks.add(task);
  task.finally(() => blockingTasks.delete(task));
}

async function blockingSnapshot() {
  while (blockingTasks.size) await Promise.allSettled([...blockingTasks]);
  if (blockingFailure) {
    const error = new Error('resource_blocking_failed');
    error.blockingFailure = blockingFailure;
    throw error;
  }
  return {
    enabled: true,
    total: blockedByType.Image + blockedByType.Media + blockedByType.Font,
    byType: { ...blockedByType },
    staleRequests: staleBlockingRequests,
    recoveredTimeouts: recoveredBlockingTimeouts,
  };
}

async function connect(endpoint, dedicatedProfile = false, shouldBlockMedia = false) {
  const url = new URL(endpoint);
  if (['http:', 'https:'].includes(url.protocol)) {
    url.pathname = url.pathname.replace(/\/$/, '') + '/json/version';
    const response = await fetch(url, { signal: AbortSignal.timeout(20000), redirect: 'error' });
    if (!response.ok) throw new Error('browser_discovery_failed');
    endpoint = (await response.json()).webSocketDebuggerUrl;
  }
  socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('browser_connect_timeout')), 20000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('browser_connect_failed')); }, { once: true });
  });
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    // The browser's own notices about its tabs: the reader's tab was made (its
    // answer to the request may never come), or it is gone.
    if (message.method === 'Target.targetCreated' && !message.sessionId) {
      const info = message.params?.targetInfo;
      if (tabMarker && info?.url === tabMarker && typeof info.targetId === 'string') tabNamed = info.targetId;
      return;
    }
    if (message.method === 'Target.targetDestroyed' && !message.sessionId) {
      const gone = message.params?.targetId;
      if (typeof gone === 'string' && (gone === targetId || gone === tabNamed)) tabDestroyed = true;
      return;
    }
    if (message.method === 'Fetch.requestPaused' && message.sessionId === sessionId) {
      handlePausedRequest(message);
      return;
    }
    if (message.method === 'Network.responseReceived' && message.sessionId === sessionId) {
      observeResponse(message.params);
      return;
    }
    if ((message.method === 'Page.frameNavigated' || message.method === 'Page.navigatedWithinDocument') &&
        message.sessionId === sessionId) {
      observeNavigation(message.method, message.params);
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id); clearTimeout(request.timer);
    if (message.error) {
      const error = new Error('browser_command_failed');
      error.cdpCode = message.error.code;
      error.cdpMessage = message.error.message;
      error.cdpMethod = request.method;
      request.reject(error);
    }
    else request.resolve(message.result);
  });
  socket.addEventListener('close', () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      const error = new Error('browser_closed');
      error.cdpMethod = request.method;
      request.reject(error);
    }
    pending.clear();
  });
  // The browser tells the reader when a tab is made or destroyed. A browser
  // that refuses this is used without it: its list of tabs still says whether
  // the reader's tab is gone.
  await cdp('Target.setDiscoverTargets', { discover: true }, false).catch(error => {
    if (error.message !== 'browser_command_failed') throw error;
  });
  let reusedStartupTarget = false;
  if (dedicatedProfile) {
    const { targetInfos } = await cdp('Target.getTargets', {}, false);
    const startupTargets = targetInfos.filter(target =>
      target.type === 'page' && target.url === 'about:blank');
    if (startupTargets.length === 1) {
      targetId = startupTargets[0].targetId;
      reusedStartupTarget = true;
    }
  }
  blockMedia = shouldBlockMedia === true;
  await openOwnTab();
  return { connected: true, reusedStartupTarget, mediaBlocking: blockMedia };
}

/** Makes the reader's own tab, unless it reuses the browser's first one, and attaches to it. */
async function openOwnTab() {
  if (!targetId) {
    // A blank page, like any new tab. The tag after it is seen by nothing but
    // this browser's own list of tabs.
    tabMarker = 'about:blank#' + randomBytes(8).toString('hex');
    tabAsked = true;
    try {
      ({ targetId } = await cdp('Target.createTarget', { url: tabMarker }, false));
    } catch (error) {
      // The browser said no: there is no tab. Any other failure (no answer, a
      // lost connection) leaves a tab the reader may have and cannot name yet.
      if (error.message === 'browser_command_failed') tabAsked = false;
      throw error;
    }
    if (typeof targetId !== 'string' || !targetId) {
      targetId = undefined;
      throw new Error('browser_command_failed');
    }
  }
  ({ sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true }, false));
  await cdp('Page.enable');
  // Read-only: response codes show when LinkedIn refuses or slows down. No
  // header is added and no language or locale is forced; the hosted browser
  // sets both to match the connection's country.
  await cdp('Network.enable');
  if (blockMedia) {
    await cdp('Fetch.enable', {
      patterns: [...blockedTypes].map(resourceType => ({
        urlPattern: '*', resourceType, requestStage: 'Request',
      })),
    });
  }
}

/**
 * A sign-in whose LinkedIn tab was closed in the live view while the browser
 * is still there: LinkedIn's sign-in page opens again in a new tab of the
 * reader's own, which the live view then shows. Nothing is done while the tab
 * is still in the browser's own list. Never in a reading.
 *
 * A tab asked for earlier whose answer never came may exist: it is found by
 * the address only it was opened with, or the browser's notice, and used
 * instead of a second one. While it cannot be found, no other tab is asked
 * for, and closing the session still looks for it. At most
 * `MAX_TAB_REQUESTS` new tabs are asked for in one session, each counted
 * before it is asked for, whether or not the browser answers.
 */
const MAX_TAB_REQUESTS = 3;
let tabRequests = 0;
async function reopenSignInTab() {
  let reuse = null;
  if (!tabDestroyed) {
    const { targetInfos } = await cdp('Target.getTargets', {}, false);
    if (!Array.isArray(targetInfos)) throw new Error('browser_command_failed');
    if (targetId) {
      if (targetInfos.some(target => target?.targetId === targetId)) {
        if (sessionId) return { reopened: false };
        // The tab is there, but the reader is not attached to it.
        reuse = targetId;
      }
    } else if (tabAsked) {
      reuse = tabNamed ?? targetInfos.find(target => target?.url === tabMarker)?.targetId ?? null;
      if (!reuse) throw new Error('browser_command_failed');
    }
  }
  if (!reuse && tabRequests >= MAX_TAB_REQUESTS) throw new Error('browser_command_failed');
  sessionId = undefined;
  tabClosed = false;
  knownAccount = null;
  if (reuse) targetId = reuse;
  else {
    tabRequests += 1;
    targetId = undefined;
    tabNamed = null;
    tabDestroyed = false;
  }
  await openOwnTab();
  await navigate('https://' + linkedinHost + '/login');
  return { reopened: true };
}

function observeResponse(params) {
  const status = params?.response?.status;
  if (!Number.isInteger(status)) return;
  let host = '';
  try { host = new URL(params.response.url).hostname.toLowerCase(); } catch {}
  const document = params.type === 'Document' && typeof params.loaderId === 'string';
  if (document) {
    if (documentResponses.size > 50) documentResponses.clear();
    documentResponses.set(params.loaderId, status);
  }
  // A refusal from one of LinkedIn's own hosts, on a page or on anything a
  // page asks for, at any time: remembered for the rest of the session. A
  // refusal from any other host is not LinkedIn refusing the reader.
  if (!linkedinOwned(host)) return;
  if (REFUSAL_STATUSES.has(status)) noteRefusal();
  // A server error from LinkedIn, on a page or on anything a page asks for,
  // while a command runs or between two: every one is counted, over the whole
  // session, and none is stored.
  else if (status >= 500 && ++readingEvidence.serverErrors === 2) stopNow();
}

async function evaluate(expression, patienceMs = null) {
  // Only a test names another host; a real session reads the expression as written.
  const source = linkedinHost === 'www.linkedin.com' ? expression : expression.replaceAll('www.linkedin.com', linkedinHost);
  const value = await cdp('Runtime.evaluate', { expression: source, returnByValue: true, awaitPromise: true },
    true, false, patienceMs);
  if (value.exceptionDetails) throw new Error('browser_dom_changed');
  return value.result.value;
}

async function measureViewport() {
  const size = await evaluate('({width: window.innerWidth, height: window.innerHeight})');
  viewport = Number.isFinite(size?.width) && Number.isFinite(size?.height) && size.width > 200 && size.height > 200
    ? { width: Math.floor(size.width), height: Math.floor(size.height) } : { width: 1280, height: 720 };
  return viewport;
}

/** True for a question the browser refused, failed or did not answer in the time it had: nothing was learned. */
const unanswered = error => error?.message === 'browser_command_failed' || error?.message === 'browser_dom_changed' ||
  (error?.message === 'browser_timeout' && !error.outOfTime);

/** An account name as it is compared: one space between words, and no difference between capitals and small letters. */
const fold = name => name.split(/\s+/).filter(Boolean).join(' ').toUpperCase().toLowerCase();
const sameAccount = (left, right) => left.length === 1 && right.length === 1 && fold(left[0]) === fold(right[0]);

/**
 * One look at the page and at the session cookie, asked together so that it
 * costs one exchange with the browser. Nothing is touched and nothing is sent
 * to LinkedIn. `page` is null when the page did not answer or what it said
 * cannot be read; `cookie.answered` is false when the browser did not say what
 * the cookie is. Neither is ever taken for "nothing wrong".
 */
async function lookOnce(expression = LOOK, patienceMs = lookMs) {
  const patience = Math.max(1, Math.min(lookMs, patienceMs));
  const [page, cookie] = await Promise.allSettled([evaluate(expression, patience), sessionCookie(patience)]);
  // A successful half still counts if the other half timed out, was
  // interrupted by a refusal or signal, or failed at the transport.
  const value = page.status === 'fulfilled' ? page.value : null;
  const session = cookie.status === 'fulfilled' ? cookie.value : { answered: false, mark: null };
  observeLook(value, session);
  for (const answer of [page, cookie]) {
    // Out of time, told to end, stopped by an answer that arrived meanwhile,
    // or the browser is gone: that is what happened, not an unanswered look.
    if (answer.status === 'rejected' && !unanswered(answer.reason)) throw answer.reason;
  }
  const readable = Boolean(value) && typeof value === 'object' && typeof value.signInCheck === 'boolean' &&
    typeof value.shell === 'boolean' && Array.isArray(value.names) && value.names.every(name => typeof name === 'string');
  return { page: readable ? value : null, cookie: session };
}

function observeLook(page, cookie) {
  if (!reading) return;
  if (page?.signInCheck === true || page?.challenge === true) {
    noteSignInStop({ auth: page.authenticated === undefined ? null : authEvidence(page), pathname: page.pathname,
      kind: page.restricted ? 'challenge' : null });
  }
  const names = page?.names ?? page?.identities;
  if (Array.isArray(names) && names.every(name => typeof name === 'string') && names.length &&
      (names.length !== 1 || fold(names[0]) !== expectedAccount)) noteSessionLost({ ...page, names });
  const session = held?.session ?? pendingSession;
  if (cookie?.answered && (cookie.mark === null || (session !== null && session !== cookie.mark))) noteSessionLost(null);
}

/**
 * The browser is no longer in the session the account name was read in: its
 * cookie is another one or gone, or the page names another account. The
 * reading ends at once, as "another account" when the page names one and as
 * "signed out" otherwise.
 */
function noteSessionLost(page) {
  const names = page?.names ?? [];
  const other = names.length === 1 &&
    (held ? !sameAccount(names, held.names) : expectedAccount !== null && fold(names[0]) !== expectedAccount);
  noteSignInStop({ check: false, kind: other ? 'different_account' : 'signed_out',
    auth: { authenticated: other, challenge: false, identities: other ? names : [], linkedin: true,
      ...(typeof page?.pathname === 'string' ? { pathname: page.pathname } : {}) } });
}

/**
 * Before the reader sends anything to a page of a reading, a pointer or wheel
 * event or the address of another page: one look that was answered, shows no
 * check, and still shows whose session this is. That means the one navigation
 * bar a person can see with its one account button (PAGE_CHECK), and the
 * session cookie the account name was read with.
 *
 * A check ends the reading. So does a cookie that is another one or gone, or
 * another account's name on the page: at once. While the page or the browser
 * does not answer, or the bar is not there, nothing is sent and the reader
 * looks again, for lookAgainMs or LOOK_TRIES looks. Then the reading ends for
 * good: as a page that does not show whose account it is when the looks were
 * answered, and as a page the reader cannot make out when they were not.
 * Looking sends nothing to LinkedIn.
 *
 * `forPage` is the look before the reader opens another page. Once a name
 * was read it asks for exactly the same. Before any name was read (the page
 * before this one failed to load, say) there is no session to compare with:
 * the page must have answered and show no check, and the browser must hold a
 * session cookie; the page that is opened next has to show whose it is before
 * anything on it is touched. An event is never sent in that state.
 */
async function clearToAct({ forPage = false } = {}) {
  if (!reading) return;
  const until = now() + lookAgainMs;
  for (let tries = 1; ; tries++) {
    guard();
    if (!pageOpened) {
      // The first navigation is the first exposure. Inspect the browser
      // before sending it there, and bind even the first page to this cookie.
      if (!forPage) throw new Error('page_not_open');
      const cookie = await sessionCookie(lookMs);
      observeLook(null, cookie);
      guard();
      if (cookie.answered) {
        pendingSession = cookie.mark;
        return;
      }
      if (tries >= LOOK_TRIES || now() >= until) {
        noteUnknownStop();
        guard();
      }
      await sleep(lookPauseMs);
      continue;
    }
    const { page, cookie } = await lookOnce();
    guard();
    const session = held?.session ?? pendingSession;
    const answered = Boolean(page) && cookie.answered;
    if (answered && (session !== null ? page.shell : forPage)) {
      if (session === null) pendingSession = cookie.mark;
      return;
    }
    if (tries >= LOOK_TRIES || now() >= until) {
      if (answered) {
        noteSignInStop({ check: false, kind: 'signed_out', auth: { authenticated: false, challenge: false,
          identities: [], linkedin: true, ...(typeof page.pathname === 'string' ? { pathname: page.pathname } : {}) } });
      } else noteUnknownStop();
      guard();
    }
    await sleep(lookPauseMs);
  }
}

/**
 * A sign-in session is the owner's page, and the reader presses one thing on
 * it: the account button. It sends no pointer event while the page shows a
 * check, is not LinkedIn's own page (it may have gone elsewhere since the
 * control was found) or does not answer. A release always follows a press
 * already sent.
 */
async function clearForSignIn() {
  if (!pageOpened) return;
  let page = null;
  try {
    page = await evaluate(LOOK, lookMs);
  } catch (error) {
    if (!unanswered(error)) throw error;
  }
  if (!page || typeof page.signInCheck !== 'boolean' || page.signInCheck || page.linkedin !== true) {
    throw new Error('pointer_withheld');
  }
}

/**
 * One pointer or wheel event. The page and the session are looked at just
 * before each one (clearToAct), so once the page has turned into a sign-in
 * page or a check, has stopped answering or no longer shows whose session it
 * is, at most the event that was already on its way is sent and none after it.
 * In a sign-in session a press is never left without its release.
 *
 * `onTarget`, given for a press, judges once more what is under the pointer
 * after that look, the last wait before the event: the page can move while it
 * is looked at. When the intended control is no longer there, nothing is sent
 * and the answer is false.
 */
async function mouse(type, point, extra = {}, onTarget = null) {
  guard();
  if (reading) await clearToAct();
  else if (type !== 'mouseReleased') await clearForSignIn();
  guard();
  if (onTarget && !(await onTarget(point))) return false;
  guard();
  await cdp('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'none', buttons: 0,
    pointerType: 'mouse', ...extra });
  return true;
}

/** Moves the pointer along a curved path in uneven steps, like a hand on a mouse. */
async function movePointer(to) {
  await measureViewport();
  if (!pointer) {
    pointer = { x: whole(rng, 60, viewport.width - 60), y: whole(rng, 60, viewport.height - 60) };
    await mouse('mouseMoved', pointer);
  }
  for (const step of pointerPath(rng, pointer, to, viewport)) {
    await pause(step.waitMs);
    await mouse('mouseMoved', step);
    pointer = { x: step.x, y: step.y };
    pace.pointerMoves += 1;
  }
}

/**
 * Moves to a point and clicks it. `onTarget` looks again once the pointer has
 * arrived and must confirm that the intended control is what is under it;
 * otherwise nothing is pressed. The reader only ever clicks three things: the
 * account button, a job's title in the result list and "show more" in a job
 * description. It must never land on anything else, such as Apply or Save.
 * The look before the press can take a while, so the control is judged again
 * after it, just before the press is sent (see `mouse`).
 */
async function clickAt(point, onTarget) {
  await movePointer(point);
  await pause(thinkDelay(rng) * 0.45);
  if (!(await onTarget(pointer))) return false;
  if (!(await mouse('mousePressed', pointer, { button: 'left', buttons: 1, clickCount: 1 }, onTarget))) return false;
  await pause(clickHold(rng));
  await mouse('mouseReleased', pointer, { button: 'left', buttons: 0, clickCount: 1 });
  pace.clicks += 1;
  return true;
}

/** Turns the wheel a few notches where the pointer is. Negative goes back up. */
async function turnWheel(burst) {
  const direction = burst.notches < 0 ? -1 : 1;
  const count = Math.abs(burst.notches);
  for (let index = 0; index < count; index++) {
    if (index > 0) await pause(burst.gaps[index - 1] ?? 60);
    await mouse('mouseWheel', pointer, { deltaX: 0, deltaY: direction * WHEEL_NOTCH });
    lastWheelAt = now();
  }
  if (direction < 0) pace.wheelBackNotches += count; else pace.wheelNotches += count;
}

/** Puts the pointer somewhere inside a rectangle, unless it is already there (or `elsewhere` asks for a new spot). */
async function pointerInto(rect, elsewhere = false) {
  const inside = pointer && pointer.x > rect.x + 4 && pointer.x < rect.x + rect.width - 4 &&
    pointer.y > rect.y + 4 && pointer.y < rect.y + rect.height - 4;
  if (!inside || elsewhere) {
    await movePointer({
      x: Math.round(between(rng, rect.x + rect.width * 0.2, rect.x + rect.width * 0.8)),
      y: Math.round(between(rng, rect.y + rect.height * 0.25, rect.y + rect.height * 0.75)),
    });
  }
}

async function navigate(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.hostname !== linkedinHost || url.username || url.password ||
      !/^\/(login(?:\/en-us)?\/?|jobs(?:\/search\/?|\/view\/\d{6,40}\/?|\/?)?)$/.test(url.pathname)) {
    throw new Error('unapproved_browser_url');
  }
  // Never after a refusal or sign-in trouble, whatever asked for the page, and
  // never away from a page of a reading that the reader has not just looked
  // at: a check that appeared meanwhile is caught here, before it is left.
  guard();
  await clearToAct({ forPage: true });
  guard();
  documentResponses.clear();
  const started = now();
  pageOpened = true;
  let result;
  try {
    result = await cdp('Page.navigate', { url: url.href });
  } catch (error) {
    // The wait for the page was given up, because it was refused or the
    // reader was told to end. How the page itself was answered, when the
    // browser already said, is still what the worker is told.
    const status = documentResponses.values().next().value ?? null;
    if (status !== null) response = { ...response, status, commitMs: now() - started };
    throw error;
  }
  if (typeof result.frameId === 'string') mainFrameId = result.frameId;
  if (result.errorText) throw new Error('browser_navigation_failed');
  // The page itself was refused, wherever the address ended up: looked at as
  // soon as the page arrives, before anything is done on it, and once more
  // when it has loaded in case the browser reported the answer late.
  const pageAnswer = () => {
    const status = documentResponses.get(result.loaderId) ?? null;
    response = { ...response, status };
    if (REFUSAL_STATUSES.has(status) && !readingEvidence.refused) noteRefusal();
    guard();
  };
  response = { ...response, commitMs: now() - started };
  pageAnswer();
  const slow = response.commitMs > 12_000;
  if (reading && slow && ++readingEvidence.slow === 2) guard();
  response = { ...response, complete: await pageLoaded() };
  pageAnswer();
  if (reading && !slow && !response.complete && ++readingEvidence.slow === 2) guard();
}

/** Waits for the page to finish loading, looking at uneven intervals. */
async function pageLoaded() {
  await pause(settleDelay(rng));
  return await until(async () => await evaluate('document.readyState === "complete"').catch(() => false), 7_000);
}

function explicitZeroResult(auth, requestedPage, footer, verification = {}) {
  return {auth, items: [], exhausted: true, stopReason: null,
    nextPage: requestedPage + 1, footer, fullyLoaded: true,
    verification: {requestedPage, stableAtEndObservations: 0, unidentifiedCards: 0,
      missingTitleCount: 0, resultBoundaryKnown: true,
      recommendationCardsExcluded: 0, visibleZeroStates: 1, ...verification}};
}

// What a page shows about the session: whether it asks for a sign-in or a
// check, and whose account it is. One definition, used by the full look at a
// page (AUTH), by the look before every pointer or wheel event (LOOK) and to
// find the account button (meButton).
const PAGE_CHECK = String.raw`(() => {
  const path = location.pathname;
  const linkedin = location.protocol === 'https:' && location.hostname === 'www.linkedin.com';
  const visible = element => Boolean(element.getClientRects().length) &&
    getComputedStyle(element).visibility !== 'hidden' &&
    element.getBoundingClientRect().width > 1 && element.getBoundingClientRect().height > 1;
  // Evidence of whose session this is counts only where a person could see
  // it: not in an element that is hidden or transparent, or inside one.
  const shown = element => visible(element) && (typeof element.checkVisibility !== 'function' ||
    element.checkVisibility({checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true,
      visibilityProperty: true}));
  // A label as a person reads it: a count badge ("3", "99+") before or after
  // it and a trailing menu mark are not part of it.
  const clean = text => text.trim().replace(/^\d+\+?\s+/, '').replace(/\s+\d+\+?$/, '')
    .replace(/[^\p{L}\p{N}]+$/u, '').trim();
  const label = element => (element.innerText || '').trim();
  // The account button's own label: its first line, cleaned.
  const meLabel = element => clean(label(element).split(/\n+/).map(line => line.trim()).find(Boolean) || '') === 'Me';
  // The reader knows LinkedIn's English labels only. A navigation counts as a
  // signed-in one when it shows the account button "Me" and at least four of
  // LinkedIn's five destinations in English: Home, My Network (now
  // "Network"), Jobs, Messaging and Notifications. One renamed label does
  // not stop it; a page in another language shows at most one of these
  // words, and is not read: the reader could not tell a check from a job there.
  const DESTINATIONS = [['Home'], ['My Network', 'Network'], ['Jobs'], ['Messaging'], ['Notifications']];
  // What a person can press in the navigation: links, buttons, and elements
  // the page marks as buttons. LinkedIn's "Me" is one of those, a
  // div with role="button" (the sign-in diagnostic on 29 December 2026).
  const PRESSABLE = 'a, button, [role="button"]';
  const english = scope => {
    const labels = new Set([...scope.querySelectorAll(PRESSABLE)]
      .filter(shown)
      .flatMap(element => [(element.getAttribute('aria-label') || '').split(',')[0],
        ...(element.innerText || '').split(/\n+/).map(line => line.split(',')[0])])
      .map(clean)
      .filter(Boolean));
    return labels.has('Me') && DESTINATIONS.filter(names => names.some(name => labels.has(name))).length >= 4;
  };
  // LinkedIn's navigation, in its older and its newer layout: every bar a
  // person can see, counted once (the older layout puts one inside another).
  // A bar is judged with the page header around it, because LinkedIn now
  // sets "Me" apart from the destinations; bars in one header are one
  // navigation. Exactly one English navigation is evidence; two are not "one".
  const bars = [...document.querySelectorAll('.global-nav, nav[aria-label="Primary Navigation"], header nav')]
    .filter(shown);
  const scopes = [...new Set(bars.filter(bar => !bars.some(other => other !== bar && other.contains(bar)))
    .map(bar => bar.closest('header') ?? bar))];
  const navs = scopes.filter(scope => !scopes.some(other => other !== scope && other.contains(scope))).filter(english);
  const nav = navs.length === 1 ? navs[0] : null;
  // The account button: the older layout marks it, the newer one labels it
  // "Me" (a button, or an element marked as one). Exactly one that a person
  // can see; two are not "one".
  const controls = nav ? [...nav.querySelectorAll('.global-nav__me, button, [role="button"]')]
    .filter(element => shown(element) && (element.matches('.global-nav__me') || meLabel(element))) : [];
  const accountButtons = controls.filter(control => !controls.some(other => other !== control && other.contains(control)));
  const accountButton = accountButtons.length === 1 ? accountButtons[0] : null;
  // A link, or a control holding or held by a link, could take the page
  // elsewhere: such an account control is never pressed, and a point over a
  // link is never taken for the control (as for the description's "more").
  const navigable = element => Boolean(element.closest('a[href], area[href]') ||
    element.querySelector('a[href], area[href]'));
  const overLink = element => Boolean(element.closest('a[href], area[href]'));
  // The older layout shows the account's photo in that button, and the
  // photo's description is the account name. A photo nobody can see names
  // nobody.
  const photoLayout = Boolean(nav) && Boolean(nav.querySelector('.global-nav__me, img.global-nav__me-photo'));
  const photos = nav ? [...nav.querySelectorAll('img.global-nav__me-photo, .global-nav__me img')].filter(shown) : [];
  const photoNames = photos.map(photo => photo.getAttribute('alt')?.trim()).filter(Boolean);
  const accountMenus = [...document.querySelectorAll('[role="menu"]')].filter(shown).filter(menu => {
    const lines = (menu.innerText || '').split(/\n+/).map(line => line.trim()).filter(Boolean);
    return lines.includes('Sign out') && Boolean(menu.querySelector('a[href*="/in/"]'));
  });
  const menuNames = [...new Set(accountMenus
    .flatMap(menu => [...menu.querySelectorAll('a[href*="/in/"]')])
    .filter(link => {
      if (!shown(link)) return false;
      try {
        const url = new URL(link.href, location.origin);
        return url.origin === 'https://www.linkedin.com' && /^\/in\/[^/]+\/?$/.test(url.pathname);
      } catch { return false; }
    })
    .map(link => (link.innerText || '').split(/\n+/).map(line => line.trim()).find(Boolean) || '')
    .filter(name => name && !/^(view profile|sign out)$/i.test(name) && name.length <= 120))];
  const identities = [...new Set([...photoNames, ...menuNames])];
  const legacyShell = document.querySelector('.global-nav, nav[aria-label="Primary Navigation"]');
  const restriction = /temporarily restricted|unusual activity|security verification|too many requests/i;
  const restrictionSurfaces = [...document.querySelectorAll(
    '[role="alert"], [role="dialog"], .global-alert, .artdeco-toast-item, .artdeco-inline-feedback'
  )].filter(visible);
  const restricted =
    [...document.querySelectorAll('iframe[src*="captcha"], #captcha-internal')].some(visible) ||
    restrictionSurfaces.some(element => restriction.test(element.innerText || '')) ||
    // Words of a job description are not a check when the page has LinkedIn's
    // navigation around them, whatever language that is in.
    (!legacyShell && navs.length === 0 && restriction.test(document.body.innerText)) ||
    (/^\/(?:uas\/)?login(?:\/|$)/.test(path) && /verification|captcha|challenge|restricted/i.test(document.title));
  const challenge = ${CHECK_PATH}.test(path) || restricted;
  // A route alone proves nothing. Check only structure and visibility, never
  // the contents of the owner's input fields.
  const signInForm = linkedin && /^\/(?:uas\/)?login(?:\/en-us)?\/?$/.test(path) && !restricted &&
    !legacyShell && navs.length === 0 && !accountMenus.length && !identities.length &&
    ![...document.querySelectorAll('.global-nav__me, img.global-nav__me-photo, header button, header [role="button"]')].some(
      el => shown(el) && (el.matches('.global-nav__me, img.global-nav__me-photo') || meLabel(el))) &&
    [...document.forms].some(form => {
      const has = selector => [...form.querySelectorAll(selector)].some(el => shown(el) && !el.disabled);
      return has('input[name="session_key"], input[autocomplete="username"], input#username') &&
        has('input[type="password"]') && has('button[type="submit"], input[type="submit"]');
    });
  // Exactly one account button, whether the name is already on the page or
  // still inside the closed account menu.
  const photoNamed = Boolean(accountButton) && photos.length === 1 && accountButton.contains(photos[0]) &&
    photoNames.length === 1;
  const menuNamed = Boolean(accountButton) && accountMenus.length === 1 && menuNames.length === 1;
  // What a person sees of whose session this is with nothing opened: the one
  // bar, its one account button and, where the layout shows the account's
  // photo, that one photo inside the button.
  const shell = linkedin && !challenge && Boolean(accountButton) &&
    (photoLayout ? photos.length === 1 && accountButton.contains(photos[0]) : photos.length === 0);
  // Signed in means this page itself shows the English navigation with
  // exactly one account button and exactly one account name. A page that
  // shows no name, more than one, or more than one account button is not
  // taken as signed in.
  const signedIn = linkedin && !challenge && identities.length === 1 && (photoNamed || menuNamed);
  // The newer layout keeps the name in the account menu, behind the button.
  const needsMenu = linkedin && !challenge && Boolean(accountButton) && !photoLayout && identities.length === 0 &&
    meLabel(accountButton);
  // The sign-in diagnostic (STRUCTURE): each step of reading the account, as
  // counts and yes/no answers, never text, a name or an address. Of the page
  // as a whole it counts only its headers and navigation bars. Everything
  // else it looks at is inside the page's own header or navigation (not one
  // in the page's content or footer) or in the open account menu. A step
  // that an earlier one stops is "not_reached", not "no". Only called by
  // STRUCTURE, during a sign-in session.
  const diagnose = aim => {
    const NOT_REACHED = 'not_reached';
    const all = (selector, root) => [...root.querySelectorAll(selector)];
    const outermost = list => list.filter(item => !list.some(other => other !== item && other.contains(item)));
    const HEADER = 'header, [role="banner"]';
    const NAV = 'nav, [role="navigation"]';
    const CONTENT = 'main, [role="main"], article, [role="article"], aside, footer, [role="contentinfo"], [role="dialog"]';
    const headersAll = all(HEADER, document);
    const navsAll = all(NAV, document);
    const landmarks = outermost([...headersAll, ...navsAll].filter(shown));
    const pageAreas = landmarks.filter(area => !area.parentElement?.closest(CONTENT) &&
      area.getBoundingClientRect().top + scrollY < 240);
    const areas = pageAreas.slice(0, 4);
    const inAreas = element => areas.some(area => area.contains(element));
    const firstPart = text => clean((text || '').split(',')[0]);
    const named = element => firstPart(element.getAttribute('aria-label')) === 'Me';
    const isMe = element => element.matches('.global-nav__me') || meLabel(element) || named(element);
    const CONTROL = 'a, button, [role="button"], .global-nav__me';
    const pictures = root => all('img', root).filter(shown);
    const described = list => list.filter(img => Boolean((img.getAttribute('alt') || '').trim())).length;
    const round = value => Math.round(value);
    const describeArea = scope => {
      const box = scope.getBoundingClientRect();
      const labels = new Set(all(PRESSABLE, scope).filter(shown)
        .flatMap(element => [firstPart(element.getAttribute('aria-label')),
          ...(element.innerText || '').split(/\n+/).map(firstPart)])
        .filter(Boolean));
      const meControls = all(CONTROL, scope).filter(element => shown(element) && isMe(element));
      const images = pictures(scope);
      return {kind: scope.matches(HEADER) ? 'header' : 'nav', top: round(box.top), height: round(box.height),
        width: round(box.width), reader: scopes.includes(scope),
        controls: all(PRESSABLE, scope).filter(shown).length,
        home: labels.has('Home'), myNetwork: labels.has('My Network'), network: labels.has('Network'),
        jobs: labels.has('Jobs'), messaging: labels.has('Messaging'), notifications: labels.has('Notifications'),
        me: labels.has('Me'), english: english(scope),
        meButtons: meControls.filter(element => element.matches('button')).length,
        meLinks: meControls.filter(element => element.matches('a')).length,
        meOther: meControls.filter(element => !element.matches('a, button')).length,
        meByText: meControls.filter(meLabel).length, meByLabel: meControls.filter(named).length,
        legacyMe: all('.global-nav__me', scope).length, legacyPhotos: all('img.global-nav__me-photo', scope).filter(shown).length,
        photos: images.length, describedPhotos: described(images),
        menus: all('[role="menu"]', scope).filter(shown).length,
        expanded: all('[aria-expanded="true"]', scope).filter(shown).length};
    };
    const TAGS = ['a', 'button', 'div', 'li', 'span', 'img'];
    const tagOf = element => TAGS.includes(element.localName) ? element.localName : 'other';
    // The account button as a person would find it: one control that says
    // "Me" (in its text or its label) in the page's header or navigation.
    // Only for the diagnostic: the reader's own button is the one above.
    const candidates = outermost(areas.flatMap(scope => all(CONTROL, scope)).filter(element => shown(element) && isMe(element)));
    const control = candidates.length === 1 ? candidates[0] : null;
    let candidate = {count: candidates.length};
    if (control) {
      const box = control.getBoundingClientRect();
      const images = pictures(control);
      const expanded = control.getAttribute('aria-expanded');
      const under = aim ? document.elementFromPoint(aim.x, aim.y) : null;
      candidate = {...candidate, tag: tagOf(control), byText: meLabel(control), byLabel: named(control),
        legacy: control.matches('.global-nav__me'), navigable: navigable(control), reader: Boolean(accountButton) &&
          (accountButton === control || accountButton.contains(control) || control.contains(accountButton)),
        expanded: expanded === 'true' || expanded === 'false' ? expanded : 'absent',
        popup: control.hasAttribute('aria-haspopup'), controlsMenu: control.hasAttribute('aria-controls'),
        photos: images.length, describedPhotos: described(images),
        x: round(box.x), y: round(box.y), width: round(box.width), height: round(box.height),
        ...(aim ? {hit: Boolean(under && control.contains(under) && !overLink(under)),
          underInArea: Boolean(under && inAreas(under))} : {})};
    }
    // The open account menu: one the reader itself recognises (a menu with
    // "Sign out" and a profile link), the one the account button names as
    // what it opens, or a menu open inside the page's header.
    const lines = element => (element.innerText || '').split(/\n+/).map(line => line.trim()).filter(Boolean);
    const controlled = control && control.getAttribute('aria-controls')
      ? document.getElementById(control.getAttribute('aria-controls')) : null;
    const signOutMenus = all('[role="menu"]', document).filter(shown)
      .filter(menu => lines(menu).some(line => /^sign out$/i.test(line)));
    const menus = outermost([...new Set([...accountMenus, ...signOutMenus,
      ...(controlled && shown(controlled) ? [controlled] : []),
      ...areas.flatMap(scope => all('[role="menu"], .artdeco-dropdown__content', scope)).filter(shown)])]).slice(0, 3);
    const ROLES = ['menu', 'dialog', 'listbox', 'region', 'list', 'group'];
    const menuFacts = menu => {
      const text = lines(menu);
      const profileLinks = all('a[href*="/in/"]', menu);
      const shownLinks = profileLinks.filter(shown);
      const ownLinks = shownLinks.filter(link => {
        try {
          const url = new URL(link.href, location.origin);
          return url.origin === 'https://www.linkedin.com' && /^\/in\/[^/]+\/?$/.test(url.pathname);
        } catch { return false; }
      });
      const first = ownLinks.map(link => (link.innerText || '').split(/\n+/).map(line => line.trim()).find(Boolean) || '');
      const images = pictures(menu);
      const role = menu.getAttribute('role');
      return {reader: accountMenus.includes(menu), controlled: menu === controlled, inArea: inAreas(menu),
        role: role ? (ROLES.includes(role) ? role : 'other') : 'none',
        signOutExact: text.includes('Sign out'), signOutAnyCase: text.some(line => /^sign out$/i.test(line)),
        profileLinks: profileLinks.length, shownProfileLinks: shownLinks.length, ownProfileLinks: ownLinks.length,
        firstLines: first.filter(Boolean).length, viewProfileLines: first.filter(line => /^view profile$/i.test(line)).length,
        longLines: first.filter(line => line.length > 120).length,
        names: new Set(first.filter(name => name && !/^(view profile|sign out)$/i.test(name) && name.length <= 120)).size,
        headings: all('h1, h2, h3, h4, h5, h6', menu).filter(shown).length,
        photos: images.length, describedPhotos: described(images)};
    };
    const oneNav = navs.length === 1;
    return {
      page: {linkedin, check: challenge, restricted, signInForm,
        path: /^\/jobs(?:\/|$)/.test(path) ? 'jobs' : /^\/feed(?:\/|$)/.test(path) ? 'feed'
          : /^\/(?:uas\/)?login(?:\/|$)/.test(path) ? 'login' : ${CHECK_PATH}.test(path) ? 'check' : 'other'},
      landmarks: {headers: headersAll.filter(shown).length, headersAll: headersAll.length,
        navs: navsAll.filter(shown).length, navsAll: navsAll.length, pageAreas: pageAreas.length,
        contentAreas: landmarks.length - pageAreas.length},
      reader: {bars: bars.length, scopes: scopes.length, english: navs.length,
        accountButtons: oneNav ? accountButtons.length : NOT_REACHED,
        photoLayout: oneNav ? photoLayout : NOT_REACHED, photos: oneNav ? photos.length : NOT_REACHED,
        describedPhotos: oneNav ? photoNames.length : NOT_REACHED,
        needsMenu, menus: accountMenus.length, menuNames: menuNames.length, names: identities.length, shell, signedIn},
      areas: areas.map(describeArea),
      candidate,
      accountMenu: {found: menus.length, menus: menus.map(menuFacts)},
    };
  };
  return {challenge, restricted, signInForm, path, linkedin, accountButton, accountMenus, identities, shell,
    signedIn, needsMenu, diagnose, navigable, overLink};
})()`;

// The look before every pointer or wheel event and every page the reader
// opens itself: is this a sign-in page or a check, and does it still show
// whose session it is (and, when a name is on the page, which).
const LOOK = `(() => { const seen = ${PAGE_CHECK};
  return {signInCheck: seen.challenge, restricted: seen.restricted, pathname: seen.path, shell: seen.shell, names: seen.identities,
    linkedin: seen.linkedin}; })()`;

// DOM interpretation here is structural extraction. Eligibility and relevance
// are model decisions performed later against full evidence and current policy.
const AUTH_FIELDS = `{authenticated: seen.signedIn, challenge: seen.challenge, identities: seen.identities, pathname: seen.path,
          title: document.title, linkedin: seen.linkedin,
          ...(seen.signInForm ? {signInForm: true} : {}), ...(seen.restricted ? {restricted: true} : {}),
          needsAccountMenu: seen.needsMenu,
          // What the look before an event gives as well.
          signInCheck: seen.challenge, shell: seen.shell, names: seen.identities,
          // Which page this is: the same until the browser loads another one.
          page: performance.timeOrigin}`;
const AUTH = `(() => {
  const seen = ${PAGE_CHECK};
  return ${AUTH_FIELDS};
})()`;

// What a page showed when a sign-in that has to be seen could not accept it
// as LinkedIn's sign-in page (read within AUTH_WITH_PAGE, sign-in sessions
// only): which kind of page, from a fixed list, and yes/no answers about its
// sign-in form, its navigation and notices. Never a word from the page, an
// address, a name or what a field holds.
const SIGN_IN_PAGE = String.raw`(() => {
  const path = location.pathname;
  const visible = element => Boolean(element.getClientRects().length) &&
    getComputedStyle(element).visibility !== 'hidden' &&
    element.getBoundingClientRect().width > 1 && element.getBoundingClientRect().height > 1;
  const any = (selector, root = document) => [...root.querySelectorAll(selector)].some(visible);
  const forms = [...document.forms].filter(visible);
  const inForm = selector => forms.some(form => any(selector, form));
  const kind = location.hostname !== 'www.linkedin.com' ? 'other'
    : /^\/(?:uas\/)?login(?:\/|$)/.test(path) ? 'login'
    : /^\/checkpoint(?:\/|$)/.test(path) ? 'checkpoint'
    : /^\/authwall(?:\/|$)/.test(path) ? 'authwall'
    : /^\/feed(?:\/|$)/.test(path) ? 'feed'
    : /^\/jobs(?:\/|$)/.test(path) ? 'jobs'
    : path === '/' ? 'home' : 'other';
  return {kind, forms: forms.length,
    usernameField: inForm('input[name="session_key"], input[autocomplete="username"], input#username'),
    emailField: inForm('input[type="email"]'),
    passwordField: inForm('input[type="password"]'),
    submitButton: inForm('button[type="submit"], input[type="submit"]'),
    markedButton: inForm('[role="button"]'),
    navigation: any('header, nav, [role="navigation"]'),
    dialog: any('[role="dialog"], [role="alertdialog"]'),
    frame: any('iframe')};
})()`;

// The same look for a sign-in that has to be seen, with what the page showed
// (SIGN_IN_PAGE) read in the same moment, so that the facts are those of the
// page that was judged, and whether LinkedIn's navigation with its account
// button is there whatever the address (`accountNavigation`): on the sign-in
// address that navigation is a page of a signed-in account, not the form.
const AUTH_WITH_PAGE = `(() => {
  const seen = ${PAGE_CHECK};
  return {...${AUTH_FIELDS}, accountNavigation: seen.linkedin && Boolean(seen.accountButton), signInPage: ${SIGN_IN_PAGE}};
})()`;

// The sign-in diagnostic: what each step of reading the account found on
// this page (PAGE_CHECK's `diagnose`). With a point, also whether the
// diagnostic's account button is what lies under it.
const STRUCTURE = (point = null) => `(() => { const seen = ${PAGE_CHECK};
  return seen.diagnose(${point ? JSON.stringify({ x: point.x, y: point.y }) : 'null'}); })()`;

function shouldRetryMissingAuth(auth) {
  return auth.authenticated === false && auth.challenge === false &&
    /^\/jobs(?:\/?|\/search\/?|\/view\/\d{6,40}\/?)$/.test(auth.pathname || '');
}

// The looks of a reading that were not answered, one after another: since
// when, and how many. Any answered look ends the run. A run that reaches
// lookAgainMs or LOOK_TRIES looks ends the reading as a page the reader
// cannot make out.
let silentRun = null;
function unansweredLook(answered, startedAt) {
  if (answered) {
    silentRun = null;
    return;
  }
  silentRun ??= { since: startedAt, looks: 0 };
  silentRun.looks += 1;
  if (silentRun.looks >= LOOK_TRIES || now() >= silentRun.since + lookAgainMs) {
    noteUnknownStop();
    guard();
  }
}

// LinkedIn draws its navigation some time after the page has loaded. A
// desktop check made during a sign-in, and a reading before it decides whose
// page it is, wait for it, a check or another page, for at most this long,
// only looking at the page (no pointer or wheel event), and never past the
// command's own time: each look is given only the time that is left.
//
// In a reading every one of those looks is the reader's usual paired look at
// the page and the session cookie (lookOnce): a check, a sign-in page,
// another account's name, or a session cookie that is gone or another one,
// seen at any of them ends the reading at once, even if the page shows
// something else a moment later. Only a missing navigation is waited for.
//
// A look that was not answered, the page's half or the cookie's, counts with
// the looks of authenticateReading that follow (`unansweredLook`): a page
// that does not answer ends the reading lookAgainMs (or LOOK_TRIES looks)
// after its first unanswered look, however that time was split between this
// wait and the look after it, and a look answered later changes nothing.
const DESKTOP_DRAW_MS = 6_000;
async function navigationDrawn(limitMs = DESKTOP_DRAW_MS) {
  const until = Math.min(now() + limitMs, operationDeadline - 1_000);
  for (;;) {
    if (reading) guard();
    const left = until - now();
    if (left <= 0) return;
    let seen = null;
    if (reading) {
      const startedAt = now();
      const { page, cookie } = await lookOnce(LOOK, left);
      guard();
      unansweredLook(Boolean(page) && cookie.answered, startedAt);
      seen = page;
    } else {
      try {
        seen = await evaluate(LOOK, left);
      } catch (error) {
        if (!unanswered(error)) throw error;
      }
    }
    // Drawn, a check or sign-in page, or LinkedIn sent the browser away from Jobs.
    if (seen && (seen.shell || seen.signInCheck || !/^\/jobs(?:\/|$)/.test(seen.pathname || ''))) return;
    const rest = Math.min(400, until - now());
    if (rest <= 0) return;
    await sleep(rest);
  }
}

// The sign-in page's form, too, is drawn after the page has loaded. Opening
// LinkedIn's sign-in page waits for the form, a notice, an account or another
// page, for at most this long, only looking, so that a form drawn late is not
// taken for a page without one. A notice, an account, LinkedIn's navigation
// with its account button (on the sign-in address too) or a check page seen
// while waiting is kept and returned with that page's facts (SIGN_IN_PAGE),
// read in the same look: a clean form drawn after it does not undo it. Null
// when the form came, the browser left the sign-in address for a page that
// showed none of those, or the time ran out.
const SIGN_IN_PATH = /^\/(?:uas\/)?login(?:\/en-us)?\/?$/;
async function signInFormDrawn(limitMs = DESKTOP_DRAW_MS) {
  const until = Math.min(now() + limitMs, operationDeadline - 1_000);
  for (;;) {
    const left = until - now();
    if (left <= 0) return null;
    let seen = null;
    try {
      seen = await evaluate(AUTH_WITH_PAGE, left);
    } catch (error) {
      if (!unanswered(error)) throw error;
    }
    if (seen && typeof seen === 'object') {
      const onSignInPath = SIGN_IN_PATH.test(seen.pathname || '');
      if (seen.restricted || seen.authenticated || (Array.isArray(seen.identities) && seen.identities.length > 0) ||
          seen.shell || seen.accountNavigation || (seen.challenge && !onSignInPath)) {
        const { title: _title, page: _page, ...kept } = seen;
        void _title; void _page;
        return { ...kept, signInPage: kept.signInPage ?? null };
      }
      if (seen.signInForm || !onSignInPath) return null;
    }
    const rest = Math.min(400, until - now());
    if (rest <= 0) return null;
    await sleep(rest);
  }
}

// Where the account button is, when exactly one is visible, and whether it is
// what lies under a given point.
const meButton = (point = null) => `(() => {
  const seen = ${PAGE_CHECK};
  const look = {challenge: seen.challenge, restricted: seen.restricted, pathname: seen.path, names: seen.identities};
  if (!seen.accountButton || seen.challenge || !seen.linkedin || seen.navigable(seen.accountButton)) return {look, button: null};
  const box = seen.accountButton.getBoundingClientRect();
  const aim = ${point ? JSON.stringify({ x: point.x, y: point.y }) : 'null'};
  const under = aim ? document.elementFromPoint(aim.x, aim.y) : null;
  return {look, button: {x: box.x, y: box.y, width: box.width, height: box.height, menuOpen: seen.accountMenus.length === 1,
    hit: Boolean(under && seen.accountButton.contains(under) && !seen.overLink(under))}};
})()`;

async function readButton(point) {
  const result = await evaluate(meButton(point));
  observeLook(result?.look);
  guard();
  return result?.button;
}

/**
 * Opens or closes the account menu with a real click on the account button.
 * True when the menu is then as wanted. The button is pressed with the pointer
 * or not at all: if the click is not possible or did nothing, the menu stays
 * as it is and the page simply shows no account name.
 */
async function pressAccountButton(wantOpen, trace = null) {
  let button = await readButton();
  if (!button) return false;
  if (button.menuOpen === wantOpen) {
    if (trace) trace.alreadyOpen = true;
    return true;
  }
  if (trace) trace.sized = button.width > 4 && button.height > 4;
  if (!(button.width > 4 && button.height > 4)) return false;
  if (trace) trace.tried = true;
  try {
    const hit = await clickAt(targetPoint(rng, button), async at => (await readButton(at))?.hit === true);
    if (trace) trace.hit = hit;
  } catch (error) {
    // A sign-in session's page showed a check or did not answer: not pressed.
    if (error.message !== 'pointer_withheld') throw error;
    if (trace) trace.withheld = true;
    return false;
  }
  await pause(thinkDelay(rng));
  button = await readButton();
  const done = Boolean(button) && button.menuOpen === wantOpen;
  if (trace) trace.opened = done;
  return done;
}

/** The open account menu as the diagnostic sees it, with the button's own open or closed mark. */
async function menuStructure() {
  const seen = await evaluate(STRUCTURE()).catch(() => null);
  if (!seen?.accountMenu) return NOT_REACHED;
  return { ...seen.accountMenu, expanded: seen.candidate?.expanded ?? NOT_REACHED };
}

/**
 * The diagnostic's own look at the account menu, once a session, where the
 * reader did not open it: a real click on the one control that says "Me" in
 * the page's header, a look at the menu, and a click to close it. A name in
 * that menu is never taken: only counts and yes/no answers are kept. Nothing
 * is pressed on a page that is not LinkedIn's own or shows a check, nor a
 * control that is a link, holds one or sits in one.
 */
async function openMenuForDiagnosis() {
  const trace = { by: 'diagnostic', tried: false, hit: NOT_REACHED, opened: NOT_REACHED, open: NOT_REACHED, closed: NOT_REACHED };
  // Only on LinkedIn's own page with no check, when it is chosen and again right before it is pressed.
  const target = async point => {
    const seen = await evaluate(STRUCTURE(point)).catch(() => null);
    return seen?.page?.linkedin === true && seen.page.check === false ? seen.candidate ?? null : null;
  };
  // One control, of a size a person can press, and no link (nor holding or held by one).
  const pressable = control => control?.count === 1 && control.navigable === false && control.width > 4 && control.height > 4;
  const press = async () => {
    const control = await target();
    if (!pressable(control)) return false;
    // Once the pointer is there, the control is judged whole again: still the
    // one control, still no link anywhere in or around it, and under the pointer.
    return await clickAt(targetPoint(rng, control), async at => {
      const current = await target(at);
      return pressable(current) && current.hit === true;
    });
  };
  try {
    const control = await target();
    trace.sized = Boolean(control?.count === 1 && control.width > 4 && control.height > 4);
    if (!trace.sized) return trace;
    if (control.navigable !== false) {
      trace.navigable = true;
      return trace;
    }
    trace.tried = true;
    trace.hit = await press();
    if (!trace.hit) return trace;
    await pause(thinkDelay(rng));
    trace.open = await menuStructure();
    trace.opened = trace.open === NOT_REACHED ? NOT_REACHED : trace.open.expanded === 'true' || trace.open.found > 0;
    if (trace.opened !== true) return trace;
    trace.closed = false;
    if (await press()) {
      await pause(thinkDelay(rng));
      const after = await menuStructure();
      trace.closed = after !== NOT_REACHED && after.expanded !== 'true' && after.found === 0;
    }
  } catch (error) {
    // The page showed a check or did not answer: nothing more is pressed.
    if (error.message !== 'pointer_withheld') throw error;
    trace.withheld = true;
  }
  return trace;
}

/**
 * What a desktop check of a sign-in session found at each step, when it read
 * no account: counts and yes/no answers only (see PAGE_CHECK's `diagnose`).
 */
async function signInStructure() {
  const seen = await evaluate(STRUCTURE()).catch(() => null);
  if (!seen || typeof seen !== 'object') return { answered: false };
  let menu = diagnosis?.menu ? { ...diagnosis.menu, attempts: diagnosis.attempts } : null;
  // The reader did not press the account button: the diagnostic does, once.
  if (menu?.tried !== true && !menuDiagnosed && seen.page?.linkedin === true && seen.page.check === false &&
      seen.candidate?.count === 1) {
    menuDiagnosed = true;
    menu = { ...(await openMenuForDiagnosis()), ...(menu ? { readerTried: false } : {}) };
  }
  if (menu) lastMenu = menu;
  else if (lastMenu) menu = { ...lastMenu, earlier: true };
  const { accountMenu: _closedMenu, ...closed } = seen;
  void _closedMenu;
  return { answered: true, ...closed, menu: menu ?? NOT_REACHED };
}

/** What a page says about the account, without the reader's own bookkeeping. */
function authEvidence(auth) {
  const evidence = { ...auth };
  for (const own of ['needsAccountMenu', 'page', 'unsettled', 'signInCheck', 'shell', 'names', 'lost']) delete evidence[own];
  return evidence;
}

/**
 * The browser's LinkedIn session cookie as a one-way hash (`mark`), or null
 * when there is none. `answered` is false when the browser would not say or
 * did not answer: that is not "no cookie". Asking the browser touches nothing
 * on the page and sends nothing to LinkedIn. The cookie and the hash are only
 * ever compared in this process: neither is part of a result, a record, a
 * diagnostic or an error.
 */
async function sessionCookie(patienceMs = null) {
  let answer;
  try {
    answer = await cdp('Network.getCookies', { urls: ['https://' + linkedinHost + '/'] }, true, false, patienceMs);
  } catch (error) {
    // Out of time, a stopped reading and a closed browser stay what they are.
    if (!unanswered(error)) throw error;
    return { answered: false, mark: null };
  }
  if (!Array.isArray(answer?.cookies)) return { answered: false, mark: null };
  const values = answer.cookies
    .filter(cookie => cookie?.name === 'li_at' && typeof cookie.value === 'string' && cookie.value !== '')
    .map(cookie => cookie.value)
    .sort();
  return { answered: true, mark: values.length ? createHash('sha256').update(values.join('\n')).digest('hex') : null };
}

/**
 * Removes LinkedIn's session cookie from the browser, and no other cookie,
 * for a sign-in that has to be seen to happen: afterwards nobody is signed in
 * to LinkedIn there until somebody signs in. Done through the browser alone:
 * nothing is sent to LinkedIn, and the cookie's value is neither read out nor
 * kept. `forgotten` is true only when the browser then answered that it holds
 * no such cookie.
 */
async function forgetSession() {
  const address = 'https://' + linkedinHost + '/';
  const sessionCookies = answer => (Array.isArray(answer?.cookies) ? answer.cookies : null)
    ?.filter(cookie => cookie?.name === 'li_at') ?? null;
  const before = sessionCookies(await cdp('Network.getCookies', { urls: [address] }));
  if (before === null) return { forgotten: false, removed: 0 };
  for (const cookie of before) {
    await cdp('Network.deleteCookies', { name: 'li_at',
      ...(typeof cookie.domain === 'string' && cookie.domain ? { domain: cookie.domain } : { url: address }),
      ...(typeof cookie.path === 'string' && cookie.path ? { path: cookie.path } : {}),
      ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}) });
  }
  const after = sessionCookies(await cdp('Network.getCookies', { urls: [address] }));
  knownAccount = null;
  return { forgotten: after !== null && after.length === 0, removed: before.length };
}

/**
 * Whose account a page of a sign-in session shows. The owner drives that
 * page, so nothing here ends the session.
 */
async function authenticateSignIn({ withPage = false } = {}) {
  // With `withPage`, every look also reads what the page showed (AUTH_WITH_PAGE).
  const AUTH_LOOK = withPage ? AUTH_WITH_PAGE : AUTH;
  const look = async settled => {
    let auth = await evaluate(AUTH_LOOK);
    if (!auth.needsAccountMenu) {
      // Not a plain signed-in page: a check, no English navigation, a name on
      // the page itself or no single account button. A name held from an
      // earlier look is dropped. A jobs page that may still be drawing its
      // navigation is judged on its second look.
      if (settled || !shouldRetryMissingAuth(auth)) knownAccount = null;
      return auth;
    }
    // The account name sits in a menu. Opening that menu at every look is not
    // what a person does, so the name read once is kept for the page it was
    // read on, but it is never used without evidence that the browser is
    // still in the same session: the session cookie is looked at before every
    // use. With another cookie, none or an unreadable one, the menu is opened
    // and the name read again.
    const { mark } = await sessionCookie();
    if (knownAccount && mark !== null && knownAccount.session === mark && knownAccount.page === auth.page) {
      return { ...auth, authenticated: true, identities: knownAccount.names };
    }
    knownAccount = null;
    // In a desktop check, the diagnostic records what opening the menu did:
    // the first time the reader pressed the button, and how often it tried.
    const trace = diagnosis ? { by: 'reader', tried: false, hit: NOT_REACHED, opened: NOT_REACHED, open: NOT_REACHED,
      closed: NOT_REACHED, sameSession: NOT_REACHED } : null;
    if (trace) {
      diagnosis.attempts += 1;
      if (diagnosis.menu?.tried !== true) diagnosis.menu = trace;
    }
    if (await pressAccountButton(true, trace)) {
      pace.accountMenus += 1;
      const shown = await evaluate(AUTH_LOOK);
      // The cookie just after the name was read must be the one from just
      // before the menu was opened. If it changed meanwhile, nobody can say
      // which session the name belongs to: the name is not accepted, and the
      // page counts as one that does not show whose account it is.
      const after = (await sessionCookie()).mark;
      if (trace && !shown.authenticated) trace.open = await menuStructure();
      if (trace) trace.sameSession = after === mark;
      const closed = await pressAccountButton(false);
      if (trace) trace.closed = closed;
      if (shown.authenticated && after !== mark) {
        return { ...shown, authenticated: false, identities: [], needsAccountMenu: false, unsettled: true };
      }
      // A name read with no cookie to go by is good for this look only.
      if (shown.authenticated) knownAccount = { page: shown.page, names: shown.identities, session: mark };
      auth = shown;
    }
    // Pressed, but the reader saw no account menu open: what is there instead.
    else if (trace?.hit === true) trace.open = await menuStructure();
    return auth;
  };
  let auth = await look(false);
  // A page that is still drawing its navigation gets one more look, a moment
  // later. A name that was refused because the session changed under it does not.
  if (!auth.unsettled && shouldRetryMissingAuth(auth)) {
    await pause(between(rng, 600, 1300));
    auth = await look(true);
  }
  return authEvidence(auth);
}

/**
 * Whose account a page of a reading shows, and whether it is the session the
 * reading began in. The reading goes on only with all of this: the page and
 * the browser answered; the page is no check; the browser holds a session
 * cookie; the page shows the one navigation bar and its one account button;
 * and the account name, read once (from the account menu or from the page),
 * is the one the worker expects and was read with the cookie the browser
 * still holds. Anything else ends the reading here, before any pointer or
 * wheel event beyond the two clicks that open and close the account menu.
 */
async function authenticateReading() {
  // The page and the cookie, asked together. While either does not answer,
  // nothing is done and the reader looks again, as before any event.
  // Unanswered looks are counted with those of the wait for the navigation
  // just before (unansweredLook).
  const fullLook = async () => {
    for (;;) {
      guard();
      const startedAt = now();
      const { page, cookie } = await lookOnce(AUTH);
      guard();
      const answered = Boolean(page) && cookie.answered;
      unansweredLook(answered, startedAt);
      if (answered) return { auth: page, mark: cookie.mark };
      await sleep(lookPauseMs);
    }
  };
  const nobody = auth => ({ ...auth, authenticated: false, identities: [], needsAccountMenu: false });
  // Before deciding whose page this is, wait for LinkedIn to draw its
  // navigation (or a check, or another page), only looking.
  silentRun = null;
  await navigationDrawn();
  const look = async () => {
    let { auth, mark } = await fullLook();
    if (held) {
      if (!auth.shell) return nobody(auth);
      return { ...auth, authenticated: true, identities: held.names, needsAccountMenu: false };
    }
    let named = null;
    if (auth.authenticated) named = { names: auth.identities, session: mark };
    else if (auth.needsAccountMenu) {
      // The account name sits in a menu. It is opened once in a reading, with
      // a real click, and the name read there is kept with the cookie's hash.
      if (await pressAccountButton(true)) {
        pace.accountMenus += 1;
        const shown = await fullLook();
        // A changed cookie or another name would already have stopped the
        // reading. Only close the menu if it is still safe to send input.
        if (shown.auth.authenticated) named = { names: shown.auth.identities, session: shown.mark };
        auth = shown.auth;
        await pressAccountButton(false);
      }
    }
    if (!named) return auth;
    held = named;
    return { ...auth, authenticated: true, identities: named.names, needsAccountMenu: false };
  };
  let auth = await look();
  // A page that is still drawing its navigation gets one more look, a moment
  // later. Nothing that was decided (a check, a lost session, another
  // account, a name that moved under the look) is looked at twice.
  if (shouldRetryMissingAuth(auth)) {
    await pause(between(rng, 600, 1300));
    auth = await look();
  }
  const evidence = authEvidence(auth);
  if (!evidence.authenticated) noteSignInStop({ auth: evidence, check: evidence.challenge === true });
  guard();
  return evidence;
}

const authenticate = async (options = {}) => (reading ? await authenticateReading() : await authenticateSignIn(options));

async function search(url) {
  await navigate(url);
  const auth = await authenticate();
  if (!auth.authenticated) return { auth, items: [], exhausted: false, stopReason: 'authentication_required' };
  const requestedPage = Math.floor(Number(new URL(url).searchParams.get('start') || 0) / 25) + 1;
  const zeroState = await evaluate(String.raw`(() => {
    const visible = element => Boolean(element.getClientRects().length) &&
      getComputedStyle(element).visibility !== 'hidden' &&
      element.getBoundingClientRect().width > 1 && element.getBoundingClientRect().height > 1;
    const candidates = [...document.querySelectorAll(
      '.jobs-search-no-results-banner, .jobs-search-no-results, .jobs-search-results-list__no-results')]
      .filter(element => visible(element) &&
        /no matching jobs|no results found|no jobs found/i.test(element.innerText || ''));
    const title = document.querySelector(
      '.jobs-search-results-list__subtitle, .jobs-search-results-list__title-heading')?.innerText || '';
    return {count: candidates.length, title};
  })()`);
  if (zeroState.count > 0) {
    const footer = {pagination: false, currentPage: null, nextDisabled: false,
      hasNext: false, pageNumbers: [], totalText: zeroState.title, zero: true};
    return explicitZeroResult(auth, requestedPage, footer,
      {visibleZeroStates: zeroState.count});
  }
  const items = new Map();
  const missingTitles = new Set();
  let unidentifiedCards = 0;
  let resultBoundaryKnown = true;
  let recommendationCardsExcluded = 0;
  let priorCount = -1, stable = 0;
  // A person scrolls the list with the wheel, a few notches at a time. The
  // reader scrolls it no other way. A list that is not on screen, or that the
  // wheel does not move, is left where it is and the page is reported as not
  // fully read.
  let listStuck = false, stalled = 0, priorTop = null, wheeled = false;
  for (let i = 0; i < 90; i++) {
    const rows = await evaluate(String.raw`(() => {
      const modernRoots = [...document.querySelectorAll('li[data-occludable-job-id]')];
      const modernParents = [...new Set(modernRoots.map(root => root.parentElement).filter(Boolean))];
      const candidates = modernParents.length ? modernParents.flatMap(parent =>
        [...parent.children].filter(root => root.matches(
          'li[data-occludable-job-id], .jobs-search-results__list-item, .job-card-container[data-job-id]'))) :
        [...document.querySelectorAll('.jobs-search-results__list-item, .job-card-container[data-job-id]')]
          .filter(root => !root.parentElement?.closest('.jobs-search-results__list-item, .job-card-container[data-job-id]'));
      const recommendation = /^(?:more )?jobs you may be interested in$|^recommended for you$/i;
      const markers = [...document.querySelectorAll(
        '.jobs-search-results-list__subtitle, .jobs-search-results-list__title-heading, h2, h3')]
        .filter(marker => marker.matches('.jobs-search-results-list__subtitle, .jobs-search-results-list__title-heading') ||
          recommendation.test((marker.innerText || '').trim()));
      const labelled = candidates.map(root => {
        const preceding = markers.filter(marker =>
          Boolean(marker.compareDocumentPosition(root) & Node.DOCUMENT_POSITION_FOLLOWING));
        const marker = preceding.at(-1);
        return {root, label: !marker ? 'unknown' :
          recommendation.test((marker.innerText || '').trim()) ? 'recommendation' : 'result'};
      });
      const actual = labelled.filter(item => item.label !== 'recommendation');
      const recommendationCount = labelled.length - actual.length;
      const unknown = actual.filter(item => item.label === 'unknown');
      const parents = new Set(actual.map(item => item.root.parentElement));
      const fallbackSingleList = markers.length === 0 && parents.size === 1;
      const boundaryKnown = actual.length > 0 && parents.size === 1 &&
        (unknown.length === 0 || fallbackSingleList);
      const roots = boundaryKnown ? actual.map(item => item.root) : [];
      const items = roots.map(root => {
        const a = root.querySelector('a.job-card-list__title--link, a.job-card-container__link, a[href*="/jobs/view/"]');
        const id = root.getAttribute('data-occludable-job-id') || root.getAttribute('data-job-id') ||
          a?.href.match(/\/jobs\/view\/(?:[^/?]*-)?(\d{6,40})/)?.[1];
        const title = (a?.querySelector('strong')?.innerText || a?.innerText || '').trim().split('\n')[0];
        const company = (root.querySelector('.artdeco-entity-lockup__subtitle, .job-card-container__primary-description')?.innerText || '').trim();
        const location = (root.querySelector('.artdeco-entity-lockup__caption, .job-card-container__metadata-wrapper')?.innerText || '').trim();
        return {jobId: id, title, company, location, text: root.innerText.slice(0,2500)};
      });
      return {items, boundaryKnown, recommendationCount};
    })()`);
    resultBoundaryKnown = rows.boundaryKnown;
    recommendationCardsExcluded = Math.max(recommendationCardsExcluded, rows.recommendationCount);
    if (!resultBoundaryKnown) break;
    unidentifiedCards = 0;
    for (const item of rows.items) {
      if (!/^\d{6,40}$/.test(item.jobId || '')) { unidentifiedCards++; continue; }
      if (!item.title) { if (!items.has(item.jobId)) missingTitles.add(item.jobId); continue; }
      missingTitles.delete(item.jobId);
      items.set(item.jobId, item);
    }
    const atEnd = await evaluate(String.raw`(() => {
      const modernCards = [...document.querySelectorAll('li[data-occludable-job-id]')];
      const modernParents = [...new Set(modernCards.map(card => card.parentElement).filter(Boolean))];
      const candidates = modernParents.length ? modernParents.flatMap(parent =>
        [...parent.children].filter(card => card.matches(
          'li[data-occludable-job-id], .jobs-search-results__list-item, .job-card-container[data-job-id]'))) :
        [...document.querySelectorAll('.jobs-search-results__list-item, .job-card-container[data-job-id]')]
          .filter(card => !card.parentElement?.closest('.jobs-search-results__list-item, .job-card-container[data-job-id]'));
      const recommendation = /^(?:more )?jobs you may be interested in$|^recommended for you$/i;
      const markers = [...document.querySelectorAll(
        '.jobs-search-results-list__subtitle, .jobs-search-results-list__title-heading, h2, h3')]
        .filter(marker => marker.matches('.jobs-search-results-list__subtitle, .jobs-search-results-list__title-heading') ||
          recommendation.test((marker.innerText || '').trim()));
      const labelled = candidates.map(card => {
        const preceding = markers.filter(marker =>
          Boolean(marker.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING));
        const marker = preceding.at(-1);
        return {card, label: !marker ? 'unknown' :
          recommendation.test((marker.innerText || '').trim()) ? 'recommendation' : 'result'};
      });
      const actual = labelled.filter(item => item.label !== 'recommendation');
      const unknown = actual.filter(item => item.label === 'unknown');
      const parents = new Set(actual.map(item => item.card.parentElement));
      const fallbackSingleList = markers.length === 0 && parents.size === 1;
      const boundaryKnown = actual.length > 0 && parents.size === 1 &&
        (unknown.length === 0 || fallbackSingleList);
      const cards = boundaryKnown ? actual.map(item => item.card) : [];
      // LinkedIn changes wrapper classes and lazily fills off-screen cards.
      // Find the shared scroll ancestor of the cards, not an inert outer wrapper.
      let list = cards[0]?.parentElement;
      while (list && !(list.clientHeight > 0 && /^(auto|scroll)$/.test(getComputedStyle(list).overflowY) &&
          cards.every(card => list.contains(card)))) list = list.parentElement;
      if (!list) {
        const page = document.scrollingElement;
        if (page && page.clientHeight > 0 && cards.length && cards.every(card => page.contains(card))) list = page;
      }
      if (!list) return {boundaryKnown, atEnd: false, area: null, top: null};
      const end = list.scrollTop + list.clientHeight >= list.scrollHeight - 8;
      const top = list.scrollTop;
      // The part of the list that is on screen, where the pointer can rest.
      const box = list === document.scrollingElement ?
        {left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight} : list.getBoundingClientRect();
      const left = Math.max(0, box.left), upper = Math.max(0, box.top);
      const right = Math.min(window.innerWidth, box.right), lower = Math.min(window.innerHeight, box.bottom);
      const area = right - left > 40 && lower - upper > 40 ?
        {x: left, y: upper, width: right - left, height: lower - upper} : null;
      return {boundaryKnown, atEnd: end, area, top};
    })()`);
    resultBoundaryKnown = atEnd.boundaryKnown;
    if (!resultBoundaryKnown) break;
    stable = items.size === priorCount && atEnd.atEnd ? stable + 1 : 0;
    priorCount = items.size;
    if (stable >= 3) break;
    if (atEnd.atEnd) {
      await pause(endOfListDelay(rng));
      continue;
    }
    if (!atEnd.area) {
      listStuck = true;
      break;
    }
    // The wheel must have moved the list since the last look, or it is not
    // reaching it (another element is under the pointer).
    if (wheeled && priorTop !== null && atEnd.top === priorTop) stalled += 1; else stalled = 0;
    priorTop = atEnd.top;
    if (stalled >= 3) {
      listStuck = true;
      break;
    }
    // After a stall the pointer rests somewhere else in the list, as a person
    // would try, before the wheel is turned again.
    await pointerInto(atEnd.area, stalled > 0);
    // After a stall only scroll forward, so the next look can tell if it moved.
    const burst = wheelBurst(rng, { mayReverse: stalled === 0 });
    await turnWheel(burst);
    wheeled = burst.notches > 0;
    if (!wheeled) priorTop = null;
    await pause(burst.pauseMs);
    await afterWheelGlide();
  }
  const footer = await evaluate(`(() => {
    const visible = element => Boolean(element?.getClientRects().length) &&
      getComputedStyle(element).visibility !== 'hidden' &&
      element.getBoundingClientRect().width > 1 && element.getBoundingClientRect().height > 1;
    const pagination = document.querySelector('.artdeco-pagination, .jobs-search-pagination');
    const current = pagination?.querySelector('[aria-current="true"], [aria-current="page"], .artdeco-pagination__indicator--number.active');
    // A page's buttons may be button elements or elements marked as buttons.
    const next = pagination?.querySelector('button[aria-label="View next page"], button[aria-label="Next"], ' +
      '[role="button"][aria-label="View next page"], [role="button"][aria-label="Next"], .artdeco-pagination__button--next');
    const pages = pagination ? [...pagination.querySelectorAll('button[aria-label^="Page "], [role="button"][aria-label^="Page "]')]
      .map(x => Number(x.innerText)).filter(Number.isFinite) : [];
    const text = document.querySelector('.jobs-search-results-list__subtitle, .jobs-search-results-list__title-heading')?.innerText || '';
    const emptyState = document.querySelector('.jobs-search-no-results-banner, .jobs-search-no-results, .jobs-search-results-list__no-results');
    const zero = Boolean(visible(emptyState) && /no matching jobs|no results found|no jobs found/i.test(emptyState.innerText));
    return {pagination: Boolean(pagination), currentPage: Number(current?.innerText) || null,
      nextDisabled: Boolean(next && (next.disabled || next.getAttribute('aria-disabled') === 'true')),
      hasNext: Boolean(next && !next.disabled && next.getAttribute('aria-disabled') !== 'true'),
      pageNumbers: pages, totalText: text, zero};
  })()`);
  if (footer.zero) {
    return explicitZeroResult(auth, requestedPage, footer,
      {stableAtEndObservations: stable, recommendationCardsExcluded});
  }
  const largerPage = footer.pageNumbers.some(page => page > requestedPage);
  const explicitEnd = footer.zero || (footer.pagination && footer.currentPage === requestedPage &&
    (footer.nextDisabled || (!footer.hasNext && !largerPage && footer.pageNumbers.length > 0)));
  const capped = requestedPage >= 40 || (explicitEnd && /1[, .]?000\+/.test(footer.totalText));
  const verifiedPage = footer.zero && requestedPage === 1 || footer.currentPage === requestedPage;
  const cardsComplete = resultBoundaryKnown && missingTitles.size === 0 && unidentifiedCards === 0;
  return {auth, items: resultBoundaryKnown ? [...items.values()] : [],
    exhausted: explicitEnd && !capped && cardsComplete && (stable >= 3 || footer.zero),
    stopReason: !resultBoundaryKnown ? 'result_boundary_unverified' : listStuck ? 'list_not_scrollable' :
      capped ? 'source_cap' :
      !explicitEnd && !footer.hasNext && !largerPage ? 'pagination_unverified' : null,
    nextPage: requestedPage + 1, footer, fullyLoaded: cardsComplete && verifiedPage && (stable >= 3 || footer.zero),
    verification: {requestedPage, stableAtEndObservations: stable, unidentifiedCards,
      missingTitleCount: missingTitles.size, resultBoundaryKnown,
      recommendationCardsExcluded, visibleZeroStates: 0}};
}

// The whole job page: its main column, when the address is this job's.
const PAGE_ROOT = "document.querySelector('main')";
const pageSelected = id => `window.location.pathname === '/jobs/view/${id}/'`;

// The job shown beside the result list after a click on its card: the largest
// block around the one "About the job" heading that holds no result card.
const PANE_ROOT = String.raw`(() => {
  const headings = [...document.querySelectorAll('main h2')]
    .filter(element => (element.innerText || '').trim() === 'About the job');
  if (headings.length !== 1) return null;
  const cards = [...document.querySelectorAll(
    'li[data-occludable-job-id], .jobs-search-results__list-item, .job-card-container[data-job-id]')];
  let root = null;
  for (let node = headings[0].parentElement; node && node !== document.body; node = node.parentElement) {
    if (cards.some(card => node.contains(card))) break;
    root = node;
  }
  return root;
})()`;
// The pane is this job's only when the address names it and the pane's own
// header (above the description) links to it. While the pane still shows the
// job opened before, or anything else, it is not selected, so another job's
// text is never taken for this one. The link is this job's when it leads to
// LinkedIn and its path is this job's, with or without the title before the
// number: another job's link that only names this one in its tracking does
// not count.
const paneLink = id => `(() => {
  const main = ${PANE_ROOT};
  if (!main) return null;
  const about = [...main.querySelectorAll('h2')].find(element => (element.innerText || '').trim() === 'About the job');
  if (!about) return null;
  const own = new RegExp('^/jobs/view/(?:[^/?#]*-)?${id}/?$');
  const link = [...main.querySelectorAll('a[href*="/jobs/view/"]')].find(element => {
    if (!(element.compareDocumentPosition(about) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
    let address = null;
    // Where the link leads as the browser resolves it: a page may name
    // another site as the base of its relative links.
    try { address = new URL(element.href); } catch { return false; }
    return address.origin === 'https://www.linkedin.com' && own.test(address.pathname);
  });
  return link ? link.href : null;
})()`;
const paneSelected = id => `(new URLSearchParams(window.location.search).get('currentJobId') === '${id}' && ` +
  `Boolean(${paneLink(id)}))`;
const jobShown = (root, selected) => `(() => { const main = ${root}; return Boolean(main) && (${selected}); })()`;

// The part of a job that is on screen, where the pointer rests while reading.
const readArea = root => `(() => {
  const main = ${root};
  if (!main) return null;
  const box = main.getBoundingClientRect();
  const left = Math.max(0, box.left), upper = Math.max(0, box.top);
  const right = Math.min(window.innerWidth, box.right), lower = Math.min(window.innerHeight, box.bottom);
  return right - left > 80 && lower - upper > 80 ?
    {x: left, y: upper, width: right - left, height: lower - upper} : null;
})()`;

async function expand(root, selected) {
  const expansion = await findExpander(root, selected);
  if (!expansion.expander) return expansion;
  // "Show more" may be below the fold: scroll to it with the wheel, then press it.
  let target = expansion.expander;
  const area = await evaluate(readArea(root));
  if (area) {
    await pointerInto(area);
    for (let turn = 0; turn < 14 && (target.y < 70 || target.y + target.height > target.viewportHeight - 40); turn++) {
      const down = target.y + target.height > target.viewportHeight - 40;
      const burst = wheelBurst(rng, { mayReverse: false });
      await turnWheel({ ...burst, notches: down ? burst.notches : -burst.notches });
      await pause(Math.min(burst.pauseMs, 900));
      await afterWheelGlide();
      const again = await findExpander(root, selected);
      if (!again.expander) return again;
      target = again.expander;
    }
    target = await settledRect(async () => (await findExpander(root, selected)).expander ?? null);
    if (!target) return await findExpander(root, selected);
  }
  // Before the press there was exactly one collapsed control in the description
  // and it was this one. Once it no longer reads "more", it has been opened; the
  // description is still refused later if any part of it is left collapsed.
  if (target.width > 4 && target.height > 4 && target.y >= 0 && target.y + target.height <= target.viewportHeight) {
    const clicked = await clickAt(targetPoint(rng, target),
      async at => (await findExpander(root, selected, at)).expander?.hit === true);
    if (clicked) {
      await pause(between(rng, 450, 1100));
      const after = await findExpander(root, selected);
      if (after.boundaryKnown !== true) return after;
      if (!after.expander) return { boundaryKnown: true, expanded: true };
    }
  }
  // The pointer could not open it: it is covered, off screen or did not
  // respond. Nothing presses it another way. The description is then read as
  // it stands, and taken only if the page already holds the rest of it.
  return await findExpander(root, selected);
}

// Finds the one "show more" control inside the description without touching it.
async function findExpander(root, selected, point = null) {
  const expansion = await evaluate(String.raw`(() => {
    const main = ${root};
    if (!main || !(${selected})) return {boundaryKnown: false};
    const headings = [...main.querySelectorAll('h2')];
    const aboutHeadings = headings.filter(element =>
      (element.innerText || '').trim() === 'About the job');
    if (aboutHeadings.length !== 1) return {boundaryKnown: false};
    const aboutIndex = headings.indexOf(aboutHeadings[0]);
    const nextHeading = headings[aboutIndex + 1];
    if (!nextHeading) return {boundaryKnown: false};
    const range = document.createRange();
    range.setStartAfter(aboutHeadings[0]);
    range.setEndBefore(nextHeading);
    const visible = element => Boolean(element.getClientRects().length) &&
      getComputedStyle(element).visibility !== 'hidden';
    // Every control in the description, a button element or one marked as a
    // button: exactly one, and it must be "… more", or nothing is pressed.
    const collapsed = [...main.querySelectorAll('button, [role="button"], [aria-expanded="false"]')]
      .filter(element => visible(element) && range.intersectsNode(element));
    const expanders = collapsed.filter(element =>
      /^(?:…\s*)?(?:more|show more|see more)$/i.test(
        (element.innerText || element.getAttribute('aria-label') || '').trim()));
    if (collapsed.length === 0) return {boundaryKnown: true, expanded: false};
    // A link marked as a button, or a control holding or held by a link,
    // could take the page elsewhere: it is not pressed.
    const navigable = element => Boolean(element.closest('a[href], area[href]') ||
      element.querySelector('a[href], area[href]'));
    if (collapsed.length !== 1 || expanders.length !== 1 || navigable(expanders[0])) {
      return {boundaryKnown: true, expansionAmbiguous: true};
    }
    // The reader presses it with the pointer; this only says where it is and
    // whether it is what lies under a given point, and not a link.
    const box = expanders[0].getBoundingClientRect();
    const aim = ${point ? JSON.stringify({ x: point.x, y: point.y }) : 'null'};
    const under = aim ? document.elementFromPoint(aim.x, aim.y) : null;
    return {boundaryKnown: true, expanded: false,
      expander: {x: box.x, y: box.y, width: box.width, height: box.height,
        viewportHeight: window.innerHeight,
        hit: Boolean(under && expanders[0].contains(under) && !under.closest('a[href], area[href]'))}};
  })()`);
  return expansion;
}

async function extract(auth, expansion, root, selected) {
  return {auth, ...(await evaluate(String.raw`(() => {
    const main = ${root};
    const selectedJob = Boolean(main) && (${selected});
    const headings = main ? [...main.querySelectorAll('h2')] : [];
    const aboutHeadings = headings.filter(element =>
      (element.innerText || '').trim() === 'About the job');
    const aboutIndex = aboutHeadings.length === 1 ? headings.indexOf(aboutHeadings[0]) : -1;
    const aboutHeading = aboutIndex >= 0 ? aboutHeadings[0] : null;
    const nextHeading = aboutIndex >= 0 ? headings[aboutIndex + 1] : null;
    const companyLabelCandidate = main?.querySelector('[aria-label^="Company, "]');
    const companyLabel = selectedJob && aboutHeading && companyLabelCandidate &&
      (companyLabelCandidate.compareDocumentPosition(aboutHeading) & Node.DOCUMENT_POSITION_FOLLOWING) ?
      companyLabelCandidate : null;
    const paragraphs = main ? [...main.querySelectorAll('p')]
      .filter(element => (element.innerText || '').trim()) : [];
    const companyParagraph = companyLabel?.querySelector('p');
    const companyIndex = companyParagraph ? paragraphs.indexOf(companyParagraph) : -1;
    const legacyTitle = selectedJob ? main?.querySelector('h1')?.innerText.trim() : '';
    const title = legacyTitle || (companyIndex >= 0 ? paragraphs[companyIndex + 1]?.innerText.trim() : '');
    const company = (selectedJob ? main?.querySelector('.job-details-jobs-unified-top-card__company-name a, .jobs-unified-top-card__company-name a')?.innerText.trim() : '') ||
      companyParagraph?.innerText.trim();
    const beforeAbout = element => Boolean(aboutHeading &&
      (element.compareDocumentPosition(aboutHeading) & Node.DOCUMENT_POSITION_FOLLOWING));
    const visible = element => Boolean(element.getClientRects().length) &&
      getComputedStyle(element).visibility !== 'hidden';
    const cleanHeaderText = element => (element.innerText || '').replace(/\s+/g, ' ').trim();
    const workModePattern = /(?:^|\s)(?:on[\s-]?site|hybrid|remote)(?:\s|$)/i;
    // Preserve the visible source wording. Exact header badges are preferred;
    // named workplace/insight selectors cover LinkedIn's old and new top cards.
    // Nothing is inferred from the search filter or the location string.
    const exactWorkMode = main ? [...main.querySelectorAll('span, button, li')]
      .filter(element => beforeAbout(element) && visible(element) &&
        /^(?:on[\s-]?site|hybrid|remote)$/i.test(cleanHeaderText(element))) : [];
    const namedWorkMode = main ? [...main.querySelectorAll([
      '.job-details-jobs-unified-top-card__workplace-type',
      '.jobs-unified-top-card__workplace-type',
      '[aria-label*="workplace type" i]',
      '.job-details-jobs-unified-top-card__job-insight',
      '.jobs-unified-top-card__job-insight',
    ].join(','))].filter(element => beforeAbout(element) && visible(element)) : [];
    const workMode = [...exactWorkMode, ...namedWorkMode]
      .map(cleanHeaderText)
      .find(text => text.length > 0 && text.length <= 120 && workModePattern.test(text)) || '';
    let structuredDescription = '';
    let readCollapsed = false;
    if (selectedJob && aboutHeading && nextHeading &&
        ${expansion.boundaryKnown === true && expansion.expansionAmbiguous !== true}) {
      const range = document.createRange();
      range.setStartAfter(aboutHeading);
      range.setEndBefore(nextHeading);
      const visible = element => Boolean(element.getClientRects().length) &&
        getComputedStyle(element).visibility !== 'hidden';
      const stillCollapsed = [...main.querySelectorAll('button, [role="button"], [aria-expanded="false"]')]
        .some(element => visible(element) && range.intersectsNode(element) &&
          (/^(?:…\s*)?(?:more|show more|see more)$/i.test(
            (element.innerText || element.getAttribute('aria-label') || '').trim()) ||
           element.getAttribute('aria-expanded') === 'false'));
      // A collapsed description often has its whole text in the page already,
      // only not shown: a hidden block, or a box that cuts it off. That text
      // is read as it stands, with nothing pressed. When nothing in the page
      // holds the rest, the description is not taken at all. A few hidden
      // words (a label for screen readers) are not the rest of a description.
      const heldBack = stillCollapsed && [...main.querySelectorAll('*')].some(element => {
        if (!range.intersectsNode(element) || element.contains(aboutHeading) || element.contains(nextHeading) ||
            element.closest('button, [role="button"], script, style, noscript') ||
            (element.textContent || '').trim().length < 60) return false;
        const style = getComputedStyle(element);
        if (!element.getClientRects().length) return true;
        return element.clientHeight >= 16 &&
          ((/^(hidden|clip)$/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 8) ||
           !['', 'none'].includes(style.webkitLineClamp || ''));
      });
      readCollapsed = heldBack;
      if (!stillCollapsed || heldBack) {
        const fragment = range.cloneContents();
        fragment.querySelectorAll('button, [role="button"], script, style, noscript').forEach(element => element.remove());
        const blocks = new Set(['P', 'LI', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE',
          'DIV', 'SECTION', 'ARTICLE', 'UL', 'OL']);
        const render = node => {
          if (node.nodeType === Node.TEXT_NODE) return node.nodeValue || '';
          if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return '';
          if (node.nodeName === 'BR') return '\n';
          const content = [...node.childNodes].map(render).join('');
          return blocks.has(node.nodeName) ? '\n' + content + '\n' : content;
        };
        const text = render(fragment).split('\n')
          .map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
        if (text.length >= 200 && text.length <= 100000) structuredDescription = text;
      }
    }
    const description = structuredDescription;
    const legacyLocation = selectedJob ? main?.querySelector('.job-details-jobs-unified-top-card__primary-description-container, .jobs-unified-top-card__bullet')?.innerText.trim() : '';
    const location = legacyLocation || (companyIndex >= 0 ?
      (paragraphs[companyIndex + 2]?.innerText || '').split(' · ')[0].trim() : '');
    return {title, company, description, location, workMode, sourceUrl: window.location.href,
      // True when the description was read without opening "show more".
      readCollapsed: Boolean(description) && readCollapsed,
      words: description ? description.split(/\s+/).length : 0,
      closed: selectedJob && /no longer accepting applications/i.test(main?.innerText || '')};
  })()`))};
}

// How far the job's text has been scrolled and how much is left below.
const scrollState = root => `(() => {
  const main = ${root};
  if (!main) return null;
  let box = main;
  while (box && !(box.scrollHeight > box.clientHeight + 8 &&
      /^(auto|scroll)$/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
  box = box || document.scrollingElement;
  return box ? {top: box.scrollTop, left: Math.max(0, box.scrollHeight - box.clientHeight - box.scrollTop)} : null;
})()`;

/**
 * Keeps the job on screen for as long as a person would need for that much
 * text. A glance looks at the top part; otherwise the reader works down the
 * text with the wheel in uneven steps, sometimes back up, spread over the
 * reading time, and stops scrolling when there is nothing left to scroll.
 */
async function readThrough(root, words) {
  // What follows the reading needs a moment too: more when the worker set no deadline of its own.
  const afterMs = budgetBound ? 4_000 : 25_000;
  const budget = Math.max(3_200, Math.min(150_000, readBudgetMs, operationDeadline - now() - afterMs));
  const plan = readingPlan(rng, { words, maximumMs: budget });
  if (paceScale <= 0) return plan.mode;
  const until = now() + plan.totalMs * paceScale;
  const area = await evaluate(readArea(root));
  if (area) await pointerInto(area);
  await pause(thinkDelay(rng));
  let state = area ? await evaluate(scrollState(root)) : null;
  const share = plan.mode === 'glance' ? between(rng, 0.15, 0.6) : between(rng, 0.85, 1);
  const goal = state ? state.top + state.left * share : 0;
  while (state && now() < until && goal - state.top >= 60 && state.left >= 8) {
    await turnWheel(wheelBurst(rng));
    // Spread what is left to scroll over the time that is left to read.
    const burstsLeft = Math.max(1, (goal - state.top) / 220);
    const each = (until - now()) / paceScale / burstsLeft;
    await pause(Math.min(Math.max(250, each * between(rng, 0.5, 1.5)), Math.max(0, until - now()) / paceScale));
    await afterWheelGlide();
    state = await evaluate(scrollState(root));
  }
  // The rest of the time the job simply stays on screen.
  if (until > now()) await wait(until - now());
  return plan.mode;
}

async function readJob(auth, root, selected) {
  const expansion = await expand(root, selected);
  const job = await extract(auth, expansion, root, selected);
  const reading = await readThrough(root, job.description ? job.words : 0);
  const evidence = { ...job, reading };
  // The word count only sets the reading time; it is not part of the evidence.
  delete evidence.words;
  return evidence;
}

/**
 * Reads one job, and opens it once. When its card is in the result list on
 * screen, it is opened from there with the pointer, the way a person does.
 * When a click on its title is not possible, the job's own address is opened
 * instead. A click that was made but did not show the job was this command's
 * one opening: the job comes back unread, and whether its address is opened as
 * well (`byAddress`, a second opening) is for the worker to decide and count.
 * After two such clicks in a row the reader stops trying the list for the rest
 * of the session. Nothing is opened after a refusal.
 */
async function details(id, byAddress = false) {
  const fromList = 'none';
  if (!byAddress && listFailures < 2) {
    const tried = await openJob(id);
    if (tried.opened) {
      listFailures = 0;
      return { ...tried, fromList: 'opened' };
    }
    if (tried.clicked) {
      listFailures += 1;
      return { auth: tried.auth, fromList: tried.reason, leftResults: tried.leftResults, unread: true };
    }
  }
  await navigate('https://' + linkedinHost + '/jobs/view/' + id + '/');
  const auth = await authenticate();
  if (!auth.authenticated) return { auth, fromList };
  return { ...(await readJob(auth, PAGE_ROOT, pageSelected(id))), via: 'page', fromList };
}

// The title link of a result card, only when its address is this job's. A card
// whose title leads anywhere else is never clicked.
const ownTitleLink = id => `(() => {
  const title = card.querySelector('a.job-card-list__title--link, a.job-card-container__link, a[href*="/jobs/view/"]');
  if (!title) return null;
  let address = null;
  // As the browser resolves it, the way a click would follow it.
  try { address = new URL(title.href); } catch { return null; }
  return address.origin === location.origin &&
    new RegExp('^/jobs/view/(?:[^/?#]*-)?${id}/?$').test(address.pathname) ? title : null;
})()`;

// Where one result card is, and the list it scrolls in.
const cardPosition = id => `(() => {
  const card = document.querySelector('li[data-occludable-job-id="${id}"]') ||
    document.querySelector('.job-card-container[data-job-id="${id}"]');
  if (!card) return {found: false};
  let list = card.parentElement;
  while (list && !(list.clientHeight > 0 && /^(auto|scroll)$/.test(getComputedStyle(list).overflowY))) list = list.parentElement;
  const frame = !list || list === document.scrollingElement ?
    {top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth} : list.getBoundingClientRect();
  const upper = Math.max(0, frame.top), lower = Math.min(window.innerHeight, frame.bottom);
  const box = card.getBoundingClientRect();
  const link = ${ownTitleLink(id)};
  const linkBox = link?.getClientRects().length ? link.getBoundingClientRect() : null;
  const middle = box.top + box.height / 2;
  return {found: true, inView: box.height > 8 && middle > upper + 24 && middle < lower - 24,
    above: middle <= upper + 24,
    card: {x: box.x, y: box.y, width: box.width, height: box.height},
    link: linkBox && linkBox.width > 8 && linkBox.height > 8 &&
        linkBox.top >= upper && linkBox.bottom <= lower ?
      {x: linkBox.x, y: linkBox.y, width: linkBox.width, height: linkBox.height} : null,
    area: {x: Math.max(0, frame.left), y: upper,
      width: Math.min(window.innerWidth, frame.right) - Math.max(0, frame.left), height: lower - upper}};
})()`;

// True when the requested job's own title link is what lies under a point, so
// the click cannot land on a control inside the card (dismiss, save), on
// another link, or on something that covers it.
const titleUnderPoint = (id, point) => `(() => {
  const card = document.querySelector('li[data-occludable-job-id="${id}"]') ||
    document.querySelector('.job-card-container[data-job-id="${id}"]');
  if (!card) return false;
  const link = ${ownTitleLink(id)};
  const top = document.elementFromPoint(${point.x}, ${point.y});
  return Boolean(link && top && link.contains(top) && top.closest('a') === link);
})()`;

const selectedJobState = `({current: new URLSearchParams(window.location.search).get('currentJobId'),
  pathname: window.location.pathname})`;

/**
 * Opens a job the way a person does from the result list: scroll its card into
 * view, move the pointer to it and click. `opened: false` means the click was
 * not possible or did not show the job; the worker then opens the job's own
 * address later instead.
 */
async function openJob(id) {
  const where = await evaluate(selectedJobState);
  if (!/^\/jobs\/search\/?$/.test(where?.pathname || '')) return { opened: false, clicked: false, reason: 'not_on_results' };
  let position = await evaluate(cardPosition(id));
  if (!position.found) return { opened: false, clicked: false, reason: 'card_missing' };
  for (let turn = 0; turn < 40 && !position.inView; turn++) {
    if (!(position.area?.width > 40 && position.area?.height > 40)) return { opened: false, clicked: false, reason: 'list_not_on_screen' };
    await pointerInto(position.area);
    const burst = wheelBurst(rng, { mayReverse: false });
    await turnWheel({ ...burst, notches: position.above ? -burst.notches : burst.notches });
    await pause(Math.min(burst.pauseMs, 1100));
    await afterWheelGlide();
    position = await evaluate(cardPosition(id));
    if (!position.found) return { opened: false, clicked: false, reason: 'card_missing' };
  }
  if (!position.inView) return { opened: false, clicked: false, reason: 'card_not_reachable' };
  const link = await settledRect(async () => (await evaluate(cardPosition(id))).link ?? null);
  if (!link) return { opened: false, clicked: false, reason: 'title_link_missing' };
  const clicked = await clickAt(targetPoint(rng, link),
    async at => await evaluate(titleUnderPoint(id, at)));
  if (!clicked) return { opened: false, clicked: false, reason: 'title_link_covered' };
  let state = { current: null, pathname: '/jobs/search/' };
  const onResults = () => /^\/jobs\/search\/?$/.test(state.pathname);
  await pause(thinkDelay(rng));
  await until(async () => {
    // The page may be changing under the look; ask again.
    state = await evaluate(selectedJobState).catch(() => state);
    return state.current === id || !onResults();
  }, 10_000);
  // The click may have opened the job's own page, or something else entirely,
  // instead of the pane beside the list.
  const ownPage = state.pathname === '/jobs/view/' + id + '/';
  const leftResults = !onResults();
  if (leftResults) await pageLoaded();
  const auth = await authenticate();
  if (!auth.authenticated) return { opened: true, clicked: true, leftResults, auth };
  if (ownPage) {
    return { opened: true, clicked: true, leftResults, ...(await readJob(auth, PAGE_ROOT, pageSelected(id))), via: 'page' };
  }
  if (state.current !== id) return { opened: false, clicked: true, leftResults, auth, reason: 'job_not_selected' };
  const shown = await until(async () => await evaluate(jobShown(PANE_ROOT, paneSelected(id))), 9_000);
  if (!shown) return { opened: false, clicked: true, leftResults, auth, reason: 'pane_not_ready' };
  const job = await readJob(auth, PANE_ROOT, paneSelected(id));
  // The pane must still link to this job. Its address is then the job's own
  // plain one, never the search page's or the pane link as written, which
  // may carry the title before the number and tracking after it.
  if (!(await evaluate(paneLink(id)))) return { opened: false, clicked: true, leftResults, auth, reason: 'pane_changed' };
  const sourceUrl = 'https://' + linkedinHost + '/jobs/view/' + id + '/';
  return { opened: true, clicked: true, leftResults, ...job, sourceUrl, via: 'pane' };
}

// Told to end and asked nothing more: after aloneMs the reader closes its tab
// and ends by itself. Every question the worker still asks starts that time
// again, so the reader never leaves in the middle of the worker's ending.
let aloneTimer = null;
function waitAlone() {
  clearTimeout(aloneTimer);
  aloneTimer = setTimeout(() => {
    close().catch(() => false).then(() => process.exit(1));
  }, aloneMs);
  aloneTimer.unref();
}

/**
 * Told to end, by a signal. Whatever is running stops where it is: its waits
 * end, and everything it asked of the browser and was not yet answered is
 * given up, a page it asked for included. At most the one event that was
 * already on its way reaches the page (guard), and nothing more is asked of
 * the browser except for the worker's last question and for closing the tab.
 */
function endOnSignal() {
  if (ending) return;
  ending = true;
  // The worker's last question or its closing is already being answered: it
  // goes on in its own short time.
  if (!lastWords) stopNow('reader_ending');
  waitAlone();
}
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, endOnSignal);

/**
 * Closes the reader's tab and says whether the browser confirmed it is gone.
 * True only on evidence: the browser's own list of tabs was answered and no
 * longer has it, or the browser itself said the tab was destroyed, or the
 * reader never had a tab and never asked for one. A connection that ended
 * proves nothing, and neither does the browser saying it will close the tab.
 * A tab that was asked for and never named (the answer was lost) is looked
 * for by the address only it was opened with; if it cannot be found, nobody
 * can say it does not exist, and the closing is not confirmed. Nothing is
 * pressed or opened for this.
 */
async function close(until = now() + closeMs) {
  lastWords = true;
  clearTimeout(aloneTimer);
  if (tabClosed) {
    socket?.close();
    return true;
  }
  let confirmed = (!targetId && !tabAsked) || tabDestroyed;
  if (!confirmed && socket?.readyState === WebSocket.OPEN) {
    budgetBound = false;
    commandDeadline = operationDeadline = until;
    /** The browser's own list of tabs, or null when it did not give one. */
    const listed = async () => {
      try {
        const { targetInfos } = await cdp('Target.getTargets', {}, false);
        return Array.isArray(targetInfos) ? targetInfos : null;
      } catch {
        return null;
      }
    };
    if (!targetId) {
      targetId = tabNamed ?? (await listed())?.find(target => target?.url === tabMarker)?.targetId ?? undefined;
    }
    if (targetId) {
      operationDeadline = now() + (until - now()) * 0.6;
      await cdp('Target.closeTarget', { targetId }, false).catch(() => null);
      operationDeadline = until;
      // The browser may take a moment to drop the tab from its list.
      for (let look = 0; look < 8 && !confirmed && now() < until; look++) {
        if (look > 0) await sleep(testMode || virtualClock ? 0 : 150);
        if (tabDestroyed) confirmed = true;
        else if (socket.readyState !== WebSocket.OPEN) break;
        else {
          const targets = await listed();
          confirmed = tabDestroyed || (targets !== null && !targets.some(target => target?.targetId === targetId));
        }
      }
    }
  }
  if (confirmed) tabClosed = true;
  socket?.close();
  return confirmed;
}

/** What the page on screen says about the account, read without touching it; null when it would not say. */
async function pageEvidence(until = Math.min(operationDeadline - 1_000, now() + lookAgainMs)) {
  // A reader that was told to end asks the page nothing for a command that
  // was running: the worker's last question, which follows, has its own time.
  if (ending && !lastWords) return null;
  let auth = null;
  for (let look = 0; look < LOOK_TRIES && !auth && now() < until; look++) {
    auth = await evaluate(AUTH, Math.max(1, Math.min(lookMs, until - now()))).catch(() => null);
    if (!auth && now() < until) await sleep(testMode || virtualClock ? 0 : 500);
  }
  observeLook(auth);
  return auth ? authEvidence(auth) : null;
}

const NOBODY = { authenticated: false, challenge: false, identities: [], linkedin: true };

/**
 * What a reading command answers once the reading has stopped for good.
 *
 * After sign-in trouble: what the page said about the account, read once,
 * with nothing that was read on the way (no result, no job). A page that asked
 * for a sign-in or a check stays one in this answer whatever it shows by now,
 * and a refusal that came as well is named beside it. After a refusal alone:
 * that it was refused, and what the page on screen says about the account
 * (reading the page makes no request, and a check shown with the refusal has
 * to reach the worker, because a check needs the owner). After a page the
 * reader could not make out: that, and nothing else.
 *
 * Nothing is opened, pressed or scrolled for it, and later commands answer
 * the same. `look: false` reads nothing from the page either (the tab is
 * closed, or closing).
 */
async function troubleResult({ look = true, until = undefined } = {}) {
  const nothing = { items: [], exhausted: false, fullyLoaded: false };
  if (look && pageOpened && !readingEvidence.signIn && readingEvidence.refused && !readingEvidence.refusalAuth) {
    readingEvidence.refusalAuth = await pageEvidence(until);
  }
  if (look && readingEvidence.signIn && !readingEvidence.signIn.auth) {
    const shown = await pageEvidence(until);
    const stop = readingEvidence.signIn;
    stop.auth ??= { ...NOBODY, ...(shown ?? {}), ...(stop.pathname ? { pathname: stop.pathname } : {}),
      authenticated: false, challenge: true };
  }
  const stop = readingEvidence.signIn;
  if (stop) {
    return { signInStop: true, ...(readingEvidence.refused ? { refused: true } : {}), kind: stop.kind,
      auth: stop.auth ?? { ...NOBODY, challenge: true, pathname: stop.pathname }, ...nothing, stopReason: 'authentication_required' };
  }
  if (readingEvidence.refused) return { refused: true, auth: readingEvidence.refusalAuth ?? NOBODY, ...nothing, stopReason: 'refused' };
  if (backoff()) return { backoff: backoff(), ...nothing, stopReason: 'source_backoff' };
  return { stateUnknown: true, auth: NOBODY, ...nothing, stopReason: 'page_state_unknown' };
}

/**
 * The look the worker's last question takes, and closing once more: is the
 * page a check now, and is the browser still in the session the name was read
 * in? Trouble it finds is kept like any other (see stopped). Returns 'none'
 * when there is no page of a reading to look at, 'answered' when the look was
 * answered, and 'unanswered' when it was not: an unanswered look is never
 * "nothing seen". Missing account navigation means a sign-out only when the
 * reading would otherwise end clear. After a refusal, slow or failing answers
 * or a page the reader could not make out, it still looks for a check, a
 * sign-in page, a missing or changed session cookie or another account's name.
 */
async function lookAtTheEnd(forMs) {
  if (!reading || !pageOpened) return 'none';
  const until = now() + forMs;
  const stoppedOtherwise = () => readingEvidence.refused > 0 || readingEvidence.unknown || backoff() !== null;
  let missingShell = false;
  for (let tries = 0; tries < LOOK_TRIES && now() < until; tries++) {
    if (readingEvidence.signIn?.rank === 4) return 'answered';
    try {
      const { page, cookie } = await lookOnce(LOOK, until - now());
      if (page && cookie.answered) {
        if (readingEvidence.signIn || page.shell || stoppedOtherwise()) return 'answered';
        missingShell = true;
      }
    } catch {
      // lookOnce kept any conclusive half before reporting the interruption.
    }
    if (now() < until) await sleep(Math.min(lookPauseMs, until - now()));
  }
  if (missingShell && !readingEvidence.signIn && !stoppedOtherwise()) noteSessionLost(null);
  return readingEvidence.signIn ? 'answered' : 'unanswered';
}

const READING_OPERATIONS = new Set(['search', 'details', 'open_job']);

const input = readline.createInterface({ input: process.stdin });
try {
  for await (const line of input) {
    operationDeadline = now() + operationBudgetMs;
    commandDeadline = now() + commandBudgetMs;
    budgetBound = false;
    pace = newPaceLog();
    response = newResponseLog();
    try {
      if (line.length > 64000) throw new Error('browser_request_too_large');
      const command = JSON.parse(line);
      readBudgetMs = Number.isFinite(command.readBudgetMs) ? Math.max(3_200, Math.min(150_000, command.readBudgetMs)) : 150_000;
      lastWords = command.op === 'close' || command.op === 'acknowledge';
      if (lastWords) clearTimeout(aloneTimer);
      // A reading tells each command how long it has. The command ends by
      // then and says so; it never acts on the page afterwards.
      if (!lastWords && Number.isFinite(command.budgetMs) && command.budgetMs < operationBudgetMs) {
        budgetBound = true;
        operationDeadline = now() + Math.max(0, command.budgetMs);
        commandDeadline = operationDeadline + 1_000;
      }
      if (READING_OPERATIONS.has(command.op)) {
        reading = true;
        // Without the name of the account the worker expects, nothing is read.
        if (expectedAccount === null) throw new Error('expected_account_missing');
      }
      // Told to end: nothing but the worker's last question and closing the tab.
      if (ending && !lastWords) throw new Error('reader_ending');
      let result;
      if (command.op === 'close') {
        // The worker ends the session. The page is looked at once more, the
        // tab is closed, and the answer says whether the browser confirmed
        // it is gone, and what trouble the reader has seen: also what came
        // after the last question and while the tab was closing.
        const allowed = Number.isFinite(command.budgetMs) ? Math.max(0, Math.min(closeMs * 1.25, command.budgetMs)) : closeMs * 1.25;
        const until = now() + allowed;
        operationDeadline = commandDeadline = until;
        const lastLook = await lookAtTheEnd(allowed * 0.2);
        // What the page says of the account can only be read while the tab is there.
        if (stopped()) await troubleResult({ until: now() + allowed * 0.15 }).catch(() => null);
        const closed = await close(Math.min(until, now() + closeMs));
        const trouble = stopped() ? await troubleResult({ look: false }) : {};
        emit({ ok: true, result: { closed, lastLook, ...trouble, _response: responseSnapshot() } });
        break;
      }
      else if (command.op === 'acknowledge') {
        // The worker's last question before it ends the session: did LinkedIn
        // refuse anything, or did the page turn into a sign-in page or a
        // check, since the last answer? The page is looked at once more;
        // nothing on it is touched. A look that got no answer is said to be
        // unanswered, never clear.
        const allowed = Number.isFinite(command.budgetMs) ? Math.max(0, Math.min(lastQuestionMs, command.budgetMs)) : lastQuestionMs;
        operationDeadline = commandDeadline = now() + allowed;
        const lastLook = await lookAtTheEnd(allowed * 0.5);
        result = stopped() ? { ...(await troubleResult()), lastLook }
          : lastLook === 'unanswered' ? { unanswered: true } : { clear: true };
        if (ending) waitAlone();
      }
      else if (stopped() && command.op !== 'connect') {
        // Refused or stopped earlier, perhaps between commands: nothing more is done.
        result = await troubleResult();
      }
      else try {
      // The page may have turned into a sign-in page or a check, or left the
      // session, while the reader was idle: looked at before anything is
      // read, opened or pressed.
      if (READING_OPERATIONS.has(command.op) && pageOpened) await clearToAct({ forPage: true });
      if (command.op === 'connect' && !socket) {
        expectedAccount = typeof command.expectedAccount === 'string' && fold(command.expectedAccount)
          ? fold(command.expectedAccount) : null;
        result = await connect(
          command.endpoint,
          command.dedicatedProfile === true,
          command.blockMedia === true,
        );
      }
      else if (command.op === 'login') {
        // Undo a desktop-sized check so the live view fits the phone again.
        await cdp('Emulation.clearDeviceMetricsOverride').catch(() => {});
        // LinkedIn picks the sign-in page's language itself, as for any visitor.
        await navigate('https://' + linkedinHost + '/login');
        // What the wait for the form saw instead, if anything: the worker's
        // first look when it has to see the sign-in happen.
        const earlier = await signInFormDrawn();
        result = {loginPage: true, ...(earlier ? {earlier} : {})};
      }
      else if (command.op === 'probe') {
        // A sign-in that has to be seen asks what a page it could not accept
        // showed: read in the look that judged it, and kept only for such a page.
        const withPage = !reading && command.pageFacts === true;
        result = await authenticate({ withPage });
        if (withPage && result.authenticated) {
          const { signInPage: _shown, accountNavigation: _navigation, ...rest } = result;
          void _shown; void _navigation;
          result = rest;
        } else if (withPage) result = { ...result, signInPage: result.signInPage ?? null };
      }
      // Before a sign-in that has to be seen to happen. Never in a reading.
      else if (command.op === 'forget_session' && !reading) result = await forgetSession();
      else if (command.op === 'reopen' && !reading) result = await reopenSignInTab();
      // After a sign-in on a phone-sized live view, read the account name the
      // way searches do: a desktop-sized page of LinkedIn Jobs.
      else if (command.op === 'desktop') {
        await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
        await navigate('https://' + linkedinHost + '/jobs/');
        await navigationDrawn();
        // A sign-in session that reads no account says what it found at each
        // step (`structure`): counts and yes/no answers, nothing else.
        diagnosis = reading ? null : { menu: null, attempts: 0 };
        try {
          result = await authenticate();
          if (diagnosis && !result.authenticated && !result.challenge) result = { ...result, structure: await signInStructure() };
        } finally {
          diagnosis = null;
        }
      }
      // What the browser itself reports, read on whatever page is open. Used
      // to check that timezone and language agree with the connection.
      else if (command.op === 'environment') {
        result = await evaluate(`({timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          languages: [...navigator.languages].slice(0, 6), utcOffsetMinutes: -new Date().getTimezoneOffset(),
          window: {width: window.outerWidth, height: window.outerHeight},
          screen: {width: screen.width, height: screen.height}})`);
      }
      else if (command.op === 'search') result = await search(command.url);
      else if (command.op === 'details' && /^\d{6,40}$/.test(command.jobId)) {
        result = await details(command.jobId, command.byAddress === true);
      }
      else if (command.op === 'open_job' && /^\d{6,40}$/.test(command.jobId)) result = await openJob(command.jobId);
      else throw new Error('unknown_browser_operation');
      // One more look before what was read is handed over. Nothing leaves the
      // reader unless the page still answers, is no check, and still shows
      // whose session it is, with the cookie the name was read with.
      if (READING_OPERATIONS.has(command.op) && !stopped()) await clearToAct();
      // A refusal or sign-in trouble that arrived while the command was ending
      // is reported in place of what the command read.
      if (stopped()) result = await troubleResult();
      } catch (error) {
        // A page that was replaced under the command can be why it failed, and
        // the page that replaced it may be a sign-in page or a check: looked
        // at once before the failure is reported, while the command has time.
        // A reader that was told to end leaves that look to the worker's last
        // question, which follows.
        if (reading && pageOpened && !stopped() && !ending) {
          const page = await evaluate(LOOK, lookMs).catch(() => null);
          observeLook(page);
        }
        // LinkedIn refused a request, or the page turned into a sign-in page
        // or a check, left the session or stopped answering, while the
        // command ran: it stopped there. That is what the worker is told,
        // whatever else went wrong.
        if (!stopped()) throw error;
        result = await troubleResult();
      }
      if (blockMedia && command.op !== 'connect') {
        result = { ...result, _resourceBlocking: await blockingSnapshot() };
      }
      if (command.op !== 'connect') result = { ...result, _pace: paceSnapshot(), _response: responseSnapshot() };
      emit({ok: true, result});
    } catch (error) {
      let reportedError = error;
      if (blockMedia) {
        try {
          await blockingSnapshot();
        } catch (blockingError) {
          reportedError = blockingError;
        }
      }
      // Never include provider messages, signed URLs, or page input values.
      const code = /^[a-z_]+$/.test(reportedError.message) ? reportedError.message : 'browser_failed';
      emit({ok: false, error: code,
        ...(diagnosticMethods.has(reportedError.cdpMethod) ? {browserDiagnostic: {
          method: reportedError.cdpMethod,
          category: code === 'browser_timeout' ? 'timeout' :
            code === 'browser_closed' ? 'connection_closed' : 'command_failed',
        }} : {}),
        ...(code === 'resource_blocking_failed' && reportedError.blockingFailure ?
          {diagnostic: reportedError.blockingFailure} : {})});
    }
  }
} finally { await close(); }
// The session is over and everything has been said: end now, once the last
// answer is written, instead of waiting for the browser to finish closing the
// connection. The worker reads a clean end as "the reader ended normally".
process.stdout.write('', () => process.exit(0));
