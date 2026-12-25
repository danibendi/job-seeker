// Fixed read-only LinkedIn DOM transport. No cookies/storage/password inspection.
// The signed CDP endpoint arrives on stdin and never appears in logs or argv.
//
// The reader opens job search and job pages only, the way one person browsing
// jobs would: whole pages, no added request headers or injected page scripts,
// real pointer and wheel input, and uneven waits (linkedin_pace.mjs). None of
// that makes it undetectable. LinkedIn's terms forbid automated reading, and it
// can still restrict the account.
import readline from 'node:readline';
import { between, clickHold, createRng, endOfListDelay, pointerPath, randomSeed, readingPlan,
  settleDelay, summarize, targetPoint, thinkDelay, waitGroups, wheelBurst, whole } from './linkedin_pace.mjs';

let socket, sessionId, targetId;
let sequence = 0;
const pending = new Map();
const diagnosticMethods = new Set(['Target.getTargets', 'Target.createTarget',
  'Target.attachToTarget', 'Target.closeTarget', 'Page.enable', 'Page.navigate',
  'Network.enable', 'Fetch.enable', 'Fetch.failRequest', 'Fetch.continueRequest', 'Runtime.evaluate',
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
const WHEEL_NOTCH = 100;
// What the current command did, in numbers only: no page content.
let pace = newPaceLog();
let response = newResponseLog();
let pointer = null;
let viewport = null;
// The longest a job may stay on screen in the current command; the worker
// lowers it when little of the sitting is left.
let readBudgetMs = 150_000;
// Attempts in a row to open a job from the result list that did not show it.
let listFailures = 0;
let sessionIdentities = null;
const documentResponses = new Map();

function newPaceLog() {
  return { waits: [], wheelNotches: 0, wheelBackNotches: 0, pointerMoves: 0, clicks: 0, scriptClicks: 0, scriptScrolls: 0 };
}

function newResponseLog() {
  return { status: null, commitMs: null, complete: null, refused: 0, serverErrors: 0 };
}

function paceSnapshot() {
  return { waits: summarize(pace.waits), waitGroups: waitGroups(pace.waits),
    wheelNotches: pace.wheelNotches, wheelBackNotches: pace.wheelBackNotches,
    pointerMoves: pace.pointerMoves, clicks: pace.clicks, scriptClicks: pace.scriptClicks,
    scriptScrolls: pace.scriptScrolls };
}

/** Waits like a person would. Every wait in the reader goes through here. */
async function pause(ms) {
  await wait(ms * paceScale);
}

/** A wait that tests cannot shrink: the page needs this long whatever the pace. */
async function wait(ms) {
  const waited = Math.max(0, Math.round(ms));
  pace.waits.push(waited);
  if (waited > 0) await new Promise(resolve => setTimeout(resolve, waited));
}

// The browser glides to its new position for a moment after the wheel turns.
let lastWheelAt = 0;
async function afterWheelGlide() {
  if (testMode) return;
  const left = lastWheelAt + 190 - Date.now();
  if (left > 0) await wait(left);
}

/**
 * Looks at uneven intervals until `ready` says yes or patience runs out. The
 * page gets at least a second and a half whatever the pace, so a test that
 * shrinks the waits still gives the browser time to show the page.
 */
async function until(ready, patienceMs) {
  const deadline = Date.now() + (testMode ? 0 : Math.max(1_500, patienceMs * paceScale));
  for (;;) {
    if (await ready()) return true;
    if (Date.now() >= deadline || Date.now() >= operationDeadline - 5_000) return false;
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

async function cdp(method, params = {}, page = true, blockingTask = false) {
  return await new Promise((resolve, reject) => {
    const id = ++sequence;
    const methodTimeout = method === 'Page.navigate' ? navigateTimeoutMs : cdpTimeoutMs;
    const deadline = blockingTask ? commandDeadline : operationDeadline;
    const timeoutMs = Math.max(1, Math.min(methodTimeout, deadline - Date.now()));
    const timer = setTimeout(() => {
      pending.delete(id);
      const error = new Error('browser_timeout');
      error.cdpMethod = method;
      reject(error);
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer, method });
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
    if (message.method === 'Fetch.requestPaused' && message.sessionId === sessionId) {
      handlePausedRequest(message);
      return;
    }
    if (message.method === 'Network.responseReceived' && message.sessionId === sessionId) {
      observeResponse(message.params);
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
  if (!targetId) {
    ({ targetId } = await cdp('Target.createTarget', { url: 'about:blank' }, false));
  }
  ({ sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true }, false));
  await cdp('Page.enable');
  // Read-only: response codes show when LinkedIn refuses or slows down. No
  // header is added and no language or locale is forced; the hosted browser
  // sets both to match the connection's country.
  await cdp('Network.enable');
  blockMedia = shouldBlockMedia === true;
  if (blockMedia) {
    await cdp('Fetch.enable', {
      patterns: [...blockedTypes].map(resourceType => ({
        urlPattern: '*', resourceType, requestStage: 'Request',
      })),
    });
  }
  return { connected: true, reusedStartupTarget, mediaBlocking: blockMedia };
}

function observeResponse(params) {
  const status = params?.response?.status;
  if (!Number.isInteger(status)) return;
  if (params.type === 'Document' && typeof params.loaderId === 'string') {
    if (documentResponses.size > 50) documentResponses.clear();
    documentResponses.set(params.loaderId, status);
    return;
  }
  // The page's own background requests: a refusal or an error there is the
  // same signal as one on the page itself. Counted, never stored.
  let host = '';
  try { host = new URL(params.response.url).hostname; } catch { return; }
  if (host !== linkedinHost) return;
  if (status === 429 || status === 999) response.refused += 1;
  else if (status >= 500) response.serverErrors += 1;
}

async function evaluate(expression) {
  // Only a test names another host; a real session reads the expression as written.
  const source = linkedinHost === 'www.linkedin.com' ? expression : expression.replaceAll('www.linkedin.com', linkedinHost);
  const value = await cdp('Runtime.evaluate', { expression: source, returnByValue: true, awaitPromise: true });
  if (value.exceptionDetails) throw new Error('browser_dom_changed');
  return value.result.value;
}

async function measureViewport() {
  const size = await evaluate('({width: window.innerWidth, height: window.innerHeight})');
  viewport = Number.isFinite(size?.width) && Number.isFinite(size?.height) && size.width > 200 && size.height > 200
    ? { width: Math.floor(size.width), height: Math.floor(size.height) } : { width: 1280, height: 720 };
  return viewport;
}

async function mouse(type, point, extra = {}) {
  await cdp('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'none', buttons: 0,
    pointerType: 'mouse', ...extra });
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
 */
async function clickAt(point, onTarget) {
  await movePointer(point);
  await pause(thinkDelay(rng) * 0.45);
  if (!(await onTarget(pointer))) return false;
  await mouse('mousePressed', pointer, { button: 'left', buttons: 1, clickCount: 1 });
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
    lastWheelAt = Date.now();
  }
  if (direction < 0) pace.wheelBackNotches += count; else pace.wheelNotches += count;
}

/** Puts the pointer somewhere inside a rectangle, unless it is already there. */
async function pointerInto(rect) {
  const inside = pointer && pointer.x > rect.x + 4 && pointer.x < rect.x + rect.width - 4 &&
    pointer.y > rect.y + 4 && pointer.y < rect.y + rect.height - 4;
  if (!inside) {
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
  documentResponses.clear();
  const started = Date.now();
  const result = await cdp('Page.navigate', { url: url.href });
  if (result.errorText) throw new Error('browser_navigation_failed');
  const commitMs = Date.now() - started;
  const complete = await pageLoaded();
  response = { ...response, status: documentResponses.get(result.loaderId) ?? null, commitMs, complete };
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

// DOM interpretation here is structural extraction. Eligibility and relevance
// are model decisions performed later against full evidence and current policy.
const AUTH = String.raw`(() => {
  const path = location.pathname;
  const text = document.body.innerText;
  const linkedinOrigin = location.protocol === 'https:' && location.hostname === 'www.linkedin.com';
  const visible = element => Boolean(element.getClientRects().length) &&
    getComputedStyle(element).visibility !== 'hidden' &&
    element.getBoundingClientRect().width > 1 && element.getBoundingClientRect().height > 1;
  const legacyNav = document.querySelector('.global-nav, nav[aria-label="Primary Navigation"]');
  const legacyNames = legacyNav ? [...legacyNav.querySelectorAll('img.global-nav__me-photo, .global-nav__me img')]
    .map(e => e.getAttribute('alt')?.trim()).filter(Boolean) : [];
  const modernNav = [...document.querySelectorAll('header nav')].find(nav => {
    const labels = new Set([...nav.querySelectorAll('a, button')]
      .filter(visible)
      .map(element => (element.getAttribute('aria-label') || element.innerText || '')
        .split(',')[0].trim().replace(/^\d+\s+/, ''))
      .filter(Boolean));
    return ['Home', 'My Network', 'Jobs', 'Messaging', 'Notifications', 'Me']
      .every(label => labels.has(label));
  });
  const menus = [...document.querySelectorAll('[role="menu"]')].filter(visible);
  const accountMenus = menus.filter(menu => {
    const lines = (menu.innerText || '').split(/\n+/).map(line => line.trim()).filter(Boolean);
    return lines.includes('Sign out') && Boolean(menu.querySelector('a[href*="/in/"]'));
  });
  const modernNames = [...new Set(accountMenus
    .flatMap(menu => [...menu.querySelectorAll('a[href*="/in/"]')])
    .filter(link => {
      if (!visible(link)) return false;
      try {
        const url = new URL(link.href, location.origin);
        return url.origin === 'https://www.linkedin.com' && /^\/in\/[^/]+\/?$/.test(url.pathname);
      } catch { return false; }
    })
    .map(link => (link.innerText || '').split(/\n+/).map(line => line.trim()).find(Boolean) || '')
    .filter(name => name && !/^(view profile|sign out)$/i.test(name) && name.length <= 120))];
  const identities = [...new Set([...legacyNames, ...modernNames])];
  const modernMeButtons = modernNav ? [...modernNav.querySelectorAll('button')]
    .filter(button => visible(button) && (button.innerText || '').trim() === 'Me').length : 0;
  const modernAuthenticated = Boolean(modernNav) && accountMenus.length === 1 && modernNames.length === 1;
  const restriction = /temporarily restricted|unusual activity|security verification|too many requests/i;
  const restrictionSurfaces = [...document.querySelectorAll(
    '[role="alert"], [role="dialog"], .global-alert, .artdeco-toast-item, .artdeco-inline-feedback'
  )].filter(visible);
  const challenge = /checkpoint|challenge|authwall|login|signup/.test(path) ||
    [...document.querySelectorAll('iframe[src*="captcha"], #captcha-internal')].some(visible) ||
    restrictionSurfaces.some(element => restriction.test(element.innerText || '')) ||
    (!legacyNav && !modernNav && restriction.test(text));
  return {authenticated: linkedinOrigin && !challenge && (Boolean(legacyNav) || modernAuthenticated),
          challenge, identities, pathname: path, title: document.title, linkedin: linkedinOrigin,
          needsAccountMenu: linkedinOrigin && !challenge && Boolean(modernNav) &&
            modernNames.length === 0 && modernMeButtons === 1};
})()`;

function shouldRetryMissingAuth(auth) {
  return auth.authenticated === false && auth.challenge === false &&
    /^\/jobs(?:\/?|\/search\/?|\/view\/\d{6,40}\/?)$/.test(auth.pathname || '');
}

// Where the account ("Me") button is, when exactly one is visible, and whether
// it is what lies under a given point.
const meButton = (point = null) => `(() => {
  const visible = element => Boolean(element.getClientRects().length) &&
    getComputedStyle(element).visibility !== 'hidden';
  const buttons = [...document.querySelectorAll('header nav button')]
    .filter(button => visible(button) && (button.innerText || '').trim() === 'Me');
  if (buttons.length !== 1) return null;
  const box = buttons[0].getBoundingClientRect();
  const menus = [...document.querySelectorAll('[role="menu"]')]
    .filter(menu => visible(menu) && (menu.innerText || '').split(/\\n+/)
      .map(line => line.trim()).includes('Sign out') &&
      Boolean(menu.querySelector('a[href*="/in/"]')));
  const aim = ${point ? JSON.stringify({ x: point.x, y: point.y }) : 'null'};
  const under = aim ? document.elementFromPoint(aim.x, aim.y) : null;
  return {x: box.x, y: box.y, width: box.width, height: box.height, menuOpen: menus.length === 1,
    hit: Boolean(under && buttons[0].contains(under))};
})()`;

// The earlier way to press the account button: a scripted click. Kept only as
// the fallback when the pointer click did not open or close the menu.
const ME_BUTTON_SCRIPT_CLICK = String.raw`(() => {
  const visible = element => Boolean(element.getClientRects().length) &&
    getComputedStyle(element).visibility !== 'hidden';
  const buttons = [...document.querySelectorAll('header nav button')]
    .filter(button => visible(button) && (button.innerText || '').trim() === 'Me');
  if (buttons.length !== 1) return false;
  buttons[0].click();
  return true;
})()`;

async function pressAccountButton(wantOpen) {
  let button = await evaluate(meButton());
  if (!button || button.menuOpen === wantOpen) return Boolean(button);
  if (button.width > 4 && button.height > 4) {
    await clickAt(targetPoint(rng, button), async at => (await evaluate(meButton(at)))?.hit === true);
    await pause(thinkDelay(rng));
    button = await evaluate(meButton());
    if (!button || button.menuOpen === wantOpen) return Boolean(button);
  }
  const clicked = await evaluate(ME_BUTTON_SCRIPT_CLICK);
  if (clicked) {
    pace.scriptClicks += 1;
    await pause(thinkDelay(rng));
  }
  return clicked;
}

async function authenticate() {
  const readWithAccountMenu = async () => {
    let auth = await evaluate(AUTH);
    if (auth.needsAccountMenu) {
      // The account name sits in a menu. A person opens that menu now and then,
      // not on every page: read it once per session and remember the name for
      // as long as the page keeps showing the same signed-in navigation.
      if (sessionIdentities) {
        return { ...auth, authenticated: true, identities: sessionIdentities };
      }
      if (await pressAccountButton(true)) {
        auth = await evaluate(AUTH);
        await pressAccountButton(false);
        if (auth.authenticated && auth.identities.length === 1) sessionIdentities = auth.identities;
      }
    } else if (auth.authenticated && auth.identities.length === 1) {
      sessionIdentities = auth.identities;
    } else if (!auth.authenticated || auth.challenge) {
      sessionIdentities = null;
    }
    return auth;
  };
  let auth = await readWithAccountMenu();
  if (shouldRetryMissingAuth(auth)) {
    await pause(between(rng, 600, 1300));
    auth = await readWithAccountMenu();
  }
  const { needsAccountMenu: _ignored, ...result } = auth;
  return result;
}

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
  // A person scrolls the list with the wheel, a few notches at a time. If the
  // wheel does not move the list, the reader scrolls it by script as before,
  // because a half-read page is worse than a plainly read one.
  let scriptScroll = false, stalled = 0, priorTop = null, wheeled = false;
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
      if (${scriptScroll}) list.scrollBy(0, Math.max(200, list.clientHeight * .8));
      return {boundaryKnown, atEnd: end, area, top};
    })()`);
    resultBoundaryKnown = atEnd.boundaryKnown;
    if (!resultBoundaryKnown) break;
    stable = items.size === priorCount && atEnd.atEnd ? stable + 1 : 0;
    priorCount = items.size;
    if (stable >= 3) break;
    if (scriptScroll) {
      pace.scriptScrolls += 1;
      await pause(between(rng, 220, 640));
      continue;
    }
    if (atEnd.atEnd) {
      await pause(endOfListDelay(rng));
      continue;
    }
    if (!atEnd.area) {
      scriptScroll = true;
      continue;
    }
    // The wheel must have moved the list since the last look, or it is not
    // reaching it (another element is under the pointer).
    if (wheeled && priorTop !== null && atEnd.top === priorTop) stalled += 1; else stalled = 0;
    priorTop = atEnd.top;
    if (stalled >= 2) {
      scriptScroll = true;
      continue;
    }
    await pointerInto(atEnd.area);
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
    const next = pagination?.querySelector('button[aria-label="View next page"], button[aria-label="Next"], .artdeco-pagination__button--next');
    const pages = pagination ? [...pagination.querySelectorAll('button[aria-label^="Page "]')].map(x => Number(x.innerText)).filter(Number.isFinite) : [];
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
    stopReason: !resultBoundaryKnown ? 'result_boundary_unverified' : capped ? 'source_cap' :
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
// text is never taken for this one.
const paneLink = id => `(() => {
  const main = ${PANE_ROOT};
  if (!main) return null;
  const about = [...main.querySelectorAll('h2')].find(element => (element.innerText || '').trim() === 'About the job');
  if (!about) return null;
  const link = [...main.querySelectorAll('a[href*="/jobs/view/"]')].find(element =>
    Boolean(element.compareDocumentPosition(about) & Node.DOCUMENT_POSITION_FOLLOWING) &&
    new RegExp('/jobs/view/(?:[^/?#]*-)?${id}(?:[/?#]|$)').test(element.getAttribute('href') || ''));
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
  // The pointer did not open it. Press it by script, as the reader always did
  // before, so the description is not lost.
  const pressed = await evaluate(`(() => {
    const main = ${root};
    if (!main || !(${selected})) return false;
    const visible = element => Boolean(element.getClientRects().length) &&
      getComputedStyle(element).visibility !== 'hidden';
    const expanders = [...main.querySelectorAll('button, [aria-expanded="false"]')]
      .filter(element => visible(element) && /^(?:…\\s*)?(?:more|show more|see more)$/i.test(
        (element.innerText || element.getAttribute('aria-label') || '').trim()));
    if (expanders.length !== 1) return false;
    expanders[0].click();
    return true;
  })()`);
  if (pressed) {
    pace.scriptClicks += 1;
    await pause(between(rng, 450, 1100));
  }
  if (!pressed) return await findExpander(root, selected);
  return { boundaryKnown: true, expanded: true };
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
    const collapsed = [...main.querySelectorAll('button, [aria-expanded="false"]')]
      .filter(element => visible(element) && range.intersectsNode(element));
    const expanders = collapsed.filter(element =>
      /^(?:…\s*)?(?:more|show more|see more)$/i.test(
        (element.innerText || element.getAttribute('aria-label') || '').trim()));
    if (collapsed.length === 0) return {boundaryKnown: true, expanded: false};
    if (collapsed.length !== 1 || expanders.length !== 1) {
      return {boundaryKnown: true, expansionAmbiguous: true};
    }
    // The reader presses it with the pointer; this only says where it is and
    // whether it is what lies under a given point.
    const box = expanders[0].getBoundingClientRect();
    const aim = ${point ? JSON.stringify({ x: point.x, y: point.y }) : 'null'};
    const under = aim ? document.elementFromPoint(aim.x, aim.y) : null;
    return {boundaryKnown: true, expanded: false,
      expander: {x: box.x, y: box.y, width: box.width, height: box.height,
        viewportHeight: window.innerHeight, hit: Boolean(under && expanders[0].contains(under))}};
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
    if (selectedJob && aboutHeading && nextHeading &&
        ${expansion.boundaryKnown === true && expansion.expansionAmbiguous !== true}) {
      const range = document.createRange();
      range.setStartAfter(aboutHeading);
      range.setEndBefore(nextHeading);
      const visible = element => Boolean(element.getClientRects().length) &&
        getComputedStyle(element).visibility !== 'hidden';
      const stillCollapsed = [...main.querySelectorAll('button, [aria-expanded="false"]')]
        .some(element => visible(element) && range.intersectsNode(element) &&
          (/^(?:…\s*)?(?:more|show more|see more)$/i.test(
            (element.innerText || element.getAttribute('aria-label') || '').trim()) ||
           element.getAttribute('aria-expanded') === 'false'));
      if (!stillCollapsed) {
        const fragment = range.cloneContents();
        fragment.querySelectorAll('button, script, style, noscript').forEach(element => element.remove());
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
  const budget = Math.max(3_200, Math.min(150_000, readBudgetMs, operationDeadline - Date.now() - 25_000));
  const plan = readingPlan(rng, { words, maximumMs: budget });
  if (paceScale <= 0) return plan.mode;
  const until = Date.now() + plan.totalMs * paceScale;
  const area = await evaluate(readArea(root));
  if (area) await pointerInto(area);
  await pause(thinkDelay(rng));
  let state = area ? await evaluate(scrollState(root)) : null;
  const share = plan.mode === 'glance' ? between(rng, 0.15, 0.6) : between(rng, 0.85, 1);
  const goal = state ? state.top + state.left * share : 0;
  while (state && Date.now() < until && goal - state.top >= 60 && state.left >= 8) {
    await turnWheel(wheelBurst(rng));
    // Spread what is left to scroll over the time that is left to read.
    const burstsLeft = Math.max(1, (goal - state.top) / 220);
    const each = (until - Date.now()) / paceScale / burstsLeft;
    await pause(Math.min(Math.max(250, each * between(rng, 0.5, 1.5)), Math.max(0, until - Date.now()) / paceScale));
    await afterWheelGlide();
    state = await evaluate(scrollState(root));
  }
  // The rest of the time the job simply stays on screen.
  if (until > Date.now()) await wait(until - Date.now());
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
 * Reads one job. When its card is in the result list on screen, it is opened
 * from there with the pointer, the way a person does. Otherwise, or when the
 * click did not show the job, the job's own address is opened instead. After
 * two failed clicks in a row the reader stops trying the list for the rest of
 * the session: reliability comes first.
 */
async function details(id) {
  let fromList = 'none';
  if (listFailures < 2) {
    const tried = await openJob(id);
    if (tried.opened) {
      listFailures = 0;
      return { ...tried, fromList: 'opened' };
    }
    if (tried.clicked) {
      listFailures += 1;
      fromList = tried.reason;
    }
  }
  await navigate('https://' + linkedinHost + '/jobs/view/' + id + '/');
  const auth = await authenticate();
  if (!auth.authenticated) return { auth, fromList };
  return { ...(await readJob(auth, PAGE_ROOT, pageSelected(id))), via: 'page', fromList };
}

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
  const link = card.querySelector('a.job-card-list__title--link, a.job-card-container__link, a[href*="/jobs/view/"]');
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

// True when the job's title link is what lies under a point, so the click
// cannot land on a control inside the card (dismiss, save) or on something
// that covers it.
const titleUnderPoint = (id, point) => `(() => {
  const card = document.querySelector('li[data-occludable-job-id="${id}"]') ||
    document.querySelector('.job-card-container[data-job-id="${id}"]');
  const link = card?.querySelector('a.job-card-list__title--link, a.job-card-container__link, a[href*="/jobs/view/"]');
  const top = document.elementFromPoint(${point.x}, ${point.y});
  return Boolean(link && top && link.contains(top));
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
  // The address of the job is the one its own pane links to, not the search page's.
  const sourceUrl = await evaluate(paneLink(id));
  if (!sourceUrl) return { opened: false, clicked: true, leftResults, auth, reason: 'pane_changed' };
  return { opened: true, clicked: true, leftResults, ...job, sourceUrl, via: 'pane' };
}

async function close() {
  if (socket?.readyState === WebSocket.OPEN && targetId) await cdp('Target.closeTarget', { targetId }, false).catch(() => {});
  socket?.close();
}

const input = readline.createInterface({ input: process.stdin });
try {
  for await (const line of input) {
    operationDeadline = Date.now() + operationBudgetMs;
    commandDeadline = Date.now() + commandBudgetMs;
    pace = newPaceLog();
    response = newResponseLog();
    try {
      if (line.length > 64000) throw new Error('browser_request_too_large');
      const command = JSON.parse(line);
      readBudgetMs = Number.isFinite(command.readBudgetMs) ? Math.max(3_200, Math.min(150_000, command.readBudgetMs)) : 150_000;
      let result;
      if (command.op === 'connect' && !socket) {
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
        result = {loginPage: true};
      }
      else if (command.op === 'probe') result = await authenticate();
      // After a sign-in on a phone-sized live view, read the account name the
      // way searches do: a desktop-sized page of LinkedIn Jobs.
      else if (command.op === 'desktop') {
        await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
        await navigate('https://' + linkedinHost + '/jobs/');
        result = await authenticate();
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
      else if (command.op === 'details' && /^\d{6,40}$/.test(command.jobId)) result = await details(command.jobId);
      else if (command.op === 'open_job' && /^\d{6,40}$/.test(command.jobId)) result = await openJob(command.jobId);
      else if (command.op === 'close') { await close(); emit({ok: true}); break; }
      else throw new Error('unknown_browser_operation');
      if (blockMedia && command.op !== 'connect') {
        result = { ...result, _resourceBlocking: await blockingSnapshot() };
      }
      if (command.op !== 'connect') result = { ...result, _pace: paceSnapshot(), _response: response };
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
