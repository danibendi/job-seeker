import { spawn } from 'node:child_process';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { waitForDebuggingPort } from './chrome-start.mjs';

const [sourcePath, chromeBin] = process.argv.slice(2);
if (!sourcePath || !chromeBin) throw new Error('usage: verify-linkedin-dom.mjs SOURCE CHROME');

const source = await readFile(sourcePath, 'utf8');
const generatedTemplates = [...source.matchAll(/String\.raw`[\s\S]*?`/g)];
if (generatedTemplates.length < 5) throw new Error('generated_template_inventory_incomplete');
// The job-reading templates take the part of the page that holds the job
// (`root`) and the test that it is the requested job (`selected`), so one
// template reads both a job's own page and the pane beside the result list.
// These are the values the reader uses for a job's own page.
const jobId = '4455695536';
const pageRoot = "document.querySelector('main')";
const pageSelected = `window.location.pathname === '/jobs/view/${jobId}/'`;
if (!source.includes(`const PAGE_ROOT = "${pageRoot}";`) ||
    !source.includes("const pageSelected = id => `window.location.pathname === '/jobs/view/${id}/'`;")) {
  throw new Error('job_page_scope_changed');
}
const jobScope = { root: pageRoot, selected: pageSelected, point: null };
// What makes a page a sign-in page or a check is written once in the reader
// and put into both the full look at a page and the quick look before every
// pointer or wheel event. The same pieces are put together here.
const checkPathMatch = source.match(/\nconst CHECK_PATH = (\/[^\n]+\/);\n/);
if (!checkPathMatch) throw new Error('check_path_missing');
const CHECK_PATH = vm.runInNewContext(checkPathMatch[1]);
const pageCheckMatch = source.match(/\nconst PAGE_CHECK = (String\.raw`[\s\S]*?`);\n/);
if (!pageCheckMatch) throw new Error('page_check_template_missing');
const PAGE_CHECK = vm.runInNewContext(pageCheckMatch[1], { CHECK_PATH });
const shared = { CHECK_PATH, PAGE_CHECK };
for (const match of generatedTemplates) {
  const generated = vm.runInNewContext(match[0], {
    ...shared,
    ...jobScope,
    expansion: { boundaryKnown: true, expansionAmbiguous: false },
  });
  new vm.Script(generated);
}
// Nothing in the reader presses or scrolls a page by script: every press and
// every scroll is pointer or wheel input sent to the browser.
for (const scripted of [/\.click\(\)/, /\.scrollTop\s*[+-]?=/, /\.scroll(?:To|By|IntoView)\(/, /dispatchEvent\(/]) {
  if (scripted.test(source)) throw new Error(`scripted_input_in_reader:${scripted.source}`);
}
const template = (pattern, name) => {
  const match = source.match(pattern);
  if (!match) throw new Error(`${name}_template_missing`);
  return match[1];
};
// The full look's fields, shared by the full look and the look of a sign-in
// that has to be seen, which also reads what the page showed (SIGN_IN_PAGE).
shared.AUTH_FIELDS = vm.runInNewContext(template(/\nconst AUTH_FIELDS = (`[\s\S]*?`);\n/, 'auth_fields'));
shared.SIGN_IN_PAGE = vm.runInNewContext(template(/\nconst SIGN_IN_PAGE = (String\.raw`[\s\S]*?`);\n/, 'sign_in_page'));
const authTemplate = template(/\nconst AUTH = (`[\s\S]*?`);\n/, 'auth');
const authWithPageTemplate = template(/\nconst AUTH_WITH_PAGE = (`[\s\S]*?`);\n/, 'auth_with_page');
const retryFunctionMatch = source.match(
  /function shouldRetryMissingAuth\(auth\) \{[\s\S]*?\n\}/,
);
if (!retryFunctionMatch) throw new Error('auth_retry_guard_missing');
const shouldRetryMissingAuth = vm.runInNewContext(`(${retryFunctionMatch[0]})`);
if (!shouldRetryMissingAuth({authenticated: false, challenge: false, pathname: '/jobs/view/4455695536/'}) ||
    !shouldRetryMissingAuth({authenticated: false, challenge: false, pathname: '/jobs/search/'}) ||
    shouldRetryMissingAuth({authenticated: false, challenge: true, pathname: '/jobs/view/4455695536/'}) ||
    shouldRetryMissingAuth({authenticated: true, challenge: false, pathname: '/jobs/view/4455695536/'}) ||
    shouldRetryMissingAuth({authenticated: false, challenge: false, pathname: '/login/'})) {
  throw new Error('auth_retry_guard_boundary_failed');
}
const expansionTemplate = template(
  /const expansion = await evaluate\((String\.raw`[\s\S]*?`)\);/,
  'expansion',
);
const detailTemplate = template(
  /return \{auth, \.\.\.\(await evaluate\((String\.raw`[\s\S]*?`)\)\)\};/,
  'detail',
);
const scrollTemplate = template(
  /const atEnd = await evaluate\((String\.raw`[\s\S]*?`)\);/,
  'scroll',
);
const rowsTemplate = template(
  /const rows = await evaluate\((String\.raw`[\s\S]*?`)\);\n    resultBoundaryKnown/,
  'rows',
);
const zeroTemplate = template(
  /const zeroState = await evaluate\((String\.raw`[\s\S]*?`)\);/,
  'zero-state',
);
const footerTemplate = template(
  /const footer = await evaluate\((`[\s\S]*?`)\);/,
  'footer',
);
const explicitZeroMatch = source.match(
  /function explicitZeroResult\(auth, requestedPage, footer, verification = \{\}\) \{[\s\S]*?\n\}/,
);
if (!explicitZeroMatch ||
    !/if \(footer\.zero\) \{\s*return explicitZeroResult\(auth, requestedPage, footer,/.test(source)) {
  throw new Error('delayed_zero_finalizer_missing');
}
const explicitZeroResult = vm.runInNewContext(`(${explicitZeroMatch[0]})`);
const generate = (taggedTemplate, context = {}) =>
  vm.runInNewContext(taggedTemplate, { ...shared, ...context });
const authExpression = generate(authTemplate);
const authWithPageExpression = generate(authWithPageTemplate);
// The look before every event and every page, where the account button is,
// and the one place they and the full look take their answer from.
const quickLookExpression = generate(template(/\nconst LOOK = (`[\s\S]*?`);\n/, 'quick-look'));
const accountButtonExpression = generate(
  template(/\nconst meButton = \(point = null\) => (`[\s\S]*?`);\n/, 'account-button'), { point: null });
const structureTemplate = template(/\nconst STRUCTURE = \(point = null\) => (`[\s\S]*?`);\n/, 'structure');
const structureExpression = point => generate(structureTemplate, { point });
for (const expression of [authExpression, authWithPageExpression, quickLookExpression, accountButtonExpression,
  structureExpression(null)]) {
  if (expression.split(PAGE_CHECK).length !== 2) throw new Error('page_check_not_shared');
}
// The fixture page is served from this machine over plain http. For the checks
// of who is signed in, the expression's own-site test is pointed at it, the
// way the reader points it at a test host; everything else is as written.
const ownSiteTest = "location.protocol === 'https:' && location.hostname === 'www.linkedin.com'";
if (authExpression.split(ownSiteTest).length !== 2) throw new Error('auth_own_site_test_changed');
const onOwnSite = expression => expression
  .replace(ownSiteTest, "location.protocol === 'http:' && location.hostname === '127.0.0.1'")
  .replaceAll('https://www.linkedin.com', 'https://own-site-fixture.test');
const authOnOwnSite = onOwnSite(authExpression);
const authWithPageOnOwnSite = onOwnSite(authWithPageExpression);
const quickLookOnOwnSite = onOwnSite(quickLookExpression);
const accountButtonOnOwnSite = onOwnSite(accountButtonExpression);
const structureOnOwnSite = point => onOwnSite(structureExpression(point));
const expansionExpression = generate(expansionTemplate, jobScope);
const detailExpression = expansion => generate(detailTemplate, { ...jobScope, expansion });
const zeroExpression = generate(zeroTemplate);
const footerExpression = generate(footerTemplate);
for (const expression of [authExpression, quickLookExpression, accountButtonExpression, expansionExpression,
  detailExpression({boundaryKnown: true})]) {
  new vm.Script(expression);
}

const page = `<!doctype html><html><body><main>
  <div aria-label="Company, Example Corp."><p>Example Corp</p></div>
  <p>Technical Program Manager</p>
  <p>Prague, Czechia · 2 days ago</p>
  <h2>About the job</h2>
  Direct introduction.
  <h3>Responsibilities</h3>
  <ul><li>Coordinate software delivery</li><li>Manage program risks</li></ul>
  <div id="job-details">Required experience with cross-functional programs, complex software delivery,
    stakeholder alignment, schedule management, dependency tracking, risk mitigation,
    and clear communication across engineering and business teams.</div>
  <button id="more" onclick="this.textContent='… less'">… more</button>
  <h2>About the company</h2>
  <p>Recommendation text must not enter the job description.</p>
</main></body></html>`;

const server = http.createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(page);
});
await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
const port = server.address().port;
const profile = await mkdtemp(join(tmpdir(), 'compass-linkedin-dom-'));
const chrome = spawn(chromeBin, [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0',
  '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage',
  `--user-data-dir=${profile}`, `http://127.0.0.1:${port}/jobs/view/${jobId}/`,
], { stdio: ['ignore', 'ignore', 'pipe'] });
let chromeDiagnostics = '';
chrome.stderr.setEncoding('utf8');
chrome.stderr.on('data', chunk => { chromeDiagnostics = (chromeDiagnostics + chunk).slice(-4000); });
const chromeExited = new Promise(resolve => {
  chrome.once('exit', resolve);
  chrome.once('error', error => {
    chromeDiagnostics += `\n${error.message}`;
    resolve();
  });
});

let socket;
try {
  const { port: debuggerPort } = await waitForDebuggingPort({ chrome, profile, diagnostics: () => chromeDiagnostics });
  const version = await (await fetch(`http://127.0.0.1:${debuggerPort}/json/version`)).json();
  socket = new WebSocket(version.webSocketDebuggerUrl);
  let sequence = 0;
  const pending = new Map();
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error('cdp_failed'));
    else request.resolve(message.result);
  });
  // A closed connection fails every outstanding and later call at once.
  socket.addEventListener('close', () => {
    for (const request of pending.values()) request.reject(new Error('cdp_closed'));
    pending.clear();
  });
  const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) return reject(new Error('cdp_closed'));
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  // Fails with `code` at `deadline` even while Chrome has not replied, so a
  // stalled browser ends the fixture with that code well inside Python's 60 s.
  const beforeDeadline = (promise, deadline, code) => {
    let timer;
    const expired = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(code)), Math.max(0, deadline - Date.now()));
    });
    return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
  };
  const { targetInfos } = await cdp('Target.getTargets');
  const target = targetInfos.find(item => item.type === 'page' && item.url.includes(`/jobs/view/${jobId}/`));
  if (!target) throw new Error('fixture_target_missing');
  const { sessionId } = await cdp('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const evaluate = async expression => {
    const value = await cdp('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    }, sessionId);
    if (value.exceptionDetails) throw new Error('generated_expression_failed');
    return value.result.value;
  };
  // Chrome lists the startup target before its document is necessarily
  // committed, loaded and laid out; on a slow or cold runner that takes longer
  // than any fixed sleep. Wait until the fixture's expander is rendered on the
  // job page. Evaluation can fail while the first document is replaced.
  const fixtureReady = `document.readyState === 'complete' &&
    location.pathname === '/jobs/view/${jobId}/' &&
    Boolean(document.querySelector('main #more')?.getClientRects().length)`;
  const readyDeadline = Date.now() + 15000;
  for (;;) {
    const ready = await beforeDeadline(evaluate(fixtureReady).catch(error => {
      if (error.message === 'cdp_closed') throw error;
      return false;
    }), readyDeadline, 'fixture_page_not_ready');
    if (ready) break;
    if (Date.now() >= readyDeadline) throw new Error('fixture_page_not_ready');
    await new Promise(resolve => setTimeout(resolve, 25));
  }

  // The reader no longer presses "… more" by script. The expression says where
  // the one known expander is, and whether it is what lies under a point; the
  // press itself is a real mouse press there, as the reader makes it.
  const located = await evaluate(expansionExpression);
  const moreBox = await evaluate(`(() => { const box = document.querySelector('#more').getBoundingClientRect();
    return {x: box.x, y: box.y, width: box.width, height: box.height}; })()`);
  if (!located.boundaryKnown || located.expansionAmbiguous || located.expanded !== false || !located.expander ||
      ['x', 'y', 'width', 'height'].some(side => Math.abs(located.expander[side] - moreBox[side]) > 0.5)) {
    throw new Error('known_expander_not_located');
  }
  // When the pointer cannot press it, nothing else does: the reader reads the
  // description with the state above. It takes a description only when the
  // page already holds the rest of the text, and never a part of one.
  const unpressed = async () => await evaluate(detailExpression(await evaluate(expansionExpression)));
  const partial = await unpressed();
  if (partial.description !== '' || partial.readCollapsed !== false || partial.title !== 'Technical Program Manager') {
    throw new Error('collapsed_part_taken_as_description');
  }
  await evaluate(`document.querySelector('#job-details').insertAdjacentHTML('afterend',
    '<span id="label" hidden>Opens in a new window</span>')`);
  if ((await unpressed()).description !== '') throw new Error('hidden_label_taken_as_the_rest');
  const rest = 'Hidden remainder: budget ownership, vendor coordination and quarterly reporting to the steering group.';
  await evaluate(`document.querySelector('#label').outerHTML = '<div id="rest" hidden><p>${rest}</p></div>'`);
  const hiddenRest = await unpressed();
  if (hiddenRest.readCollapsed !== true || !hiddenRest.description.includes(rest) ||
      !hiddenRest.description.includes('Required experience with cross-functional programs') ||
      hiddenRest.description.includes('Recommendation text') || hiddenRest.description.includes('… more')) {
    throw new Error('hidden_rest_not_read');
  }
  await evaluate(`document.querySelector('#rest').remove();
    document.querySelector('#job-details').style.cssText = 'max-height:18px;overflow:hidden'`);
  const clipped = await unpressed();
  if (clipped.readCollapsed !== true || !clipped.description.includes('clear communication across engineering and business teams')) {
    throw new Error('clipped_rest_not_read');
  }
  await evaluate(`document.querySelector('#job-details').style.cssText = ''`);
  if ((await unpressed()).description !== '' ||
      (await evaluate(`document.querySelector('#more').textContent`)) !== '… more') {
    throw new Error('collapsed_fixture_not_restored');
  }

  const press = { x: Math.round(moreBox.x + moreBox.width / 2), y: Math.round(moreBox.y + moreBox.height / 2) };
  const aimed = await evaluate(generate(expansionTemplate, { ...jobScope, point: press }));
  const missed = await evaluate(generate(expansionTemplate, { ...jobScope, point: { x: press.x, y: Math.round(moreBox.y + moreBox.height + 40) } }));
  if (aimed.expander?.hit !== true || missed.expander?.hit !== false) throw new Error('expander_hit_test_failed');
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await cdp('Input.dispatchMouseEvent', { type, x: press.x, y: press.y, pointerType: 'mouse',
      ...(type === 'mouseMoved' ? { button: 'none', buttons: 0 } :
        { button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }) }, sessionId);
  }
  const pressed = await evaluate(expansionExpression);
  if (pressed.boundaryKnown !== true || pressed.expander ||
      (await evaluate(`document.querySelector('#more').textContent`)) !== '… less') {
    throw new Error('known_expander_not_used');
  }
  // The reader's own rule after a real press: the boundary is still known and
  // no "more" control is left, so the description counts as opened. The page
  // is still looked at again for anything left collapsed.
  if (!source.includes("if (!after.expander) return { boundaryKnown: true, expanded: true };")) {
    throw new Error('expansion_rule_changed');
  }
  const expansion = !pressed.expander ? { boundaryKnown: true, expanded: true } : pressed;
  const evidence = await evaluate(detailExpression(expansion));
  if (evidence.readCollapsed !== false) throw new Error('expanded_description_marked_collapsed');
  if (evidence.title !== 'Technical Program Manager' || evidence.company !== 'Example Corp' ||
      evidence.location !== 'Prague, Czechia' || evidence.closed !== false) {
    throw new Error('summary_extraction_failed');
  }
  for (const expected of ['Direct introduction.', 'Responsibilities', 'Coordinate software delivery',
    'Manage program risks', 'Required experience with cross-functional programs']) {
    if (!evidence.description.includes(expected)) {
      throw new Error(`description_block_missing:${expected}:${evidence.description}`);
    }
  }
  if (evidence.description.includes('Recommendation text') || evidence.description.includes('… more')) {
    throw new Error('description_boundary_failed');
  }

  // A control in the description may be an element the page marks as a
  // button, as LinkedIn's "Me" is. A marked "… more" is found like a button
  // one and pressed with the pointer; while it is collapsed the description
  // is not taken in part; beside a second control, marked or not, nothing is
  // pressed; and a marked control's words are not part of the description.
  const swapMore = html => evaluate(`document.querySelector('#more').outerHTML = ${JSON.stringify(html)}`);
  await swapMore('<span id="more" role="button" tabindex="0" style="display:inline-block" ' +
    'onclick="this.textContent=&quot;… less&quot;">… more</span>');
  const marked = await evaluate(expansionExpression);
  const markedBox = await evaluate(`(() => { const box = document.querySelector('#more').getBoundingClientRect();
    return {x: box.x, y: box.y, width: box.width, height: box.height}; })()`);
  if (!marked.boundaryKnown || marked.expansionAmbiguous || marked.expanded !== false || !marked.expander ||
      ['x', 'y', 'width', 'height'].some(side => Math.abs(marked.expander[side] - markedBox[side]) > 0.5)) {
    throw new Error('marked_expander_not_located');
  }
  const markedPartial = await evaluate(detailExpression(marked));
  if (markedPartial.description !== '' || markedPartial.readCollapsed !== false) throw new Error('marked_collapsed_part_taken');
  await evaluate(`document.querySelector('#more').insertAdjacentHTML('afterend', '<span id="marked-apply" role="button">Apply</span>')`);
  const twoControls = await evaluate(expansionExpression);
  if (twoControls.expander || twoControls.expansionAmbiguous !== true) throw new Error('marked_second_control_not_ambiguous');
  await evaluate("document.querySelector('#marked-apply').remove()");
  // A link marked as a button, a control holding a link and a control inside
  // a link could each take the page elsewhere: none is pressed.
  const markedMore = '<span id="more" role="button" tabindex="0" style="display:inline-block" ' +
    'onclick="this.textContent=&quot;… less&quot;">… more</span>';
  for (const [name, html] of [
    ['link_marked_as_button', '<a id="more" role="button" href="#elsewhere">See more</a>'],
    ['control_holding_link', '<span id="more" role="button"><a href="#elsewhere">… more</a></span>'],
    ['control_inside_link', '<a id="wrap" href="#elsewhere"><span id="more" role="button">… more</span></a>'],
  ]) {
    await swapMore(html);
    const seen = await evaluate(expansionExpression);
    if (seen.expander || seen.expansionAmbiguous !== true) throw new Error(`${name}_would_be_pressed`);
    await evaluate(`(document.querySelector('#wrap') || document.querySelector('#more')).outerHTML = ${JSON.stringify(markedMore)}`);
  }
  if (!(await evaluate(expansionExpression)).expander) throw new Error('marked_expander_not_restored');
  const markedPress ={ x: Math.round(markedBox.x + markedBox.width / 2), y: Math.round(markedBox.y + markedBox.height / 2) };
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await cdp('Input.dispatchMouseEvent', { type, x: markedPress.x, y: markedPress.y, pointerType: 'mouse',
      ...(type === 'mouseMoved' ? { button: 'none', buttons: 0 } :
        { button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }) }, sessionId);
  }
  const markedPressed = await evaluate(expansionExpression);
  if (markedPressed.expander || (await evaluate(`document.querySelector('#more').textContent`)) !== '… less') {
    throw new Error('marked_expander_not_used');
  }
  const markedEvidence = await evaluate(detailExpression({ boundaryKnown: true, expanded: true }));
  if (!markedEvidence.description.includes('Required experience with cross-functional programs') ||
      /… (?:more|less)/.test(markedEvidence.description) || markedEvidence.description.includes('Recommendation text')) {
    throw new Error('marked_control_words_in_description');
  }
  await swapMore('<button id="more" onclick="this.textContent=&quot;… less&quot;">… less</button>');

  // Whether the page is a check: what the full look says, which the quick
  // look the reader takes before every pointer or wheel event must say too.
  const challengeSeen = async () => {
    const auth = await evaluate(authExpression);
    const quick = await evaluate(quickLookExpression);
    if (quick.signInCheck !== auth.challenge || quick.pathname !== auth.pathname) {
      throw new Error(`quick_look_disagrees:${JSON.stringify({ quick, challenge: auth.challenge, pathname: auth.pathname })}`);
    }
    return auth.challenge;
  };
  // Security-domain language in an ordinary job description must not become
  // an account challenge when the authenticated navigation is present.
  await evaluate(`document.body.insertAdjacentHTML('afterbegin',
    '<nav class="global-nav"></nav><p id="security-domain-copy">Lead unusual activity and security verification programs.</p>')`);
  if (await challengeSeen()) throw new Error('job_description_challenge_false_positive');
  await evaluate(`const alert = document.createElement('div'); alert.id = 'restriction-alert';
    alert.setAttribute('role', 'alert'); alert.textContent = 'Too many requests'; document.body.append(alert)`);
  if (!await challengeSeen()) throw new Error('visible_restriction_alert_not_detected');
  await evaluate(`document.querySelector('#restriction-alert').remove(); document.querySelector('.global-nav').remove()`);
  if (!await challengeSeen()) throw new Error('no_nav_restriction_not_detected');
  await evaluate(`document.querySelector('#security-domain-copy').remove();
    document.body.insertAdjacentHTML('afterbegin', '<nav class="global-nav"></nav>')`);

  // Only a visible signed-out form is evidence for a fresh sign-in, even
  // at the real login path. No credentials are entered.
  await evaluate("history.replaceState(null, '', '/login'); document.querySelector('.global-nav').remove()");
  const form = '<form><input name="session_key"><input type="password"><button type="submit">Sign in</button></form>';
  for (const [name, html, valid] of [
    ['empty', '', false], ['form', form, true], ['hidden', '<div hidden>' + form + '</div>', false],
    ['check', form + '<div role="alert">Security verification</div>', false],
    ['captcha', form + '<div id="captcha-internal">Verify</div>', false],
    ['account', form + '<nav class="global-nav"><button class="global-nav__me">Me</button></nav>', false],
    ['marked_account', form + '<header><div role="button">Me</div></header>', false],
  ]) {
    await evaluate(`document.body.insertAdjacentHTML('afterbegin', ${JSON.stringify('<div id="proof">' + html + '</div>')})`);
    const proof = await evaluate(authOnOwnSite);
    if ((proof.signInForm === true) !== valid) throw new Error('sign_in_proof_wrong:' + name);
    await evaluate("document.querySelector('#proof').remove()");
  }
  await evaluate(`history.replaceState(null, '', '/jobs/view/${jobId}/')`);

  // Signed in means this page shows LinkedIn's English navigation and names
  // exactly one account. Anything less is not signed in. All names are made up.
  const showNavigation = html => evaluate(`(() => {
    document.querySelectorAll('body > nav, body > header, body > [role="menu"]').forEach(element => element.remove());
    document.body.insertAdjacentHTML('afterbegin', ${JSON.stringify(html)});
  })()`);
  const english = ['Home', 'My Network', 'Jobs', 'Messaging', 'Notifications'];
  const translated = ['Startseite', 'Ihr Netzwerk', 'Jobs', 'Nachrichten', 'Mitteilungen'];
  const links = labels => labels.map(label => `<a href="#">${label}</a>`).join('');
  const photo = (name, style = '') =>
    `<img class="global-nav__me-photo" alt="${name}" width="24" height="24" style="display:inline-block;${style}">`;
  const legacy = (labels, me, names) =>
    `<nav class="global-nav">${links(labels)}<button class="global-nav__me">${me}${names.map(name => photo(name)).join('')}</button></nav>`;
  const modern = (labels, me) => `<header><nav>${links(labels)}<button>${me}</button></nav></header>`;
  const profileLink = (name, site = 'https://own-site-fixture.test') =>
    `<a href="${site}/in/${name.toLowerCase().replace(/\W+/g, '-')}/">${name}<br>View profile</a>`;
  const menu = entries =>
    `<div role="menu">${entries.map(entry => `<div>${entry}</div>`).join('')}<div><a href="#">Sign out</a></div></div>`;
  // `shell` is what the look before every event asks for: the one navigation
  // bar a person can see, its one account button and, in the older layout,
  // the one photo in it. `button` says whether the reader would find an
  // account button to press.
  const authCase = async (code, html, expected, ownSite = true) => {
    await showNavigation(html);
    const auth = await evaluate(ownSite ? authOnOwnSite : authExpression);
    const quick = await evaluate(ownSite ? quickLookOnOwnSite : quickLookExpression);
    // The look before an event says the same as the full look.
    if (quick.signInCheck !== auth.challenge || quick.shell !== auth.shell || quick.pathname !== auth.pathname ||
        JSON.stringify(quick.names) !== JSON.stringify(auth.identities) || JSON.stringify(auth.names) !== JSON.stringify(auth.identities)) {
      throw new Error(`quick_look_disagrees:${code}:${JSON.stringify({ quick, auth })}`);
    }
    // A page that names one account shows whose session it is, never the other way round.
    if (auth.authenticated && !auth.shell) throw new Error(`signed_in_without_the_evidence:${code}`);
    const { button, look } = await evaluate(ownSite ? accountButtonOnOwnSite : accountButtonExpression);
    if (look.challenge !== auth.challenge || JSON.stringify(look.names) !== JSON.stringify(auth.identities)) {
      throw new Error(`button_look_disagrees:${code}`);
    }
    const seen = { authenticated: auth.authenticated, challenge: auth.challenge, shell: auth.shell,
      identities: auth.identities.join('|'), needsAccountMenu: auth.needsAccountMenu, button: button !== null };
    for (const [key, value] of Object.entries(expected)) {
      if (seen[key] !== value) throw new Error(`auth_evidence_wrong:${code}:${key}:${JSON.stringify(seen)}`);
    }
  };
  const signedOut = { authenticated: false, challenge: false };
  const noEvidence = { ...signedOut, shell: false, needsAccountMenu: false };
  await authCase('legacy_english', legacy(english, 'Me', ['Avery Example']),
    { authenticated: true, challenge: false, identities: 'Avery Example', needsAccountMenu: false, shell: true, button: true });
  // The same page anywhere but on LinkedIn's own site is not a signed-in page.
  await authCase('other_site', legacy(english, 'Me', ['Avery Example']), { ...signedOut, shell: false }, false);
  await authCase('legacy_translated', legacy(translated, 'Sie', ['Avery Example']),
    { ...noEvidence, identities: '', button: false });
  await authCase('legacy_nameless', legacy(english, 'Me', []), { ...noEvidence, identities: '' });
  await authCase('legacy_two_names', legacy(english, 'Me', ['Avery Example', 'Robin Sample']),
    { ...noEvidence, identities: 'Avery Example|Robin Sample' });
  // The newer navigation names the account only inside its account menu.
  await authCase('modern_menu_closed', modern(english, 'Me'),
    { ...signedOut, identities: '', needsAccountMenu: true, shell: true, button: true });
  await authCase('modern_menu_open', modern(english, 'Me') + menu([profileLink('Avery Example')]),
    { authenticated: true, challenge: false, identities: 'Avery Example', needsAccountMenu: false, shell: true, button: true });
  await authCase('modern_translated', modern(translated, 'Sie') + menu([profileLink('Avery Example')]),
    { ...noEvidence, button: false });
  await authCase('modern_two_names', modern(english, 'Me') + menu([profileLink('Avery Example'), profileLink('Robin Sample')]),
    { ...signedOut, identities: 'Avery Example|Robin Sample', needsAccountMenu: false });
  await authCase('modern_name_from_elsewhere',
    modern(english, 'Me') + menu([profileLink('Avery Example', 'https://elsewhere-fixture.test')]),
    { ...signedOut, identities: '' });
  // Exactly one account button, also when a name is already on the page: with
  // two, nobody can say whose name it is.
  const twoButtons = `<header><nav>${links(english)}<button>Me</button><button>Me</button></nav></header>`;
  await authCase('modern_two_buttons_menu_closed', twoButtons, { ...noEvidence, identities: '', button: false });
  await authCase('modern_two_buttons_menu_open', twoButtons + menu([profileLink('Avery Example')]),
    { ...noEvidence, identities: 'Avery Example', button: false });
  await authCase('legacy_two_buttons_one_name',
    `<nav class="global-nav">${links(english)}${`<button class="global-nav__me">Me${photo('Avery Example')}</button>`.repeat(2)}</nav>`,
    { ...noEvidence, identities: 'Avery Example', button: false });

  // What a person cannot see is no evidence, and two of anything are not
  // "one". These are the pages that were taken for signed-in pages before.
  const meButton = (inside = '', style = '') => `<button class="global-nav__me" style="${style}">Me${inside}</button>`;
  const legacyBar = (buttons, style = '') => `<nav class="global-nav" style="${style}">${links(english)}${buttons}</nav>`;
  // Two account buttons a person can see, and one photo between them.
  await authCase('legacy_two_buttons_one_photo', legacyBar(meButton(photo('Avery Example')) + meButton()),
    { ...noEvidence, identities: 'Avery Example', button: false });
  await authCase('legacy_two_buttons_one_photo_reversed', legacyBar(meButton() + meButton(photo('Avery Example'))),
    { ...noEvidence, identities: 'Avery Example', button: false });
  // The account's photo is in the page and nobody can see it: it names nobody.
  for (const [how, style] of Object.entries({ not_displayed: 'display:none', invisible: 'visibility:hidden',
    transparent: 'opacity:0', no_size: 'width:0;height:0' })) {
    await authCase(`legacy_hidden_photo:${how}`, legacyBar(meButton(photo('Avery Example', style))), { ...noEvidence, identities: '' });
  }
  for (const [how, style] of Object.entries({ not_displayed: 'display:none', invisible: 'visibility:hidden', transparent: 'opacity:0' })) {
    // The photo's own style is fine; something around it hides it.
    await authCase(`legacy_photo_in_a_hidden_wrapper:${how}`,
      legacyBar(meButton(`<span style="${style}">${photo('Avery Example')}</span>`)), { ...noEvidence, identities: '' });
    // The account button, or the whole bar, is hidden.
    await authCase(`legacy_hidden_button:${how}`, legacyBar(meButton(photo('Avery Example'), style)),
      { ...noEvidence, identities: '', button: false });
    await authCase(`legacy_hidden_bar:${how}`, legacyBar(meButton(photo('Avery Example')), style),
      { ...noEvidence, identities: '', button: false });
    await authCase(`modern_hidden_button:${how}`,
      `<header><nav>${links(english)}<button style="${style}">Me</button></nav></header>`, { ...noEvidence, button: false });
    // A name in a menu nobody can see is not a name on the page.
    await authCase(`modern_hidden_menu:${how}`,
      modern(english, 'Me') + `<div style="${style}">${menu([profileLink('Avery Example')])}</div>`,
      { ...signedOut, identities: '', needsAccountMenu: true, shell: true });
  }
  // A photo that is not inside the one account button is not that account's.
  await authCase('legacy_photo_outside_the_button', legacyBar(meButton() + photo('Avery Example')), { ...noEvidence });
  // Two navigation bars a person can see, in the newer and in the older layout.
  await authCase('modern_two_bars', modern(english, 'Me') + modern(english, 'Me'), { ...noEvidence, identities: '', button: false });
  await authCase('modern_two_bars_menu_open', modern(english, 'Me') + modern(english, 'Me') + menu([profileLink('Avery Example')]),
    { ...noEvidence, button: false });
  await authCase('legacy_two_bars', legacy(english, 'Me', ['Avery Example']) + legacy(english, 'Me', ['Avery Example']),
    { ...noEvidence, button: false });
  await authCase('one_bar_of_each_layout', legacy(english, 'Me', ['Avery Example']) + modern(english, 'Me'),
    { ...noEvidence, button: false });
  // A second bar that nobody can see does not count against the one they can.
  await authCase('modern_second_bar_hidden',
    modern(english, 'Me') + `<div style="display:none">${modern(english, 'Me')}</div>`,
    { ...signedOut, needsAccountMenu: true, shell: true, button: true });
  await authCase('legacy_second_bar_hidden',
    legacy(english, 'Me', ['Avery Example']) + `<div style="display:none">${legacy(english, 'Me', ['Robin Sample'])}</div>`,
    { authenticated: true, identities: 'Avery Example', shell: true, button: true });
  // The older layout nests one bar in another: that is one bar.
  await authCase('legacy_nested_bar',
    `<header><nav class="global-nav">${links(english)}${meButton(photo('Avery Example'))}</nav></header>`,
    { authenticated: true, identities: 'Avery Example', shell: true, button: true });
  // LinkedIn's desktop navigation as a real signed-in page showed it on 29
  // December 2026: "Network" for "My Network", count badges, "More", and "Me"
  // with the account's photo set apart, beside "For Business" and a Recruiter
  // link, in the same header. The feed below has its own "For you" and
  // "Network" tabs. The older rule wanted "My Network" and never read it.
  const plainMe = '<button><img alt="" width="24" height="24" style="display:inline-block">Me<span aria-hidden="true"> ▾</span></button>';
  const current = ({ me = plainMe, labels = ['Home', 'Network', 'Jobs', 'Messaging', 'Notifications'] } = {}) =>
    `<header><nav><a href="#">${labels[0]}<span aria-hidden="true">•</span></a><a href="#"><span>3</span><br>${labels[1]}</a>` +
    `<a href="#">${labels[2]}</a><a href="#"><span>2</span><br>${labels[3]}</a><a href="#"><span>99+</span><br>${labels[4]}</a>` +
    `<button>More<span aria-hidden="true"> ▾</span></button></nav>` +
    `<div>${me}<span>|</span><button>For Business ▾</button><a href="#">Recruiter Lite</a></div></header>` +
    '<header><nav><button>For you</button><button>Network</button></nav></header>';
  await authCase('current_menu_closed', current(),
    { ...signedOut, identities: '', needsAccountMenu: true, shell: true, button: true });
  await authCase('current_menu_open', current() + menu([profileLink('Avery Example')]),
    { authenticated: true, challenge: false, identities: 'Avery Example', needsAccountMenu: false, shell: true, button: true });
  // Where the older markup is kept, the photo in the account button names the account.
  await authCase('current_with_photo_button', current({ me: meButton(photo('Avery Example')) }),
    { authenticated: true, identities: 'Avery Example', shell: true, button: true });
  // One more renamed destination is still LinkedIn in English; two are not.
  await authCase('current_one_label_renamed', current({ labels: ['Home', 'Network', 'Jobs', 'Messages', 'Notifications'] }),
    { ...signedOut, needsAccountMenu: true, shell: true, button: true });
  await authCase('current_two_labels_renamed', current({ labels: ['Home', 'Network', 'Jobs', 'Messages', 'Alerts'] }),
    { ...noEvidence, identities: '', button: false });
  // Another language shares a word or two with English at most.
  await authCase('current_other_language',
    current({ labels: ['Accueil', 'Réseau', 'Emplois', 'Messagerie', 'Notifications'], me: '<button>Vous</button>' }) + menu([profileLink('Avery Example')]),
    { ...noEvidence, button: false });
  await authCase('current_two_account_buttons', current({ me: plainMe + plainMe }) + menu([profileLink('Avery Example')]),
    { ...noEvidence, identities: 'Avery Example', button: false });
  await authCase('current_account_button_hidden', current({ me: '<button style="display:none">Me</button>' }),
    { ...noEvidence, identities: '', button: false });
  // "Me" as LinkedIn's page has it (the sign-in diagnostic, 29 December
  // 2026): an element marked as a button, not a button element, with an
  // open or closed mark and the account's photo without a description; the
  // account menu opens outside the header. It counts as the account button,
  // and every other rule holds: one English header, one such control, one
  // name, no check.
  const markedMe = (style = '') => `<div role="button" tabindex="0" aria-expanded="false" style="display:inline-block;${style}">` +
    '<img alt="" width="24" height="24" style="display:inline-block">Me<span aria-hidden="true"> ▾</span></div>';
  await authCase('current_marked_me_menu_closed', current({ me: markedMe() }),
    { ...signedOut, identities: '', needsAccountMenu: true, shell: true, button: true });
  await authCase('current_marked_me_menu_open', current({ me: markedMe() }) + menu([profileLink('Avery Example')]),
    { authenticated: true, challenge: false, identities: 'Avery Example', needsAccountMenu: false, shell: true, button: true });
  await authCase('current_marked_me_two_names', current({ me: markedMe() }) + menu([profileLink('Avery Example'), profileLink('Robin Sample')]),
    { ...signedOut, identities: 'Avery Example|Robin Sample', needsAccountMenu: false });
  await authCase('current_two_marked_me', current({ me: markedMe() + markedMe() }) + menu([profileLink('Avery Example')]),
    { ...noEvidence, identities: 'Avery Example', button: false });
  await authCase('current_marked_me_and_button_me', current({ me: markedMe() + plainMe }) + menu([profileLink('Avery Example')]),
    { ...noEvidence, identities: 'Avery Example', button: false });
  await authCase('current_marked_me_hidden', current({ me: markedMe('display:none') }) + menu([profileLink('Avery Example')]),
    { ...noEvidence, identities: 'Avery Example', button: false });
  await authCase('current_marked_me_other_language',
    current({ labels: ['Accueil', 'Réseau', 'Emplois', 'Messagerie', 'Notifications'],
      me: markedMe().replace('>Me<', '>Vous<') }) + menu([profileLink('Avery Example')]),
    { ...noEvidence, button: false });
  // A "Me" that is a link, holds one or sits in one could take the page
  // elsewhere: it still marks LinkedIn's navigation, but the reader finds no
  // account button to press there (30 December 2026 review).
  const elsewhere = 'https://elsewhere-fixture.test/';
  for (const [code, me] of [
    ['current_marked_me_is_a_link', `<a role="button" href="${elsewhere}">Me</a>`],
    ['current_marked_me_inside_a_link', `<a href="${elsewhere}">${markedMe()}</a>`],
    ['current_marked_me_holding_a_link', markedMe().replace('>Me<', `><a href="${elsewhere}">Me</a><`)],
  ]) await authCase(code, current({ me }), { ...signedOut, identities: '', needsAccountMenu: true, shell: true, button: false });
  // On the sign-in address, a signed-in account's navigation with its "Me"
  // is no sign-in form, and the look of a sign-in that has to be seen says
  // it is there, with what the page showed in the same look (30 December
  // 2026 review: such a header was drawn on the sign-in address and replaced
  // by the form a moment later).
  await evaluate("history.replaceState(null, '', '/login')");
  for (const [code, html, navigation] of [['account_navigation_at_sign_in', current({ me: markedMe() }), true],
    ['form_only_at_sign_in', '<form><input name="session_key"><input type="password"><button type="submit">Sign in</button></form>', false]]) {
    await showNavigation(html);
    const opening = await evaluate(authWithPageOnOwnSite);
    if (opening.accountNavigation !== navigation || opening.shell !== false || opening.challenge !== true ||
        (navigation && opening.signInForm === true) || opening.signInPage?.navigation !== navigation ||
        opening.signInPage?.forms !== (navigation ? 0 : 1)) {
      throw new Error(`opening_look_wrong:${code}:${JSON.stringify({ ...opening, identities: undefined, names: undefined })}`);
    }
  }
  await evaluate("document.querySelectorAll('body > form').forEach(element => element.remove())");
  await evaluate(`history.replaceState(null, '', '/jobs/view/${jobId}/')`);
  // The feed's own "Network" tab alone is not LinkedIn's navigation.
  await authCase('feed_tabs_only', '<header><nav><button>For you</button><button>Network</button></nav></header>',
    { ...noEvidence, identities: '', button: false });

  // The sign-in diagnostic: counts and yes/no answers, from the page's own
  // header and navigation and the open account menu only. A header in the
  // page's content (a post, a job card) and its photos are not looked at;
  // of the page as a whole only its headers and navigation bars are counted.
  const structureCase = async (code, html, check, point = null) => {
    await showNavigation(html);
    const seen = await evaluate(structureOnOwnSite(point));
    const text = JSON.stringify(seen);
    for (const leak of ['Avery', 'Robin', 'avery-example', 'own-site-fixture', 'http', 'Sign', 'Recruiter']) {
      if (text.includes(leak)) throw new Error(`structure_leaked:${code}:${leak}`);
    }
    const wrong = check(seen);
    if (wrong) throw new Error(`structure_wrong:${code}:${wrong}:${text}`);
  };
  // A post's header near the top of the page, and a header far down it.
  const otherHeader = style => `<header style="${style}"><img alt="Robin Sample" width="40" height="40" style="display:inline-block">` +
    '<a href="#">Robin Sample</a><button>Me</button><button>Follow</button></header>';
  await evaluate(`document.querySelector('main').insertAdjacentHTML('afterbegin',
    '<article id="post">' + ${JSON.stringify(otherHeader('position:fixed;top:150px;left:300px'))} + '</article>')`);
  await evaluate(`document.body.insertAdjacentHTML('beforeend',
    '<div id="far">' + ${JSON.stringify(otherHeader('position:absolute;top:900px;left:0'))} + '</div>')`);
  await structureCase('current_closed_with_other_headers', current(), seen =>
    seen.landmarks.headers !== 4 ? 'headers' : seen.landmarks.pageAreas !== 2 ? 'page_areas'
      : seen.landmarks.contentAreas !== 2 ? 'content_areas' : seen.areas.length !== 2 ? 'areas'
      : seen.areas[0].english !== true || seen.areas[0].network !== true || seen.areas[0].myNetwork !== false ? 'english'
      : seen.areas[0].photos !== 1 || seen.areas[0].describedPhotos !== 0 ? 'photos'
      : seen.areas[1].english !== false || seen.areas[1].photos !== 0 ? 'feed_tabs'
      : seen.reader.english !== 1 || seen.reader.accountButtons !== 1 || seen.reader.needsMenu !== true ? 'reader'
      : seen.candidate.count !== 1 || seen.candidate.reader !== true || seen.candidate.tag !== 'button' ? 'candidate'
      : seen.accountMenu.found !== 0 ? 'menu' : null);
  await evaluate("document.querySelector('#post').remove(); document.querySelector('#far').remove()");
  // The open menu, as LinkedIn may write it: "Sign Out", and the name in the
  // link's first line. The reader's rule wants "Sign out"; the diagnostic says so.
  const capitalMenu = entries =>
    `<div role="menu">${entries.map(entry => `<div>${entry}</div>`).join('')}<div><a href="#">Sign Out</a></div></div>`;
  await structureCase('current_open_sign_out_capital', current() + capitalMenu([profileLink('Avery Example')]), seen => {
    const [menu] = seen.accountMenu.menus;
    return seen.accountMenu.found !== 1 ? 'found' : menu.reader !== false ? 'reader'
      : menu.signOutExact !== false || menu.signOutAnyCase !== true ? 'sign_out'
      : menu.ownProfileLinks !== 1 || menu.firstLines !== 1 || menu.viewProfileLines !== 0 || menu.names !== 1 ? 'names'
      : seen.reader.menus !== 0 || seen.reader.names !== 0 ? 'reader_names' : null;
  });
  // The menu the account button names as what it opens, wherever it is.
  const controlling = '<button aria-controls="account-menu" aria-expanded="true" aria-haspopup="menu">Me</button>';
  await structureCase('current_open_controlled_menu', current({ me: controlling }) +
    '<div id="account-menu"><a href="https://own-site-fixture.test/in/avery-example/">View profile</a><h3>Avery Example</h3><a href="#">Sign out</a></div>',
  seen => {
    const [menu] = seen.accountMenu.menus;
    return seen.candidate.expanded !== 'true' || seen.candidate.popup !== true || seen.candidate.controlsMenu !== true ? 'candidate'
      : seen.accountMenu.found !== 1 || menu.controlled !== true || menu.role !== 'none' ? 'found'
      : menu.signOutExact !== true || menu.viewProfileLines !== 1 || menu.names !== 0 || menu.headings !== 1 ? 'facts' : null;
  });
  // Two English navigations: the reader's button cannot be looked for.
  await structureCase('two_bars_not_reached', modern(english, 'Me') + modern(english, 'Me'), seen =>
    seen.reader.english !== 2 ? 'english' : seen.reader.accountButtons !== 'not_reached' || seen.reader.photoLayout !== 'not_reached' ||
      seen.reader.photos !== 'not_reached' ? 'not_reached' : seen.candidate.count !== 2 || 'tag' in seen.candidate ? 'candidate' : null);
  // "Me" only in the button's label, around the account's photo.
  const labelledMe = '<button aria-label="Me"><img alt="Avery Example" width="24" height="24" style="display:inline-block"></button>';
  await structureCase('labelled_me', current({ me: labelledMe }), seen =>
    seen.reader.english !== 1 || seen.reader.accountButtons !== 0 || seen.reader.needsMenu !== false ? 'reader'
      : seen.areas[0].meByLabel !== 1 || seen.areas[0].meByText !== 0 || seen.areas[0].describedPhotos !== 1 ? 'area'
      : seen.candidate.count !== 1 || seen.candidate.byLabel !== true || seen.candidate.reader !== false ? 'candidate' : null);
  // With a point: whether the diagnostic's button is what lies under it.
  await showNavigation(current());
  const box = (await evaluate(structureOnOwnSite(null))).candidate;
  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await structureCase('hit', current(), seen => seen.candidate.hit !== true || seen.candidate.underInArea !== true ? 'hit'
    : seen.candidate.navigable !== false ? 'navigable' : null, centre);
  // A "Me" that is a plain link, or a marked one, to another site: the
  // diagnostic says so, and a point over it is no hit (it is never pressed).
  for (const [code, me] of [['me_is_a_plain_link', `<a href="${elsewhere}">Me</a>`],
    ['me_is_a_marked_link', `<a role="button" href="${elsewhere}">Me</a>`]]) {
    await showNavigation(current({ me }));
    const link = (await evaluate(structureOnOwnSite(null))).candidate;
    await structureCase(code, current({ me }), seen =>
      seen.candidate.count !== 1 || seen.candidate.tag !== 'a' || seen.candidate.navigable !== true ? 'candidate'
        : seen.candidate.hit !== false || seen.candidate.underInArea !== true ? 'hit' : null,
    { x: link.x + link.width / 2, y: link.y + link.height / 2 });
  }
  await structureCase('miss', current(), seen => seen.candidate.hit !== false ? 'miss' : null, { x: 5, y: 600 });
  await showNavigation('<nav class="global-nav"></nav>');

  await evaluate(`document.querySelector('#more').textContent = 'Expand hidden text';
    document.querySelector('#more').setAttribute('aria-expanded', 'false')`);
  const ambiguous = await evaluate(expansionExpression);
  if (!ambiguous.expansionAmbiguous) throw new Error('unknown_collapse_not_rejected');
  const rejected = await evaluate(detailExpression(ambiguous));
  if (rejected.description !== '') throw new Error('partial_description_not_rejected');
  await evaluate(`document.querySelectorAll('main h2')[1].remove()`);
  const unbounded = await evaluate(expansionExpression);
  if (unbounded.boundaryKnown !== false) throw new Error('missing_boundary_not_detected');
  const withoutBoundary = await evaluate(detailExpression(unbounded));
  if (withoutBoundary.description !== '') throw new Error('unbounded_description_not_rejected');

  // A visible explicit zero state is authoritative even when LinkedIn renders
  // a recommendation heading and recommendation cards on the same page.
  await evaluate(`document.body.innerHTML = '<main><div class="jobs-search-no-results">No matching jobs found</div><h2 class="jobs-search-results-list__title-heading">Jobs you may be interested in</h2><ul><li data-occludable-job-id="4455200000">Recommendation</li></ul></main>'`);
  const zero = await evaluate(zeroExpression);
  if (zero.count !== 1 || zero.title !== 'Jobs you may be interested in') {
    throw new Error('visible_zero_recommendation_boundary_failed');
  }

  // Real pages preload a hidden, zero-size reCAPTCHA frame while signed in.
  // A displayed challenge must still stop collection.
  await evaluate(`const frame = document.createElement('iframe');
    frame.id = 'captcha-test'; frame.src = '/captcha'; frame.style.display = 'none';
    document.body.append(frame)`);
  if (await challengeSeen()) throw new Error('hidden_captcha_false_positive');
  await evaluate(`document.querySelector('#captcha-test').style.cssText = 'display:block;border:0;width:0;height:0'`);
  if (await challengeSeen()) throw new Error('zero_size_captcha_false_positive');
  await evaluate(`document.querySelector('#captcha-test').style.cssText = 'display:block;width:300px;height:150px'`);
  if (!await challengeSeen()) throw new Error('visible_captcha_not_detected');

  // The familiar outer wrapper is inert; the nested anonymous scroll container
  // lazily supplies titles only as its cards enter view, like the live search UI.
  await evaluate(`document.body.innerHTML = '<div class="scaffold-layout__list" style="height:180px;overflow:visible"><div id="actual-list" style="height:180px;overflow:auto"><ul style="margin:0;padding:0"></ul></div></div>';
    const list = document.querySelector('#actual-list');
    for (let i=0; i<25; i++) {
      const card=document.createElement('li'); card.dataset.occludableJobId=String(4455000000+i);
      card.style.cssText='height:70px;list-style:none'; list.querySelector('ul').append(card);
    }
    const populate=()=>[...list.querySelectorAll('li')].forEach((card,i)=>{
      const bounds=card.getBoundingClientRect(), viewport=list.getBoundingClientRect();
      if (bounds.bottom>=viewport.top && bounds.top<=viewport.bottom) card.textContent='Job '+i;
    });
    list.addEventListener('scroll',populate); populate();`);
  // The expression only looks: it says where the list is, how far it has
  // moved and whether it is at its end. The list itself is moved by the wheel,
  // with the pointer over the part the expression names, as the reader does
  // it (verify-linkedin-pace.mjs checks that with the real reader).
  const scrollExpression = generate(scrollTemplate);
  const before = await evaluate(`document.querySelector('#actual-list').scrollTop`);
  const looked = await evaluate(scrollExpression);
  if (!looked.boundaryKnown || looked.atEnd !== false || looked.top !== 0 || !(looked.area?.height > 40) ||
      (await evaluate(`document.querySelector('#actual-list').scrollTop`)) !== before) {
    throw new Error('list_look_moved_the_list');
  }
  const rowsExpression = generate(rowsTemplate);
  // Cards fill from scroll events, which Chrome dispatches once per rendered
  // frame. After each scroll, wait for two frames so its scroll event has run
  // before the next observation; a fixed sleep lets a busy runner scroll past
  // cards that never received one. One overall limit bounds the whole loop.
  const nextFrames = `new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`;
  const scrollDeadline = Date.now() + 15000;
  const scrollStep = expression => beforeDeadline(evaluate(expression), scrollDeadline, 'lazy_card_scrolling_timeout');
  let stable = 0, priorCount = -1, populated = 0;
  const wheelAt = { x: Math.round(looked.area.x + looked.area.width / 2), y: Math.round(looked.area.y + looked.area.height / 2) };
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...wheelAt, button: 'none', buttons: 0, pointerType: 'mouse' }, sessionId);
  let wheelTurns = 0;
  for (let attempt=0; attempt<80; attempt++) {
    populated = await scrollStep(`[...document.querySelectorAll('[data-occludable-job-id]')].filter(card=>card.innerText).length`);
    const atEnd = await scrollStep(scrollExpression);
    // Looking twice moves nothing.
    if ((await scrollStep(scrollExpression)).top !== atEnd.top) throw new Error('list_look_moved_the_list');
    stable = atEnd.boundaryKnown && atEnd.atEnd && populated === priorCount ? stable + 1 : 0;
    priorCount = populated;
    if (stable >= 3) break;
    if (!atEnd.atEnd) {
      await beforeDeadline(cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', ...wheelAt, deltaX: 0, deltaY: 100, pointerType: 'mouse' }, sessionId),
        scrollDeadline, 'lazy_card_scrolling_timeout');
      wheelTurns += 1;
    }
    await scrollStep(nextFrames);
  }
  const scrollPositions = await evaluate(`({outer:document.querySelector('.scaffold-layout__list').scrollTop,inner:document.querySelector('#actual-list').scrollTop})`);
  if (populated !== 25 || stable < 3 || scrollPositions.outer !== 0 || scrollPositions.inner <= 0 || wheelTurns < 10) {
    throw new Error('lazy_card_scrolling_incomplete');
  }

  // The current two-pane search DOM also renders job-feed cards elsewhere in
  // the page. They carry data-job-id but are not members of the search result
  // list and may have no canonical /jobs/view link. Modern result-list roots
  // must bound extraction while retaining lazy result placeholders.
  await evaluate(`(() => { document.body.innerHTML = '<div class="jobs-search-results-list__title-heading">3 results</div><main><div id="results" style="height:180px;overflow:auto"><ul></ul></div></main><h2 id="recommendation-heading">Jobs you may be interested in</h2><ul id="recommendations"></ul><aside id="feed"></aside>';
    const list = document.querySelector('#results ul');
    for (let i=0; i<2; i++) {
      const item=document.createElement('li');
      item.dataset.occludableJobId=String(4455100000+i);
      item.className='scaffold-layout__list-item';
      item.innerHTML='<div class="job-card-container" data-job-id="'+(4455100000+i)+'"><a class="job-card-list__title--link" href="/jobs/view/'+(4455100000+i)+'/">Job '+i+'</a></div>';
      if (i === 0) item.querySelector('a').innerText='Job 0\\nPromoted';
      list.append(item);
    }
    const legacy=document.createElement('li');
    legacy.className='jobs-search-results__list-item';
    legacy.innerHTML='<a class="job-card-list__title--link" href="/jobs/view/4455100002/">Legacy result</a>';
    list.append(legacy);
    const unresolved=document.createElement('li');
    unresolved.className='jobs-search-results__list-item';
    list.append(unresolved);
    const recommendations=document.querySelector('#recommendations');
    for (let i=0; i<2; i++) {
      const item=document.createElement('li'); item.dataset.occludableJobId=String(4455190000+i);
      item.innerHTML='<a class="job-card-list__title--link" href="/jobs/view/'+(4455190000+i)+'/">Recommendation '+i+'</a>';
      recommendations.append(item);
    }
    const feed=document.querySelector('#feed');
    for (let i=0; i<9; i++) {
      const card=document.createElement('div');
      card.className='job-card-container jobs-feed-job-posting-card--underline-title-on-hover';
      card.dataset.jobId='feed-card-'+i;
      card.dataset.viewName='job-card';
      card.innerHTML='<a class="job-card-list__title--link">Feed card '+i+'</a>';
      feed.append(card);
    } })()`);
  const boundedRows = await evaluate(rowsExpression);
  const identifiedRows = boundedRows.items.filter(row => /^445510000[0-2]$/.test(row.jobId) && row.title);
  const unresolvedRows = boundedRows.items.filter(row => !/^\d{6,40}$/.test(row.jobId || ''));
  if (!boundedRows.boundaryKnown || boundedRows.recommendationCount !== 2 || boundedRows.items.length !== 4 || identifiedRows.length !== 3 ||
      unresolvedRows.length !== 1 || boundedRows.items.find(row => row.jobId === '4455100000')?.title !== 'Job 0') {
    throw new Error('modern_search_boundary_failed');
  }
  const boundedScrollEnd = await evaluate(scrollExpression);
  if (!boundedScrollEnd.boundaryKnown || boundedScrollEnd.atEnd !== true) {
    throw new Error('modern_search_scroll_boundary_failed');
  }
  await evaluate(`const second=document.createElement('ul');
    second.innerHTML='<li data-occludable-job-id="4455180000"><a class="job-card-list__title--link" href="/jobs/view/4455180000/">Ambiguous result</a></li>';
    document.querySelector('#recommendation-heading').before(second)`);
  const ambiguousRows = await evaluate(rowsExpression);
  if (ambiguousRows.boundaryKnown || ambiguousRows.items.length !== 0) {
    throw new Error('ambiguous_search_boundary_not_rejected');
  }
  // The zero banner can replace the real result list after the first probe and
  // after cards have already accumulated. The final footer observation remains
  // authoritative and the shared finalizer must discard those earlier cards.
  const accumulatedCount = boundedRows.items.length;
  await evaluate(`document.body.innerHTML = '<main><div class="jobs-search-no-results">No matching jobs found</div><h2 class="jobs-search-results-list__title-heading">Jobs you may be interested in</h2><ul><li data-occludable-job-id="4455170000">Recommendation</li></ul></main>'`);
  const delayedFooter = await evaluate(footerExpression);
  const delayedZero = explicitZeroResult({}, 1, delayedFooter,
    {stableAtEndObservations: 2, recommendationCardsExcluded: 1});
  if (accumulatedCount === 0 || !delayedFooter.zero || delayedZero.items.length !== 0 ||
      !delayedZero.exhausted || !delayedZero.fullyLoaded || delayedZero.stopReason !== null ||
      !delayedZero.verification.resultBoundaryKnown) {
    throw new Error('delayed_zero_did_not_discard_accumulated_cards');
  }
  // The result pages' controls, as button elements or as elements marked as
  // buttons: the same answer either way. Nothing here is pressed.
  for (const tag of ['button', 'div role="button"']) {
    const close = tag.split(' ')[0];
    const control = (label, text, extra = '') => `<${tag} aria-label="${label}"${extra}>${text}</${close}>`;
    await evaluate(`document.body.innerHTML = ${JSON.stringify('<main><div class="jobs-search-pagination">' +
      control('Page 1', '1', ' aria-current="true"') + control('Page 2', '2') + control('Page 3', '3') +
      control('View next page', 'Next') + '</div></main>')}`);
    const footer = await evaluate(footerExpression);
    if (footer.hasNext !== true || footer.nextDisabled !== false || footer.currentPage !== 1 ||
        footer.pageNumbers.join() !== '1,2,3') throw new Error(`footer_wrong:${close}:${JSON.stringify(footer)}`);
    await evaluate(`document.querySelector('[aria-label="View next page"]').setAttribute('aria-disabled', 'true')`);
    const last = await evaluate(footerExpression);
    if (last.hasNext !== false || last.nextDisabled !== true) throw new Error(`footer_last_page_wrong:${close}`);
  }
  socket.close();
} finally {
  socket?.close();
  chrome.kill('SIGTERM');
  const killTimeout = setTimeout(() => chrome.kill('SIGKILL'), 2000);
  killTimeout.unref();
  await chromeExited;
  clearTimeout(killTimeout);
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  // Chrome child processes can finish writing after the main process exits.
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
