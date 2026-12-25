// A LinkedIn-shaped test page: a signed-in navigation bar, a lazily filled
// result list beside a job pane, a job's own page and a checkpoint page. It is
// entirely fictional, is served only inside the test browser under a reserved
// test host, and never contacts LinkedIn.
//
// The page keeps a tally of the input it received (in sessionStorage, so it
// survives page changes): how many wheel turns and pointer moves, and what each
// click landed on. The checks read that tally to prove the reader used real
// pointer and wheel input and never pressed anything it must not.

export const TEST_ORIGIN = 'https://jobs-fixture.test';
export const ACCOUNT_NAME = 'Sam Fixture';
export const FIRST_JOB_ID = 4455000100;
export const RESULT_COUNT = 25;
// Jobs in the result list that behave in a particular way when clicked.
export const STALE_PANE_INDEXES = [12, 13]; // the address changes but the pane keeps the previous job
export const OWN_PAGE_INDEX = 15; // the click opens the job's own page
export const CHECKPOINT_INDEX = 5; // the click lands on a security check
export const REFUSED_JOB_ID = '4455999429'; // its own page answers "too many requests"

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
  const tally = () => JSON.parse(sessionStorage.getItem('tally') || 'null') ||
    { wheel: 0, wheelBack: 0, wheelUntrusted: 0, oddWheelDeltas: 0, moves: 0, clicks: [] };
  const record = change => { const value = tally(); change(value); sessionStorage.setItem('tally', JSON.stringify(value)); };
  const label = target => {
    if (target.closest('#me')) return 'me';
    if (target.closest('.more')) return 'more';
    const title = target.closest('a.job-card-list__title--link');
    if (title) return 'title:' + title.closest('[data-job-id]').dataset.jobId;
    for (const name of ['apply', 'save', 'dismiss']) if (target.closest('.' + name)) return name;
    if (target.closest('[role="menu"]')) return 'menu';
    return 'other';
  };
  document.addEventListener('click', event => record(value =>
    value.clicks.push({ on: label(event.target), trusted: event.isTrusted })), true);
  document.addEventListener('wheel', event => record(value => {
    if (!event.isTrusted) value.wheelUntrusted += 1;
    if (Math.abs(event.deltaY) % 100 !== 0 || event.deltaY === 0) value.oddWheelDeltas += 1;
    if (event.deltaY < 0) value.wheelBack += 1; else value.wheel += 1;
  }), { capture: true, passive: true });
  document.addEventListener('mousemove', event => { if (event.isTrusted) record(value => { value.moves += 1; }); }, true);

  const element = (tag, attributes = {}, text = '') => {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    if (text) node.textContent = text;
    return node;
  };
  const jobView = job => {
    const view = element('div', { class: 'job-view' });
    const company = element('div', { 'aria-label': 'Company, ' + job.company + '.' });
    company.append(element('p', {}, job.company));
    const title = element('p');
    title.append(element('a', { href: '/jobs/view/' + job.id + '/' }, job.title));
    const actions = element('div', { class: 'actions' });
    actions.append(element('button', { class: 'apply' }, 'Easy Apply'), element('button', { class: 'save' }, 'Save'));
    const tail = element('div', { class: 'tail', hidden: '' });
    for (const paragraph of job.tail) tail.append(element('p', {}, paragraph));
    const more = element('button', { class: 'more' }, '… more');
    more.addEventListener('click', () => { tail.hidden = false; more.textContent = '… less'; });
    const intro = element('div', { class: 'intro' });
    intro.append(element('p', {}, job.intro));
    view.append(company, title, element('p', {}, job.location + ' · 3 days ago'), element('span', {}, 'Hybrid'), actions,
      element('h2', {}, 'About the job'), intro, tail, more,
      element('h2', {}, 'About the company'), element('p', {}, job.blurb));
    return view;
  };
  const navigation = () => {
    const header = element('header');
    const nav = element('nav');
    for (const name of ['Home', 'My Network', 'Jobs', 'Messaging', 'Notifications']) nav.append(element('a', {}, name));
    const me = element('button', { id: 'me' }, 'Me');
    nav.append(me);
    header.append(nav);
    me.addEventListener('click', () => {
      const open = header.querySelector('[role="menu"]');
      if (open) { open.remove(); return; }
      const menu = element('div', { role: 'menu' });
      const profile = element('a', { href: '/in/sam-fixture/' });
      profile.append(accountName, element('br'), 'View profile');
      menu.append(profile, element('span', {}, 'Sign out'));
      header.append(menu);
    });
    return header;
  };

  const path = location.pathname;
  const main = element('main');
  if (/^\/checkpoint\//.test(path)) {
    main.append(element('h1', {}, 'Security verification'), element('p', {}, 'Complete this check to continue.'));
    document.body.append(main);
    return;
  }
  if (/^\/login\/?$/.test(path)) {
    main.append(element('h1', {}, 'Sign in'));
    document.body.append(main);
    return;
  }
  document.body.append(navigation(), main);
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
  const show = id => pane.replaceChildren(jobView(jobFor(id)));
  const select = (id, index) => {
    const query = new URLSearchParams(location.search);
    query.set('currentJobId', id);
    history.pushState(null, '', '/jobs/search/?' + query);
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
      const link = element('a', { class: 'job-card-list__title--link', href: '/jobs/view/' + id + '/' });
      link.append(element('strong', {}, job.title));
      link.addEventListener('click', event => {
        if (index === ownPageIndex) return;
        event.preventDefault();
        if (index === checkpointIndex) location.assign('/checkpoint/challenge/');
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
  [role="menu"] { position: absolute; right: 16px; top: 52px; width: 220px; padding: 12px; background: #fff; border: 1px solid #ccc; }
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
    ownPageIndex: OWN_PAGE_INDEX, checkpointIndex: CHECKPOINT_INDEX, accountName: ACCOUNT_NAME };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Jobs fixture</title>
<link rel="icon" href="data:,"><style>${STYLE}</style></head><body>
<script>${jobFor.toString()}\n(${pageScript.toString()})(${JSON.stringify(config)});</script></body></html>`;
}

/** What the refused job's own page shows: a bare "too many requests" answer. */
export function refusedPage() {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Too many requests</title>' +
    '<link rel="icon" href="data:,"></head><body><p>Too many requests. Try again later.</p></body></html>';
}
