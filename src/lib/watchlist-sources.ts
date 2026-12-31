/**
 * Watchlist sites whose job system publishes every open role in one public list.
 *
 * The list of job systems is built in, not a setting: a Watchlist address on
 * Greenhouse, Lever or Ashby (or a careers page linking to one) is read in full
 * by the app itself. Every other site is read by the assistant and may miss roles.
 * This module only recognises addresses and parses lists; fetching happens behind
 * the public-source guards in public-source-fetch.ts.
 */

export const FULL_LIST_SYSTEMS = ["greenhouse", "lever", "ashby"] as const;
export type FullListSystem = (typeof FULL_LIST_SYSTEMS)[number];

export const FULL_LIST_SYSTEM_LABELS: Record<FullListSystem, string> = { greenhouse: "Greenhouse", lever: "Lever", ashby: "Ashby" };

export type JobBoard = {
  system: FullListSystem;
  /** The board's own name in its job system, as the address gives it. */
  board: string;
  /** The public list the app reads. */
  listUrl: string;
  /** Identifies the list itself (system, region and board), so two boards never share role IDs. */
  key: string;
};

export type ListedRole = {
  /** The job system's own stable ID for the role. */
  externalId: string;
  title: string;
  location: string | null;
  url: string;
};

/** At most this many roles are kept from one list; larger lists are cut, not refused. */
export const MAX_LISTED_ROLES = 5_000;

const GREENHOUSE_TOKEN = /^[A-Za-z0-9_-]{1,120}$/;
const LEVER_SITE = /^[A-Za-z0-9._-]{1,120}$/;
const ASHBY_NAME = /^[A-Za-z0-9._ -]{1,120}$/;
const RESERVED_GREENHOUSE_PATHS = new Set(["embed", "v1", "jobs", "job_app", "api"]);

function parseHttps(raw: string) {
  try {
    const url = new URL(raw.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/** Decodes one path segment; malformed percent-encoding gives null rather than an error. */
function decodeSegment(segment: string | undefined) {
  if (!segment) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function firstSegment(url: URL) {
  return decodeSegment(url.pathname.split("/").filter(Boolean)[0]);
}

function greenhouse(token: string | null): JobBoard | null {
  if (!token || !GREENHOUSE_TOKEN.test(token) || RESERVED_GREENHOUSE_PATHS.has(token.toLowerCase())) return null;
  const board = token.toLowerCase();
  return { system: "greenhouse", board, listUrl: `https://boards-api.greenhouse.io/v1/boards/${board}/jobs`, key: `greenhouse:${board}` };
}

function lever(site: string | null, eu: boolean): JobBoard | null {
  if (!site || !LEVER_SITE.test(site)) return null;
  return { system: "lever", board: site, listUrl: `https://api${eu ? ".eu" : ""}.lever.co/v0/postings/${encodeURIComponent(site)}?mode=json`, key: `lever${eu ? "-eu" : ""}:${site.toLowerCase()}` };
}

function ashby(name: string | null): JobBoard | null {
  if (!name || !ASHBY_NAME.test(name) || name.toLowerCase() === "api") return null;
  return { system: "ashby", board: name, listUrl: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(name)}`, key: `ashby:${name.toLowerCase()}` };
}

/** Recognises a Greenhouse, Lever or Ashby board from one address. */
export function jobBoardFromUrl(raw: string): JobBoard | null {
  const url = parseHttps(raw);
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);
  if (host === "boards.greenhouse.io" || host === "job-boards.greenhouse.io" || host === "boards.eu.greenhouse.io" || host === "job-boards.eu.greenhouse.io") {
    // Embedded boards name the board in ?for=; ordinary ones in the first path segment.
    if (segments[0] === "embed") return greenhouse(url.searchParams.get("for"));
    return greenhouse(firstSegment(url));
  }
  if (host === "boards-api.greenhouse.io" && segments[0] === "v1" && segments[1] === "boards") return greenhouse(decodeSegment(segments[2]));
  if (host === "jobs.lever.co" || host === "jobs.eu.lever.co") return lever(firstSegment(url), host === "jobs.eu.lever.co");
  if ((host === "api.lever.co" || host === "api.eu.lever.co") && segments[0] === "v0" && segments[1] === "postings") {
    return lever(decodeSegment(segments[2]), host === "api.eu.lever.co");
  }
  if (host === "jobs.ashbyhq.com") return ashby(firstSegment(url));
  if (host === "api.ashbyhq.com" && segments[0] === "posting-api" && segments[1] === "job-board") {
    return ashby(decodeSegment(segments[2]));
  }
  return null;
}

// Quoted or unquoted attribute values, as HTML allows both.
const LINK_ATTRIBUTE = /\b(?:href|src|action|data-src|data-url)\s*=\s*(?:"([^"]{3,2000})"|'([^']{3,2000})'|([^\s"'<>`=]{3,2000}))/gi;
// Absolute and scheme-relative (//host/…) addresses anywhere in the page, such as in embed scripts.
const ABSOLUTE_SYSTEM_URL = /(?:https?:)?\/\/(?:(?:boards(?:-api)?|job-boards)(?:\.eu)?\.greenhouse\.io|(?:jobs|api)(?:\.eu)?\.lever\.co|(?:jobs|api)\.ashbyhq\.com)\/[^"'<>\s\\)]{1,500}/gi;

function decodeHtmlAttribute(value: string) {
  return value.replace(/&amp;/gi, "&").replace(/&#x2F;/gi, "/").replace(/&#47;/g, "/");
}

/** At most this many boards are read for one careers page. */
export const MAX_BOARDS_PER_PAGE = 3;

/**
 * Finds the job boards a careers page links to or embeds, most linked first.
 * Every board found is read, so a page splitting its roles across boards is
 * still read in full; a page naming none gives an empty list.
 */
export function jobBoardsFromHtml(html: string, pageUrl: string): JobBoard[] {
  const counts = new Map<string, { board: JobBoard; count: number; first: number }>();
  const note = (candidate: string, position: number) => {
    let resolved: string;
    try {
      resolved = new URL(decodeHtmlAttribute(candidate), pageUrl).href;
    } catch {
      return;
    }
    const board = jobBoardFromUrl(resolved);
    if (!board) return;
    const existing = counts.get(board.key);
    if (existing) existing.count += 1;
    else counts.set(board.key, { board, count: 1, first: position });
  };
  for (const match of html.matchAll(LINK_ATTRIBUTE)) note(match[1] ?? match[2] ?? match[3], match.index ?? 0);
  // Embeds often build the address in a script, so plain absolute addresses count too.
  for (const match of html.matchAll(ABSOLUTE_SYSTEM_URL)) note(match[0], match.index ?? 0);
  return [...counts.values()].sort((left, right) => right.count - left.count || left.first - right.first).map((entry) => entry.board);
}

/** The board a careers page links to most, or null. */
export function jobBoardFromHtml(html: string, pageUrl: string): JobBoard | null {
  return jobBoardsFromHtml(html, pageUrl)[0] ?? null;
}

function text(value: unknown, max: number) {
  // PostgreSQL text cannot hold NUL; such an entry is unreadable, not stored.
  if (typeof value !== "string" || value.includes("\u0000")) return null;
  const cleaned = value.replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

function httpsUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 4_000 || value.includes("\u0000")) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function role(externalId: unknown, title: unknown, location: unknown, url: unknown): ListedRole | null {
  // Any field PostgreSQL cannot store makes the whole entry unreadable, never silently blank.
  if ([externalId, title, location, url].some((value) => typeof value === "string" && value.includes("\u0000"))) return null;
  const id = typeof externalId === "number" && Number.isSafeInteger(externalId) ? String(externalId) : text(externalId, 200);
  const name = text(title, 500);
  const link = httpsUrl(url);
  if (!id || !name || !link) return null;
  return { externalId: id, title: name, location: text(location, 1_000), url: link };
}

export class JobListFormatError extends Error {}

export type ParsedJobList = {
  roles: ListedRole[];
  /** Entries that could not be read as a role, or were cut at the size cap: the list is then not complete. */
  unreadable: number;
};

function lastPathSegment(value: unknown) {
  if (typeof value !== "string") return null;
  try {
    return new URL(value).pathname.split("/").filter(Boolean).at(-1) ?? null;
  } catch {
    return null;
  }
}

/**
 * Normalises one job system's public list. Roles a system marks as unlisted are
 * left out on purpose; entries that cannot be read are counted, never hidden.
 */
export function parseJobList(system: FullListSystem, value: unknown): ParsedJobList {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  let roles: Array<ListedRole | null>;
  if (system === "greenhouse") {
    if (!record || !Array.isArray(record.jobs)) throw new JobListFormatError("The Greenhouse list has no jobs array");
    roles = record.jobs.map((item) => {
      const job = item && typeof item === "object" ? item as Record<string, unknown> : {};
      const location = job.location && typeof job.location === "object" ? (job.location as Record<string, unknown>).name : null;
      return role(job.id, job.title, location, job.absolute_url);
    });
  } else if (system === "lever") {
    if (!Array.isArray(value)) throw new JobListFormatError("The Lever list is not an array");
    roles = value.map((item) => {
      const posting = item && typeof item === "object" ? item as Record<string, unknown> : {};
      const categories = posting.categories && typeof posting.categories === "object" ? posting.categories as Record<string, unknown> : {};
      const all = Array.isArray(categories.allLocations) ? categories.allLocations.filter((entry): entry is string => typeof entry === "string") : [];
      return role(posting.id, posting.text, all.length > 1 ? all.join("; ") : categories.location, posting.hostedUrl);
    });
  } else {
    if (!record || !Array.isArray(record.jobs)) throw new JobListFormatError("The Ashby list has no jobs array");
    roles = record.jobs.map((item) => {
      const job = item && typeof item === "object" ? item as Record<string, unknown> : {};
      if (job.isListed === false) return null;
      const secondary = Array.isArray(job.secondaryLocations)
        ? job.secondaryLocations.map((entry) => entry && typeof entry === "object" ? (entry as Record<string, unknown>).location : null).filter((entry): entry is string => typeof entry === "string")
        : [];
      const location = typeof job.location === "string" ? [job.location, ...secondary].join("; ") : null;
      // The posting's own ID is the last part of its link when the list leaves it out.
      return role(job.id ?? lastPathSegment(job.jobUrl), job.title, location, job.jobUrl);
    });
  }
  const unlisted = system === "ashby" && record && Array.isArray(record.jobs)
    ? record.jobs.filter((item) => item && typeof item === "object" && (item as Record<string, unknown>).isListed === false).length
    : 0;
  const seen = new Set<string>();
  const unique: ListedRole[] = [];
  let unreadable = 0;
  for (const entry of roles) {
    if (!entry) {
      unreadable += 1;
      continue;
    }
    if (seen.has(entry.externalId)) continue;
    seen.add(entry.externalId);
    if (unique.length >= MAX_LISTED_ROLES) {
      unreadable += 1;
      continue;
    }
    unique.push(entry);
  }
  return { roles: unique, unreadable: Math.max(0, unreadable - unlisted) };
}

/** LinkedIn has its own search; the Watchlist skips its links. */
export function isLinkedInUrl(raw: string) {
  const url = parseHttps(raw);
  return Boolean(url && /(^|\.)linkedin\.com$/i.test(url.hostname));
}

/**
 * The stable ID of a role the assistant reported without a link: its title and the
 * set of places it lists, in any order, so a re-read that lists them differently is
 * still the same role.
 */
export function titleOnlyRoleId(title: string, location: string | null) {
  const places = [...new Set((location ?? "").split(/[,;|·/]+|\s+and\s+/i).map((place) => comparableTitle(place)).filter(Boolean))].sort();
  return `title:${comparableTitle(title)}|${places.join(",")}`.slice(0, 1_000);
}

/**
 * A role link the assistant reports without its fragment and tracking parameters,
 * in full. "ref", "source" and "src" mostly track too, but can be a role's own
 * number: `certain` keeps them.
 */
export function plainRoleLink(raw: string, certain = false) {
  const link = httpsUrl(raw);
  if (!link) return null;
  const url = new URL(link);
  for (const key of [...url.searchParams.keys()]) {
    if (/^(utm_|gh_src$|lever-source|lever-origin)/i.test(key) || (!certain && /^(source|ref|src)$/i.test(key))) url.searchParams.delete(key);
  }
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url.href;
}

/** That link reduced to a stable ID, as long as the database keeps one. */
export function assistantRoleId(raw: string) {
  return plainRoleLink(raw)?.slice(0, 1_000) ?? null;
}

/**
 * What a full-list read missed, or null when it read everything: boards found
 * but not read (over the cap or failed) and entries that could not be parsed.
 */
export function listCoverageGap(found: number, read: number, failed: number, unreadable: number) {
  const skipped = found - read + failed;
  const gaps = [
    ...(skipped > 0 ? [`${skipped} of the site's ${found} job lists ${skipped === 1 ? "was" : "were"} not read`] : []),
    ...(unreadable > 0 ? [`${unreadable} ${unreadable === 1 ? "role" : "roles"} in the list could not be read`] : []),
  ];
  return gaps.length ? gaps.join("; ") : null;
}

/** Case and spacing removed, letters, digits and meaningful symbols kept ("C#" is not "C++"). */
export function comparableTitle(value: string) {
  return value.normalize("NFKD").replace(/\p{M}+/gu, "").toLocaleLowerCase("en").replace(/[^\p{L}\p{N}#+]+/gu, " ").trim();
}

/** Whether a saved job's employer is the Watchlist site's: its name in the site's label or address. */
const JOB_SYSTEM_DOMAINS = ["greenhouse.io", "lever.co", "ashbyhq.com"];
const GENERIC_HOST_LABELS = new Set(["www", "careers", "career", "jobs", "job", "apply", "boards", "board", "hire", "hiring", "recruiting", "talent", "work"]);
const SECOND_LEVEL_LABELS = new Set(["co", "com", "org", "net", "ac", "gov", "edu"]);

/**
 * The parts of a Watchlist address that can name its employer: the board name on
 * Greenhouse, Lever or Ashby (never the provider's own host), otherwise the site's
 * own domain labels without the top-level domain or generic labels such as "careers".
 */
function addressEmployerParts(raw: string) {
  const board = jobBoardFromUrl(raw);
  if (board) return [board.board.toLowerCase().replace(/[^a-z0-9]/g, "")];
  try {
    const host = new URL(raw).hostname.toLowerCase();
    // A job-board provider's address without a recognisable board names no employer.
    if (JOB_SYSTEM_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))) return [];
    const all = host.split(".").map((label) => label.replace(/[^a-z0-9]/g, ""));
    // Without the top-level domain, and a second level such as "co" in co.uk.
    let labels = all.slice(0, -1);
    if (labels.length > 1 && (all.at(-1) ?? "").length === 2 && SECOND_LEVEL_LABELS.has(labels.at(-1) ?? "")) labels = labels.slice(0, -1);
    // The site's own domain name always counts, even a generic-looking one ("talent.example");
    // only the subdomains in front of it are dropped when generic ("careers.acme.example").
    const domain = labels.at(-1);
    return [...labels.slice(0, -1).filter((label) => label && !GENERIC_HOST_LABELS.has(label)), ...(domain ? [domain] : [])];
  } catch {
    return [];
  }
}

/** Legal forms only: "Acme Ltd" is Acme, but "Acme Labs" is a different name. */
const LEGAL_FORM = /\b(inc|incorporated|ltd|limited|llc|llp|plc|gmbh|ag|sa|sas|bv|nv|ab|oy|as|srl|spa|corp|corporation)\b/g;

export function companyMatchesSite(company: string, site: { label: string; url: string }) {
  const name = comparableTitle(company).replace(LEGAL_FORM, " ").replace(/\s+/g, " ").trim();
  if (!name) return false;
  // The site's own label, without generic words such as "careers", must be the employer's
  // name ("Acme careers", not "Acme Analytics careers"), or a whole part of the address must be
  // (the board name on Greenhouse, Lever or Ashby, or the site's own domain).
  const parts = addressEmployerParts(site.url);
  const label = comparableTitle(site.label).replace(/\b(careers?|jobs?|job board|vacancies|openings|hiring|work with us|join us|page|site|board)\b/g, " ")
    .replace(LEGAL_FORM, " ").replace(/\s+/g, " ").trim();
  return label === name || parts.includes(name.replace(/ /g, ""));
}
