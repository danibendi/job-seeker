// A LinkedIn-shaped test page: a signed-in navigation bar, a lazily filled
// result list beside a job pane, a job's own page and a checkpoint page. It is
// entirely fictional, is served only inside the test browser under a reserved
// test host, and never contacts LinkedIn.
//
// The page keeps a tally of the input it received (in sessionStorage, so it
// survives page changes): how many wheel turns and pointer moves, and what each
// click landed on. The checks read that tally to prove the reader used real
// pointer and wheel input and never pressed anything it must not. Once a page
// has turned into a security check, the tally also counts every pointer move,
// click and wheel turn that was sent at or after that moment and arrived
// (`afterCheck`). An event carries the time the browser was asked for it
// (`timeStamp`). A busy page can handle a wheel turn tens of milliseconds
// after it was sent, so counting by arrival would blame the reader for input
// it sent before the page turned.

export const TEST_ORIGIN = 'https://jobs-fixture.test';
export const ACCOUNT_NAME = 'Sam Fixture';
export const FIRST_JOB_ID = 4455000100;
export const RESULT_COUNT = 25;
// Jobs in the result list that behave in a particular way when clicked.
export const STALE_PANE_INDEXES = [12, 13]; // the address changes but the pane keeps the previous job
export const TRACKED_STALE_PANE_INDEX = 12; // and the previous job's link then names this job in its tracking
export const ELSEWHERE_BASE_INDEX = 11; // on that variant's page, the click on this job sends relative links to another site
export const OWN_PAGE_INDEX = 15; // the click opens the job's own page
export const CHECKPOINT_INDEX = 5; // the click lands on a security check
export const REFUSED_JOB_ID = '4455999429'; // its own page answers "too many requests"
export const COVERED_MORE_INDEX = 9; // "… more" is covered; the rest of the text is in the page, hidden
export const UNSHOWN_TAIL_INDEX = 10; // "… more" is covered; the rest of the text is not in the page
export const REFUSED_PANE_INDEX = 17; // the click's own request is answered "too many requests"
export const DECOY_TITLE_INDEX = 6; // on the decoy page, this card's title leads to another job
export const SLUGGED_PANE_INDEX = 19; // its pane links to it with the title before the number and tracking after it
export const CHECK_WHILE_READING_INDEX = 14; // while this job is read beside the list, the page goes to a security check
export const OTHER_ACCOUNT_NAME = 'Robin Sample';
// Another site a page loads from. It refuses every request, and that says
// nothing about the account.
export const ELSEWHERE_ORIGIN = 'https://elsewhere-fixture.test';
// A name under the test site: a refusal there is the site refusing the reader.
export const OWN_SUBDOMAIN_ORIGIN = 'https://api.jobs-fixture.test';
// Search pages that behave in a particular way, chosen by the search words.
export const VARIANTS = {
  translated: 'translated', // the navigation is not in English
  nameless: 'nameless', // the account menu names nobody
  otherAccount: 'other-account', // the account menu names somebody else
  coveredMenu: 'covered-menu', // the account button cannot be pressed
  stuckList: 'stuck-list', // the wheel does not reach the result list
  decoyTitle: 'decoy-title', // one card's title leads to another job's page
  elsewhereBase: 'elsewhere-base', // once one job is clicked, the page's relative links lead to another site
  checkMidScroll: 'check-mid-scroll', // a security check appears over the page while its list is scrolled
  lateNavigation: 'late-navigation', // the navigation is drawn a few seconds after the page loads
  // Chosen by the cookie `fixture_variant`, for pages without search words:
  signOutCapital: 'sign-out-capital', // the account menu says "Sign Out"
  labelledMe: 'labelled-me', // the account button says "Me" only in its label, around the account's photo
  lateSignInForm: 'late-sign-in-form', // the sign-in page draws its form a moment after it loads
  rememberedAccount: 'remembered-account', // the sign-in page greets a remembered account and asks only for a password
};
// How long after loading the sign-in page draws its form, in the late variant.
export const LATE_FORM_MS = 1_500;
// How long after loading a page draws its navigation, in the late variant:
// longer than the reader's one second look again.
export const LATE_NAVIGATION_MS = 2_500;
// What a security check that appears over a page says. The checks show the
// same words when they turn a page themselves.
export const CHECK_WORDS = 'Security verification. Complete this check to continue.';

/** The fictional job behind an ID. Used by the page and by the checks. */
export function jobFor(id) {
  const number = Number(id);
  const titles = ['Program Manager', 'Delivery Lead', 'Operations Analyst', 'Project Coordinator', 'Release Manager'];
  const companies = ['Example Corp', 'Sample Works', 'Placeholder Labs', 'Fictional Systems'];
  const places = ['Springfield, Exampleland', 'Rivertown, Exampleland', 'Lakeside, Exampleland'];
  const sentences = [
    'Coordinate delivery across several teams and keep the plan honest.',
    'Track risks and dependencies, and raise them before they bite.',
    'Run the weekly review and write down what was decided.',
    'Work with engineering, design and support on shared milestones.',
    'Keep stakeholders informed with short, plain status notes.',
    'Improve how the team estimates, plans and reports its work.',
  ];
  const paragraphs = 3 + (number % 7) * 2;
  const body = [];
  for (let index = 0; index < paragraphs; index++) {
    body.push([0, 1, 2, 3].map(offset => sentences[(number + index * 5 + offset) % sentences.length]).join(' '));
  }
  return {
    id: String(id),
    title: titles[number % titles.length] + ' ' + (number % 97),
    company: companies[number % companies.length],
    location: places[number % places.length],
    intro: 'Role reference R-' + id + '. ' + body.slice(0, 2).join(' '),
    tail: body.slice(2).concat('Closing note T-' + id + '.'),
    blurb: 'Company blurb B-' + id + ' must stay out of the description.',
  };
}

function pageScript(config) {
  const { firstJobId, resultCount, staleIndexes, ownPageIndex, checkpointIndex, accountName } = config;
  const variant = new URLSearchParams(location.search).get('keywords') ??
    (document.cookie.match(/(?:^|; )fixture_variant=([^;]*)/) || [])[1] ?? null;
  const tally = () => JSON.parse(sessionStorage.getItem('tally') || 'null') ||
    { wheel: 0, wheelBack: 0, wheelUntrusted: 0, oddWheelDeltas: 0, moves: 0, listScrolls: 0, clicks: [],
      turned: false, afterCheck: 0 };
  const record = change => { const value = tally(); change(value); sessionStorage.setItem('tally', JSON.stringify(value)); };
  // Sent at or after the page turned. Absolute times, so a mark made on an
  // earlier page still holds on the next one.
  const late = (value, event) => value.turned &&
    performance.timeOrigin + event.timeStamp >= (value.turnedAt ?? Number.NEGATIVE_INFINITY);
  const label = target => {
    if (target.closest('#me')) return 'me';
    if (target.closest('.more')) return 'more';
    const title = target.closest('a.job-card-list__title--link');
    if (title) return 'title:' + title.closest('[data-job-id]').dataset.jobId;
    for (const name of ['apply', 'save', 'dismiss']) if (target.closest('.' + name)) return name;
    if (target.closest('[role="menu"]')) return 'menu';
    if (target.closest('.cover')) return 'cover';
    return 'other';
  };
  // Something transparent lying over a control, so the pointer cannot reach it.
  const covered = control => {
    const wrap = element('span', { style: 'position:relative;display:inline-block' });
    wrap.append(control, element('div', { class: 'cover', style: 'position:absolute;inset:-6px' }));
    return wrap;
  };
  document.addEventListener('click', event => record(value => {
    if (late(value, event)) value.afterCheck += 1;
    value.clicks.push({ on: label(event.target), trusted: event.isTrusted });
  }), true);
  document.addEventListener('wheel', event => record(value => {
    if (late(value, event)) value.afterCheck += 1;
    if (!event.isTrusted) value.wheelUntrusted += 1;
    if (Math.abs(event.deltaY) % 100 !== 0 || event.deltaY === 0) value.oddWheelDeltas += 1;
    if (event.deltaY < 0) value.wheelBack += 1; else value.wheel += 1;
  }), { capture: true, passive: true });
  document.addEventListener('mousemove', event => {
    if (event.isTrusted) record(value => { value.moves += 1; if (late(value, event)) value.afterCheck += 1; });
  }, true);
  // From here on the page is a security check: input that still arrives is counted.
  const turn = () => record(value => { value.turned = true; value.turnedAt = performance.timeOrigin + performance.now(); });

  const element = (tag, attributes = {}, text = '') => {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    if (text) node.textContent = text;
    return node;
  };
  const jobView = job => {
    const index = Number(job.id) - firstJobId;
    const view = element('div', { class: 'job-view' });
    const company = element('div', { 'aria-label': 'Company, ' + job.company + '.' });
    company.append(element('p', {}, job.company));
    const title = element('p');
    const own = index === config.sluggedPaneIndex ? '/jobs/view/senior-fixture-role-' + job.id + '/?trk=fixture' : '/jobs/view/' + job.id + '/';
    title.append(element('a', { href: own }, job.title));
    const actions = element('div', { class: 'actions' });
    actions.append(element('button', { class: 'apply' }, 'Easy Apply'), element('button', { class: 'save' }, 'Save'));
    const tail = element('div', { class: 'tail', hidden: '' });
    const fillTail = () => { for (const paragraph of job.tail) tail.append(element('p', {}, paragraph)); };
    // Most jobs hold their whole text in the page and only hide the rest. One
    // fetches the rest when "… more" is pressed, so until then it is nowhere.
    if (index !== config.unshownTailIndex) fillTail();
    const more = element('button', { class: 'more' }, '… more');
    more.addEventListener('click', () => {
      if (!tail.firstChild) fillTail();
      tail.hidden = false;
      more.textContent = '… less';
    });
    const intro = element('div', { class: 'intro' });
    intro.append(element('p', {}, job.intro));
    const press = [config.coveredMoreIndex, config.unshownTailIndex].includes(index) ? covered(more) : more;
    view.append(company, title, element('p', {}, job.location + ' · 3 days ago'), element('span', {}, 'Hybrid'), actions,
      element('h2', {}, 'About the job'), intro, tail, press,
      element('h2', {}, 'About the company'), element('p', {}, job.blurb));
    return view;
  };
  // LinkedIn's desktop navigation as a real signed-in page showed it on 29
  // December 2026: "Network" (once "My Network") with count badges and
  // "More" in the bar, and "Me" set apart beside "For Business" and a
  // Recruiter link, in the same header.
  const navigation = () => {
    const header = element('header');
    const nav = element('nav');
    // A made-up language stands in for any interface that is not English.
    const translated = variant === config.variants.translated;
    const labels = translated ? ['Domo', 'Reto', 'Laboroj', 'Mesagoj', 'Sciigoj', 'Pli'] :
      ['Home', 'Network', 'Jobs', 'Messaging', 'Notifications', 'More'];
    const badges = { 1: '3', 3: '2', 4: '99+' };
    labels.forEach((name, index) => {
      const item = element(index === labels.length - 1 ? 'button' : 'a', {});
      if (badges[index]) item.append(element('span', {}, badges[index]), element('br'));
      item.append(name);
      nav.append(item);
    });
    const apart = element('div');
    const labelled = variant === config.variants.labelledMe;
    // "Me" as the sign-in diagnostic found it on 29 December 2026: an element
    // marked as a button (not a button element), with an open or closed mark,
    // holding the account's photo without a description.
    const me = labelled ? element('button', { id: 'me', 'aria-label': 'Me' })
      : element('div', { id: 'me', role: 'button', tabindex: '0', 'aria-expanded': 'false', style: 'display:inline-block' });
    me.append(element('img', { alt: labelled ? accountName : '', width: '24', height: '24', style: 'display:inline-block' }));
    if (!labelled) me.append(translated ? 'Mi' : 'Me', element('span', { 'aria-hidden': 'true' }, ' ▾'));
    apart.append(variant === config.variants.coveredMenu ? covered(me) : me, element('span', {}, '|'),
      element('button', {}, translated ? 'Por Komerco' : 'For Business'), element('a', {}, 'Recruiter Lite'));
    header.append(nav, apart);
    // The account menu opens outside the header, at the end of the page.
    me.addEventListener('click', () => {
      const open = document.querySelector('#account-menu');
      if (!labelled) me.setAttribute('aria-expanded', open ? 'false' : 'true');
      if (open) { open.remove(); return; }
      const menu = element('div', { role: 'menu', id: 'account-menu' });
      if (variant !== config.variants.nameless) {
        const profile = element('a', { href: '/in/sam-fixture/' });
        profile.append(variant === config.variants.otherAccount ? config.otherAccountName : accountName,
          element('br'), translated ? 'Vidi profilon' : 'View profile');
        menu.append(profile);
      }
      menu.append(element('span', {}, translated ? 'Elsaluti' : variant === config.variants.signOutCapital ? 'Sign Out' : 'Sign out'));
      document.body.append(menu);
    });
    return header;
  };
  // Every page asks another site for something, as real pages do. That site
  // refuses, which is not the test site refusing the reader.
  fetch(config.elsewhere + '/beacon', { mode: 'no-cors' }).catch(() => {});

  const path = location.pathname;
  const main = element('main');
  if (/^\/checkpoint\//.test(path)) {
    turn();
    main.append(element('h1', {}, 'Security verification'), element('p', {}, 'Complete this check to continue.'));
    document.body.append(main);
    return;
  }
  if (/^\/login\/?$/.test(path)) {
    main.append(element('h1', {}, 'Sign in'));
    document.body.append(main);
    const form = element('form', { action: '/checkpoint/lg/login-submit', method: 'post' });
    const field = (attributes) => {
      const input = element('input', attributes);
      input.style.cssText = 'display:block;width:240px;height:28px;margin:6px 0';
      return input;
    };
    if (variant === config.variants.rememberedAccount) {
      // Shaped like a remembered-account page: a greeting with the name, no username field.
      form.append(element('p', {}, 'Welcome back, ' + accountName),
        field({ type: 'password', name: 'session_password', autocomplete: 'current-password' }),
        element('button', { type: 'submit' }, 'Sign in'));
      main.append(form);
    } else if (variant === config.variants.lateSignInForm) {
      form.append(field({ type: 'text', name: 'session_key', autocomplete: 'username' }),
        field({ type: 'password', name: 'session_password', autocomplete: 'current-password' }),
        element('button', { type: 'submit' }, 'Sign in'));
      setTimeout(() => main.append(form), config.lateFormMs);
    }
    return;
  }
  if (variant === config.variants.lateNavigation) {
    document.body.append(main);
    setTimeout(() => document.body.prepend(navigation()), config.lateNavigationMs);
  } else {
    document.body.append(navigation(), main);
  }
  const ownPage = path.match(/^\/jobs\/view\/(\d+)\/$/);
  if (ownPage) {
    main.append(jobView(jobFor(ownPage[1])));
    return;
  }
  if (!/^\/jobs\/search\/?$/.test(path)) {
    main.append(element('h1', {}, 'Jobs'));
    return;
  }

  const layout = element('div', { class: 'scaffold-layout' });
  const listSide = element('div', { class: 'scaffold-layout__list' });
  listSide.append(element('div', { class: 'jobs-search-results-list__subtitle' }, resultCount + ' results'));
  const scroller = element('div', { id: 'list-scroll' });
  const list = element('ul');
  const pane = element('div', { class: 'scaffold-layout__detail' });
  let shown = null;
  const show = id => { pane.replaceChildren(jobView(jobFor(id))); shown = id; };
  // One job sends the page to a security check while it is being read: at the
  // second wheel turn or pointer move over that job, beside the list, after it
  // was shown. A quick glance may read a job without turning the wheel at
  // all, so the wheel alone would leave the check to chance.
  let inputWhileShown = 0;
  const whileShown = event => {
    if (!event.isTrusted || shown !== String(firstJobId + config.checkWhileReadingIndex) ||
        !event.target?.closest?.('.scaffold-layout__detail') || ++inputWhileShown !== 2) return;
    turn();
    location.assign('/checkpoint/challenge/');
  };
  document.addEventListener('wheel', whileShown, { capture: true, passive: true });
  document.addEventListener('mousemove', whileShown, true);
  if (variant === config.variants.checkMidScroll) {
    // A security check appears over the page, with no new page loaded, at the
    // sixth wheel turn.
    let turns = 0;
    document.addEventListener('wheel', () => {
      if (++turns !== 6) return;
      turn();
      document.body.append(element('div', { role: 'dialog',
        style: 'position:fixed;left:30%;top:30%;padding:24px;background:#fff;border:1px solid #333;z-index:5' }, config.checkWords));
    }, { capture: true, passive: true });
  }
  const select = (id, index) => {
    const query = new URLSearchParams(location.search);
    query.set('currentJobId', id);
    history.pushState(null, '', '/jobs/search/?' + query);
    if (variant === config.variants.elsewhereBase && index === config.elsewhereBaseIndex) {
      // The pane keeps the job shown before. The page now names another site
      // as the base of its relative links, and the header link names the
      // clicked job by a relative address, so it leads to that other site.
      document.head.prepend(element('base', { href: config.elsewhere + '/' }));
      pane.querySelector('a[href*="/jobs/view/"]')?.setAttribute('href', '/jobs/view/' + id + '/');
      return;
    }
    if (index === config.trackedStalePaneIndex) {
      // The pane keeps the job shown before. Its header link still leads to
      // that job, and now names the clicked one in its tracking.
      pane.querySelector('a[href*="/jobs/view/"]')?.setAttribute('href', '/jobs/view/' + shown + '/?next=/jobs/view/' + id + '/');
    }
    if (!staleIndexes.includes(index)) setTimeout(() => show(id), 350);
  };
  for (let index = 0; index < resultCount; index++) {
    const id = String(firstJobId + index);
    const item = element('li', { 'data-occludable-job-id': id });
    item.dataset.index = String(index);
    list.append(item);
  }
  const fill = () => {
    const frame = scroller.getBoundingClientRect();
    for (const item of list.children) {
      if (item.firstChild) continue;
      const box = item.getBoundingClientRect();
      if (box.bottom < frame.top || box.top > frame.bottom) continue;
      const id = item.dataset.occludableJobId, index = Number(item.dataset.index), job = jobFor(id);
      const card = element('div', { class: 'job-card-container', 'data-job-id': id });
      // One card's title can lead to another job: a click on it would open
      // something the reader was not asked to open.
      const decoy = variant === config.variants.decoyTitle && index === config.decoyTitleIndex;
      const link = element('a', { class: 'job-card-list__title--link',
        href: '/jobs/view/' + (decoy ? String(Number(id) + 5000) : id) + '/' });
      link.append(element('strong', {}, job.title));
      link.addEventListener('click', event => {
        if (index === ownPageIndex) return;
        event.preventDefault();
        if (index === checkpointIndex) location.assign('/checkpoint/challenge/');
        else if (index === config.refusedPaneIndex) {
          // The address names the job, and the request for its text is refused.
          const query = new URLSearchParams(location.search);
          query.set('currentJobId', id);
          history.pushState(null, '', '/jobs/search/?' + query);
          fetch('/voyager/api/jobs/' + id).catch(() => {});
        }
        else select(id, index);
      });
      card.append(link, element('div', { class: 'artdeco-entity-lockup__subtitle' }, job.company),
        element('div', { class: 'artdeco-entity-lockup__caption' }, job.location + ' (Hybrid)'),
        element('button', { class: 'dismiss', 'aria-label': 'Dismiss job' }, '×'),
        element('button', { class: 'save', 'aria-label': 'Save job' }, 'Save'));
      item.append(card);
    }
  };
  const pagination = element('div', { class: 'jobs-search-pagination' });
  pagination.append(element('button', { 'aria-label': 'Page 1', 'aria-current': 'true' }, '1'),
    element('button', { 'aria-label': 'Page 2' }, '2'), element('button', { 'aria-label': 'View next page' }, 'Next'));
  scroller.append(list, pagination);
  listSide.append(scroller);
  layout.append(listSide, pane);
  main.append(layout);
  scroller.addEventListener('scroll', fill);
  scroller.addEventListener('scroll', () => record(value => { value.listScrolls += 1; }));
  if (variant === config.variants.stuckList) {
    // Something transparent lies over the whole list, so the wheel turns over it and the list stays put.
    layout.append(element('div', { class: 'cover', style: 'position:fixed;left:0;top:53px;width:420px;bottom:0;z-index:1' }));
  }
  fill();
  const first = String(firstJobId);
  const query = new URLSearchParams(location.search);
  query.set('currentJobId', first);
  history.replaceState(null, '', '/jobs/search/?' + query);
  show(first);
}

const STYLE = `
  body { margin: 0; font: 15px/1.5 sans-serif; }
  header { height: 52px; position: sticky; top: 0; background: #fff; border-bottom: 1px solid #ddd; z-index: 2; }
  header nav { display: flex; gap: 22px; align-items: center; height: 52px; padding: 0 24px; }
  [role="menu"] { position: absolute; z-index: 3; right: 16px; top: 52px; width: 220px; padding: 12px; background: #fff; border: 1px solid #ccc; }
  [role="menu"] a, [role="menu"] span { display: block; padding: 6px 0; }
  .scaffold-layout { display: flex; }
  .scaffold-layout__list { width: 420px; flex: none; }
  #list-scroll { height: calc(100vh - 100px); overflow: auto; }
  #list-scroll ul { margin: 0; padding: 0; }
  #list-scroll li { list-style: none; min-height: 104px; box-sizing: border-box; padding: 10px 16px; border-bottom: 1px solid #eee; }
  .job-card-container { position: relative; }
  .job-card-container .dismiss { position: absolute; right: 0; top: 0; }
  .job-card-container .save { position: absolute; right: 0; top: 36px; }
  .scaffold-layout__detail { flex: 1; height: calc(100vh - 53px); overflow: auto; padding: 0 28px; }
  main > .job-view { max-width: 760px; margin: 0 auto; padding: 0 28px; }
  .jobs-search-pagination { padding: 16px; }
`;

/** The one document served for every address under the test host. */
export function fixturePage() {
  const config = { firstJobId: FIRST_JOB_ID, resultCount: RESULT_COUNT, staleIndexes: STALE_PANE_INDEXES,
    ownPageIndex: OWN_PAGE_INDEX, checkpointIndex: CHECKPOINT_INDEX, accountName: ACCOUNT_NAME,
    coveredMoreIndex: COVERED_MORE_INDEX, unshownTailIndex: UNSHOWN_TAIL_INDEX, refusedPaneIndex: REFUSED_PANE_INDEX, decoyTitleIndex: DECOY_TITLE_INDEX,
    sluggedPaneIndex: SLUGGED_PANE_INDEX, trackedStalePaneIndex: TRACKED_STALE_PANE_INDEX, elsewhereBaseIndex: ELSEWHERE_BASE_INDEX,
    checkWhileReadingIndex: CHECK_WHILE_READING_INDEX, checkWords: CHECK_WORDS,
    otherAccountName: OTHER_ACCOUNT_NAME, elsewhere: ELSEWHERE_ORIGIN, variants: VARIANTS, lateFormMs: LATE_FORM_MS,
    lateNavigationMs: LATE_NAVIGATION_MS };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Jobs fixture</title>
<link rel="icon" href="data:,"><style>${STYLE}</style></head><body>
<script>${jobFor.toString()}\n(${pageScript.toString()})(${JSON.stringify(config)});</script></body></html>`;
}

/** What the refused job's own page shows: a bare "too many requests" answer. */
export function refusedPage() {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Too many requests</title>' +
    '<link rel="icon" href="data:,"></head><body><p>Too many requests. Try again later.</p></body></html>';
}
