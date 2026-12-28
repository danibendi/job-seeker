import { createHash, randomUUID } from "node:crypto";
import { promises as dns } from "node:dns";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import { z } from "zod";

const MAX_BODY_BYTES = 2_000_000;
const MAX_REDIRECTS = 3;
const FETCH_DEADLINE_MS = 10_000;
const MIN_VACANCY_TEXT = 500;

export const trustedPublicSourceReceiptSchema = z.object({
  receipt_id: z.uuid(),
  authority: z.literal("server_direct_fetch"),
  task_id: z.uuid(),
  attempt: z.number().int().min(1),
  initial_url: z.url().max(4000),
  final_url: z.url().max(4000),
  checked_at: z.iso.datetime({ offset: true }),
  http_status: z.literal(200),
  content_type: z.string().max(200),
  body_sha256: z.string().length(64),
  body_bytes: z.number().int().min(1).max(MAX_BODY_BYTES),
  expected_title: z.string().min(1).max(500),
  expected_company: z.string().min(1).max(300),
  static_html_vacancy_shaped: z.literal(true),
  soft_closed: z.literal(false),
  title_matched: z.literal(true),
  company_matched: z.literal(true),
  apply_signal: z.literal(true),
  vacancy_section_signal_count: z.number().int().min(2).max(10),
});

export type TrustedPublicSourceReceipt = z.infer<typeof trustedPublicSourceReceiptSchema>;

export class PublicSourceFetchError extends Error {}

function publicHttpsUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PublicSourceFetchError("Source URL is invalid");
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") || url.hash) {
    throw new PublicSourceFetchError("Source verification requires HTTPS on port 443 without credentials or fragments");
  }
  const unbracketedHostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(unbracketedHostname)) throw new PublicSourceFetchError("Source verification requires a public DNS hostname");
  if (url.href.length > 4000) throw new PublicSourceFetchError("Source URL is too long");
  return url;
}

export function isGloballyRoutableAddress(value: string) {
  if (!ipaddr.isValid(value)) return false;
  let address = ipaddr.parse(value);
  if (address instanceof ipaddr.IPv6 && address.isIPv4MappedAddress()) address = address.toIPv4Address();
  return address.range() === "unicast";
}

function timeRemaining(deadline: number) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new PublicSourceFetchError("Source verification timed out");
  return remaining;
}

async function resolvePinnedAddress(hostname: string, deadline: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      dns.lookup(hostname, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PublicSourceFetchError("Source DNS lookup timed out")), timeRemaining(deadline));
        timer.unref?.();
      }),
    ]);
    if (!addresses.length || addresses.some((entry) => !isGloballyRoutableAddress(entry.address))) {
      throw new PublicSourceFetchError("Source hostname did not resolve exclusively to public addresses");
    }
    return addresses;
  } catch (error) {
    if (error instanceof PublicSourceFetchError) throw error;
    throw new PublicSourceFetchError("Source hostname could not be resolved");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function pinnedLookup(hostname: string, addresses: Awaited<ReturnType<typeof resolvePinnedAddress>>): LookupFunction {
  return ((requested: string, options: { all?: boolean; family?: number }, callback: (...args: unknown[]) => void) => {
    if (requested !== hostname) {
      callback(new Error("Pinned source hostname mismatch"));
      return;
    }
    const requestedFamily = options?.family === 4 || options?.family === 6 ? options.family : 0;
    const selected = addresses.find((entry) => !requestedFamily || entry.family === requestedFamily);
    if (!selected) {
      callback(new Error("Pinned source address family is unavailable"));
      return;
    }
    if (options?.all) callback(null, [selected]);
    else callback(null, selected.address, selected.family);
  }) as LookupFunction;
}

type FetchedPage = { finalUrl: URL; status: number; contentType: string; body: Buffer; redirected: boolean };

/** What one guarded fetch accepts: a vacancy or careers page by default, or a job system's JSON list. */
type FetchOptions = { accept?: string; maxBytes?: number; userAgent?: string };

async function fetchPinnedHtml(initialUrl: URL, deadline: number, redirects = 0, options: FetchOptions = {}): Promise<FetchedPage> {
  const maxBytes = options.maxBytes ?? MAX_BODY_BYTES;
  const addresses = await resolvePinnedAddress(initialUrl.hostname, deadline);
  timeRemaining(deadline);
  const body = await new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; data: Buffer }>((resolve, reject) => {
    let settled = false;
    const timers: { absolute?: ReturnType<typeof setTimeout> } = {};
    const finish = () => {
      if (timers.absolute) clearTimeout(timers.absolute);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      finish();
      reject(error instanceof PublicSourceFetchError ? error : new PublicSourceFetchError("Source request failed"));
    };
    const request = httpsRequest({
      protocol: "https:",
      hostname: initialUrl.hostname,
      port: 443,
      path: `${initialUrl.pathname}${initialUrl.search}`,
      method: "GET",
      agent: false,
      servername: initialUrl.hostname,
      rejectUnauthorized: true,
      lookup: pinnedLookup(initialUrl.hostname, addresses),
      headers: {
        Accept: options.accept ?? "text/html,application/xhtml+xml",
        "Accept-Encoding": "identity",
        "Cache-Control": "no-cache",
        Pragma: "no-cache",
        "User-Agent": options.userAgent ?? "JobSeekerSourceVerifier/1.0",
      },
    }, (response) => {
      // Gone is gone: a 404 or 410 settles a posting check whatever its body's size or encoding.
      if (response.statusCode === 404 || response.statusCode === 410) {
        response.destroy();
        if (settled) return;
        settled = true;
        finish();
        resolve({ status: response.statusCode, headers: response.headers, data: Buffer.alloc(0) });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      const declared = Number(response.headers["content-length"] ?? 0);
      if (Number.isFinite(declared) && declared > maxBytes) {
        response.destroy();
        fail(new PublicSourceFetchError("Source page exceeds the verification size limit"));
        return;
      }
      const encoding = String(response.headers["content-encoding"] ?? "identity").toLowerCase();
      if (encoding !== "identity") {
        response.destroy();
        fail(new PublicSourceFetchError("Source page used an unsupported content encoding"));
        return;
      }
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          response.destroy();
          fail(new PublicSourceFetchError("Source page exceeds the verification size limit"));
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      response.on("end", () => {
        if (settled) return;
        settled = true;
        finish();
        resolve({ status: response.statusCode ?? 0, headers: response.headers, data: Buffer.concat(chunks) });
      });
      response.on("error", fail);
    });
    timers.absolute = setTimeout(() => request.destroy(new PublicSourceFetchError("Source verification timed out")), Math.max(0, deadline - Date.now()));
    timers.absolute.unref?.();
    request.setTimeout(Math.max(1, deadline - Date.now()), () => request.destroy(new PublicSourceFetchError("Source verification timed out")));
    request.on("error", fail);
    request.end();
  });

  if ([301, 302, 303, 307, 308].includes(body.status)) {
    if (redirects >= MAX_REDIRECTS) throw new PublicSourceFetchError("Source URL redirected too many times");
    const location = Array.isArray(body.headers.location) ? body.headers.location[0] : body.headers.location;
    if (!location) throw new PublicSourceFetchError("Source redirect did not provide a destination");
    let destination: string;
    try {
      destination = new URL(location, initialUrl).href;
    } catch {
      throw new PublicSourceFetchError("Source redirect destination is invalid");
    }
    const redirected = publicHttpsUrl(destination);
    if (redirected.hostname !== initialUrl.hostname) throw new PublicSourceFetchError("Source redirect changed hostname");
    const followed = await fetchPinnedHtml(redirected, deadline, redirects + 1, options);
    return { ...followed, redirected: true };
  }
  const contentType = String(body.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase();
  return { finalUrl: initialUrl, status: body.status, contentType, body: body.data, redirected: false };
}

const ACCENT_MARKS: Record<string, string> = { acute: "\u0301", grave: "\u0300", circ: "\u0302", uml: "\u0308", tilde: "\u0303", ring: "\u030a", cedil: "\u0327", caron: "\u030c" };
const NAMED_ENTITIES: Record<string, string> = {
  ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", sbquo: "‚", bdquo: "„", hellip: "…", middot: "·", bull: "•",
  szlig: "ß", aelig: "æ", AElig: "Æ", oslash: "ø", Oslash: "Ø", oelig: "œ", OElig: "Œ", eth: "ð", thorn: "þ",
  euro: "€", pound: "£", yen: "¥", cent: "¢", copy: "©", reg: "®", trade: "™", deg: "°", times: "×", shy: "",
};

function decodeEntities(value: string) {
  const codePoint = (raw: string, radix: number) => {
    const parsed = Number.parseInt(raw, radix);
    return parsed <= 0x10ffff && !(parsed >= 0xd800 && parsed <= 0xdfff) ? String.fromCodePoint(parsed) : " ";
  };
  return value
    .replace(/&#(\d{1,7});/g, (_, code) => codePoint(code, 10))
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, code) => codePoint(code, 16))
    // Accented letters (&eacute; → é, &Ccedil; → Ç …) and common punctuation; other names stay as written.
    .replace(/&([A-Za-z])(acute|grave|circ|uml|tilde|ring|cedil|caron);/g, (_, letter: string, mark: string) => `${letter}${ACCENT_MARKS[mark]}`.normalize("NFC"))
    .replace(/&([A-Za-z]{2,8});/g, (entity, name: string) => NAMED_ENTITIES[name] ?? entity)
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">");
}

function normalizedText(value: string) {
  return decodeEntities(value).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function visibleStaticText(html: string) {
  return decodeEntities(html
    .replace(/<!--[^]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg)\b[^>]*>[^]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ").trim();
}

const SOFT_CLOSED = /\b(page|job|vacancy|position|posting)\s+(?:is\s+)?(?:not found|no longer available|unavailable|closed|expired|has been filled)|\bno longer accepting applications\b|\bwe (?:could not|couldn't) find (?:this|that) job\b/i;
const APPLY_SIGNAL = /\bapply(?: now| for (?:this|the) (?:job|role|position))?\b/i;
const VACANCY_SECTIONS = [
  /\bresponsibilit(?:y|ies)\b/i,
  /\brequirements?\b/i,
  /\bqualifications?\b/i,
  /\b(?:job description|about (?:the|this) (?:job|role|position))\b/i,
  /\b(?:what you(?:'|’)ll do|what you will do)\b/i,
  /\b(?:skills|experience)\b/i,
];

export function inspectStaticVacancyHtml(html: string, expectedTitle: string, expectedCompany: string) {
  const visible = visibleStaticText(html);
  if (visible.length < MIN_VACANCY_TEXT) throw new PublicSourceFetchError("Source HTML is too small to establish a vacancy page");
  if (SOFT_CLOSED.test(visible)) throw new PublicSourceFetchError("Source HTML indicates that the vacancy is unavailable or closed");
  const searchable = normalizedText(visible);
  const title = normalizedText(expectedTitle);
  const company = normalizedText(expectedCompany);
  if (!title || !company) throw new PublicSourceFetchError("Submitted vacancy identity must contain searchable text");
  const paddedSearchable = ` ${searchable} `;
  const titleMatched = paddedSearchable.includes(` ${title} `);
  const companyMatched = paddedSearchable.includes(` ${company} `);
  const applySignal = APPLY_SIGNAL.test(visible);
  const vacancySectionSignalCount = VACANCY_SECTIONS.filter((pattern) => pattern.test(visible)).length;
  if (!titleMatched || !companyMatched || !applySignal || vacancySectionSignalCount < 2) {
    throw new PublicSourceFetchError("Source HTML does not match the submitted employer vacancy identity and shape");
  }
  return { titleMatched, companyMatched, applySignal, vacancySectionSignalCount };
}

/** Reads the JSON object literal that starts at `start` without evaluating any script. */
function jsonObjectAt(text: string, start: number): unknown {
  if (text[start] !== "{") return null;
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (character === "\\") index += 1;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === "{") depth += 1;
    else if (character === "}" && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, index + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function isAshbyJobPage(url: URL) {
  return url.hostname === "jobs.ashbyhq.com" && url.pathname.split("/").filter(Boolean).length >= 2;
}

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** `state` is "unknown" whenever the data does not say plainly that the posting takes applications or that it is closed. */
type AshbyPosting = { title: string; organization: string | null; locationName: string | null; descriptionHtml: string; state: "open" | "closed" | "unknown" };

/** UTC midnight of a calendar day that exists, in milliseconds; null for a day that does not (30 February). */
function calendarDayUtc(year: number, month: number, day: number) {
  const instant = Date.UTC(year, month - 1, day);
  const date = new Date(instant);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? instant : null;
}

const ASHBY_DEADLINE_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ASHBY_DEADLINE_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Whether an Ashby deadline has passed, or "unknown" when it is not a date this
 * reads. No deadline (absent or null) has not passed. Two forms are read, each
 * only when it names a day and time that exist: a date (`2026-12-31`), which
 * lasts through that day, and a timestamp with its zone
 * (`2026-12-31T17:00:00Z`, `2026-12-31T17:00:00.000+01:00`), which ends at that
 * instant. Anything else is unknown, including what a lenient date parser would
 * accept: `"0"`, 30 February, a timestamp without a zone.
 */
function ashbyDeadlineState(deadline: unknown, now: Date): "none" | "ahead" | "passed" | "unknown" {
  if (deadline === undefined || deadline === null) return "none";
  if (typeof deadline !== "string") return "unknown";
  const date = ASHBY_DEADLINE_DATE.exec(deadline);
  if (date) {
    if (calendarDayUtc(Number(date[1]), Number(date[2]), Number(date[3])) === null) return "unknown";
    return deadline < now.toISOString().slice(0, 10) ? "passed" : "ahead";
  }
  const stamp = ASHBY_DEADLINE_TIMESTAMP.exec(deadline);
  if (!stamp) return "unknown";
  const day = calendarDayUtc(Number(stamp[1]), Number(stamp[2]), Number(stamp[3]));
  const [hours, minutes, seconds] = [Number(stamp[4]), Number(stamp[5]), Number(stamp[6] ?? 0)];
  const zone = stamp[8];
  const [zoneHours, zoneMinutes] = zone === "Z" ? [0, 0] : [Number(zone.slice(1, 3)), Number(zone.slice(4, 6))];
  if (day === null || hours > 23 || minutes > 59 || seconds > 59 || zoneHours > 23 || zoneMinutes > 59) return "unknown";
  // The clock counts whole milliseconds, so a finer deadline lasts until the next one.
  const fraction = stamp[7] ?? "";
  const milliseconds = Number(fraction.slice(0, 3).padEnd(3, "0")) + (/[1-9]/.test(fraction.slice(3)) ? 1 : 0);
  const offset = (zone.startsWith("-") ? -1 : 1) * (zoneHours * 60 + zoneMinutes) * 60_000;
  const instant = day + ((hours * 60 + minutes) * 60 + seconds) * 1_000 + milliseconds - offset;
  return instant > now.getTime() ? "ahead" : "passed";
}

/**
 * Ashby draws its job pages in the browser. The HTML its server sends carries the
 * posting in a window.__appData data block rather than as visible text. This reads
 * that block from a direct fetch: the posting the address names, and its state.
 * `isListed` says only whether the job board lists the posting: an unlisted posting
 * still takes applications through its own link, and a posting that has closed is
 * not served at all (HTTP 404). So open needs `isListed` true or false, which shows
 * the data is the shape this reads, and no deadline or one still ahead; closed needs
 * a deadline that has passed. A posting that omits `isListed`, or carries a
 * deadline that is not a date, says neither, so its state is unknown. Null when
 * the page carries no such posting.
 */
function ashbyPosting(html: string, pageUrl: URL | null, now: Date): AshbyPosting | null {
  // The data block is the script's own assignment, not any text that mentions it.
  const assignment = /<script\b[^>]*>\s*window\.__appData\s*=\s*\{/.exec(html);
  if (!assignment) return null;
  const data = jsonObjectAt(html, assignment.index + assignment[0].length - 1);
  const record = data && typeof data === "object" ? data as Record<string, unknown> : {};
  const posting = record.posting && typeof record.posting === "object" ? record.posting as Record<string, unknown> : null;
  const organization = record.organization && typeof record.organization === "object" ? record.organization as Record<string, unknown> : {};
  if (!posting || typeof posting.title !== "string" || typeof posting.descriptionHtml !== "string") return null;
  // The posting must be the one this address names.
  const pageId = pageUrl?.pathname.split("/").filter(Boolean)[1];
  if (pageUrl && (typeof posting.id !== "string" || posting.id !== pageId)) return null;
  const deadline = ashbyDeadlineState(posting.applicationDeadline, now);
  const state = deadline === "passed" ? "closed"
    : typeof posting.isListed === "boolean" && deadline !== "unknown" ? "open"
    : "unknown";
  return {
    title: posting.title,
    organization: typeof organization.name === "string" ? organization.name : null,
    locationName: typeof posting.locationName === "string" ? posting.locationName : null,
    descriptionHtml: posting.descriptionHtml,
    state,
  };
}

/**
 * For an Ashby job page, the posting from its data block is inspected as the
 * vacancy, with an apply signal the app adds itself. Only an open posting is
 * returned. A posting the page identifies as closed, or whose data does not say
 * whether it is open, is refused here: wording in its description ("we
 * encourage everyone to apply") never stands in for that. Null when the page
 * carries no posting its address names, and the raw page is inspected instead.
 */
export function ashbyPostingHtml(html: string, pageUrl: URL | null = null, now = new Date()) {
  const posting = ashbyPosting(html, pageUrl, now);
  if (!posting) return null;
  if (posting.state === "closed") throw new PublicSourceFetchError("Source posting is no longer accepting applications");
  if (posting.state === "unknown") throw new PublicSourceFetchError("Source posting does not say whether it is accepting applications");
  return [
    `<h1>${escapeHtml(posting.title)}</h1>`,
    posting.organization !== null ? `<p>${escapeHtml(posting.organization)}</p>` : "",
    posting.locationName !== null ? `<p>${escapeHtml(posting.locationName)}</p>` : "",
    posting.descriptionHtml,
    "<p><a href=\"#application\">Apply for this job</a></p>",
  ].join("\n");
}

export async function verifyPublicSource(input: {
  taskId: string;
  attempt: number;
  url: string;
  expectedTitle: string;
  expectedCompany: string;
  now?: Date;
}): Promise<TrustedPublicSourceReceipt> {
  const initialUrl = publicHttpsUrl(input.url);
  const fetched = await fetchPinnedHtml(initialUrl, Date.now() + FETCH_DEADLINE_MS);
  if (fetched.status !== 200) throw new PublicSourceFetchError(`Source page returned HTTP ${fetched.status || "error"}`);
  if (!new Set(["text/html", "application/xhtml+xml"]).has(fetched.contentType)) throw new PublicSourceFetchError("Source response is not HTML");
  const html = fetched.body.toString("utf8");
  const inspection = inspectStaticVacancyHtml(isAshbyJobPage(fetched.finalUrl) ? ashbyPostingHtml(html, fetched.finalUrl, input.now) ?? html : html, input.expectedTitle, input.expectedCompany);
  return trustedPublicSourceReceiptSchema.parse({
    receipt_id: randomUUID(),
    authority: "server_direct_fetch",
    task_id: input.taskId,
    attempt: input.attempt,
    initial_url: initialUrl.href,
    final_url: fetched.finalUrl.href,
    checked_at: (input.now ?? new Date()).toISOString(),
    http_status: 200,
    content_type: fetched.contentType,
    body_sha256: createHash("sha256").update(fetched.body).digest("hex"),
    body_bytes: fetched.body.length,
    expected_title: input.expectedTitle,
    expected_company: input.expectedCompany,
    static_html_vacancy_shaped: true,
    soft_closed: false,
    title_matched: true,
    company_matched: true,
    apply_signal: true,
    vacancy_section_signal_count: inspection.vacancySectionSignalCount,
  });
}

export type PostingCheckOutcome = "open" | "closed" | "unknown";
/** `url` is the address the fetch ended on; it lets an Ashby job page be read from its data block. */
export type PostingPage = { status: number; contentType: string; html: string; redirected: boolean; url?: URL | null };

/** Words that mark a bot wall, sign-in or consent page when they are its title or main heading. */
const REFUSAL_PAGE = /\b(?:access denied|forbidden|captcha|are you (?:a )?human|verify you are (?:a )?human|verifying you are human|just a moment|checking your browser|security check|enable javascript|unusual traffic|request (?:was )?blocked|attention required|sign in|log in|login|rate limit(?:ed)?|too many requests|cookies?|consent|privacy (?:settings|preferences|choices))\b/i;
/** Markup that only challenge, bot-check and sign-in pages carry (not the reCAPTCHA many application forms embed). */
// Turnstile and reCAPTCHA widgets also sit inside ordinary application forms, so they are not listed;
// a full-page check still shows as its title or main heading ("Verifying you are human").
const CHALLENGE_MARKUP = /cf-challenge|challenge-platform|px-captcha|_incapsula_|datadome|<input[^>]+type=["']?password/i;
/** Ways a live vacancy lets someone apply. */
/**
 * A working way to apply: an Apply link, button or submit control, an apply URL, or an upload
 * form. Wording such as "You can no longer apply" is not one.
 */
const APPLICATION_CONTROLS = [
  /<(?:a|button)\b[^>]*>(?:\s|<[^>]+>)*(?:apply|submit (?:your |an |my )?application|start (?:your |an |my )?application)\b/i,
  /<a\b[^>]*\bhref\s*=\s*["']?[^"'\s>]*apply/i,
  /<input\b[^>]*\btype\s*=\s*["']?file\b/i,
];

function offersApplication(html: string) {
  if (APPLICATION_CONTROLS.some((pattern) => pattern.test(html))) return true;
  // A submit input labelled Apply, whatever order its attributes come in.
  return [...html.matchAll(/<input\b[^>]*>/gi)].some(([tag]) => /\btype\s*=\s*["']?submit\b/i.test(tag) && /\bvalue\s*=\s*(?:"[^"]*\bapply\b|'[^']*\bapply\b|apply\b)/i.test(tag));
}
/** A careers listing: where a removed vacancy's link usually lands. */
const JOB_LISTING_TEXT = /\b(?:open (?:positions|roles|jobs|vacancies)|current (?:openings|vacancies|opportunities)|job openings|all jobs|\d+ (?:open )?(?:jobs|roles|positions|vacancies))\b/i;
/** Below this much visible text a page is a shell or an interstitial, not evidence of anything. */
const MIN_EVIDENCE_TEXT = 500;

/** Like normalizedText, but keeps letters and digits in every script (Hebrew, Arabic, CJK …). */
function unicodeText(value: string) {
  return decodeEntities(value).normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** The page's visible text split into its own blocks (headings, paragraphs, list items, cells …). */
function visibleBlocks(html: string) {
  return html
    .replace(/<!--[^]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg)\b[^>]*>[^]*?<\/\1\s*>/gi, " ")
    .split(/<\/?(?:p|div|li|ul|ol|h[1-6]|section|article|header|footer|main|aside|nav|br|tr|td|th|dt|dd|blockquote|button|form|label)\b[^>]*>/i)
    .map((block) => visibleStaticText(block))
    .filter(Boolean);
}

/**
 * A block that is itself a notice that a vacancy is closed: short, and not a
 * question or a condition ("Posting closed?", "Is this posting closed …",
 * "When a job is closed, we will email you").
 */
function isClosureNotice(block: string, title: string) {
  if (block.length > 240 || block.includes("?")) return false;
  const pattern = new RegExp(SOFT_CLOSED.source, "gi");
  for (const match of block.matchAll(pattern)) {
    const before = block.slice(Math.max(0, (match.index ?? 0) - 40), match.index ?? 0);
    // About this vacancy: either it names the saved role, or it is a bare notice ("Sorry, this job
    // is no longer available"), not an entry about another role ("Lead Designer: position filled").
    const lead = block.slice(0, match.index ?? 0);
    if (!` ${unicodeText(block)} `.includes(` ${title} `) && (lead.includes(":") || unicodeText(lead).split(" ").filter(Boolean).length > 3)) continue;
    // "When a job posting is closed", "if the role's job is closed": the wording follows a condition word.
    if (/\b(?:when|if|once|after|until|before|unless|whether|is|was|are|has)\s+(?:(?:the|this|that|a|an|any|your|our)\s+)?(?:[\p{L}'’]+\s+)?$/iu.test(before)) continue;
    return true;
  }
  return false;
}

/**
 * The part of the page about this vacancy: asides, and everything after a "Similar
 * roles" / "Related jobs" / "Other openings" heading, describe other vacancies.
 */
function vacancyContent(html: string) {
  const withoutAsides = html.replace(/<aside\b[^>]*>[^]*?<\/aside\s*>/gi, " ");
  // Judge each heading by its visible text, so inline markup (<span>Related</span> jobs) still counts.
  const related = [...withoutAsides.matchAll(/<h([1-6])\b[^>]*>([^]*?)<\/h\1\s*>/gi)]
    .find((match) => /^(?:similar|related|other|more|recommended|recent|latest)\b.{0,40}\b(?:jobs?|roles?|positions?|openings?|vacanc(?:y|ies)|opportunities)\b/i.test(visibleStaticText(match[2])));
  return related?.index != null ? withoutAsides.slice(0, related.index) : withoutAsides;
}

/** Text of the given elements, each block separately. */
function elementsText(html: string, tags: string) {
  return [...html.matchAll(new RegExp(`<(${tags})\\b[^>]*>([^]*?)<\\/\\1\\s*>`, "gi"))].map((match) => visibleStaticText(match[2])).join(" · ");
}

/** The page without site-wide chrome, where a "Search jobs" link says nothing about this page. */
function mainContent(html: string) {
  return html.replace(/<(nav|header|footer)\b[^>]*>[^]*?<\/\1\s*>/gi, " ");
}

/**
 * A link to one vacancy: its path after /jobs/, /careers/ etc. carries an ID of five or
 * more digits, as Greenhouse, Workday, Lever and most ATSs use. Word slugs are not
 * counted: they cannot be told apart from team, category or place pages
 * (/careers/product-and-design, /careers/united-arab-emirates), and a listing that only
 * uses slugs simply leaves the role "unknown" for the 30-day rule.
 */
function isVacancyLink(href: string) {
  const match = href.match(/\/(?:jobs?|careers?|positions?|vacanc(?:y|ies)|openings?|roles?)\/([^?#]+)/i);
  return Boolean(match && /\d{5,}/.test(match[1]));
}

const LOCATION_PICKER = /\b(?:(?:choose|select|change|pick)\s+(?:your\s+)?(?:country|region|location|language|site)|by\s+(?:country|region|location|language|office|city))\b/i;

function looksLikeJobListing(html: string) {
  const main = mainContent(html);
  const headings = elementsText(main, "h1|h2|h3");
  if (LOCATION_PICKER.test(headings)) return false;
  const jobLinks = new Set([...main.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"'#]+)["']/gi)].map((match) => match[1]).filter(isVacancyLink));
  return jobLinks.size >= 3 || JOB_LISTING_TEXT.test(headings);
}

/**
 * Decides whether a saved role's posting is still open from one direct fetch.
 *
 * A page that shows the role's title is open, unless it also carries a closure
 * notice and offers no way to apply (then closed), or is itself a sign-in or
 * challenge page (then unknown); a notice next to a way to apply is unknown.
 * A page without the title is closed only on clear evidence: HTTP 404 or 410, a
 * closure notice, or a same-host redirect to a careers listing. Anything else
 * (refusals, challenge, consent or sign-in pages, language or country pickers,
 * empty app shells, errors, a page without the title and without a redirect) is
 * "unknown" and leaves the role where it is.
 *
 * An Ashby job page shows no text until its script runs, so the posting in its
 * data block is judged instead, by the same rule that let the role be saved:
 * listed or unlisted with its deadline not passed is open (when it still carries
 * the role's title), past a dated deadline is closed. Data that says neither (no
 * `isListed`, or a deadline that is not a date) is unknown.
 */
export function classifyPostingPage(page: PostingPage, expectedTitle: string, now = new Date()): PostingCheckOutcome {
  if (page.status === 404 || page.status === 410) return "closed";
  if (page.status !== 200 || !new Set(["text/html", "application/xhtml+xml"]).has(page.contentType)) return "unknown";
  const title = unicodeText(expectedTitle);
  if (!title) return "unknown";
  const ashby = page.url && isAshbyJobPage(page.url) ? ashbyPosting(page.html, page.url, now) : null;
  if (ashby) {
    if (ashby.state !== "open") return ashby.state;
    return ` ${unicodeText(ashby.title)} `.includes(` ${title} `) ? "open" : "unknown";
  }
  const blocks = visibleBlocks(page.html);
  const visible = blocks.join(" ");
  const notice = visibleBlocks(vacancyContent(page.html)).some((block) => isClosureNotice(block, title));
  // Every copy of the role's own title is removed, so "Cookie Policy Manager" is not a cookie banner.
  const titlePattern = new RegExp(` ${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?= )`, "gu");
  const withoutRoleTitle = (text: string) => ` ${unicodeText(text)} `.replace(titlePattern, " ");
  if (` ${unicodeText(visible)} `.includes(` ${title} `)) {
    // Page title and main heading only: a cookie banner's smaller heading on a live posting is not a refusal.
    if (CHALLENGE_MARKUP.test(page.html) || REFUSAL_PAGE.test(withoutRoleTitle(elementsText(page.html, "title|h1")))) return "unknown";
    if (!notice) return "open";
    return offersApplication(page.html) ? "unknown" : "closed";
  }
  if (CHALLENGE_MARKUP.test(page.html) || REFUSAL_PAGE.test(withoutRoleTitle(elementsText(page.html, "title|h1|h2")))) return "unknown";
  if (notice) return "closed";
  if (visible.length < MIN_EVIDENCE_TEXT) return "unknown";
  return page.redirected && looksLikeJobListing(page.html) ? "closed" : "unknown";
}

export async function checkPostingStillOpen(input: { url: string; expectedTitle: string; timeoutMs?: number }): Promise<PostingCheckOutcome> {
  try {
    const fetched = await fetchPinnedHtml(publicHttpsUrl(input.url), Date.now() + Math.min(input.timeoutMs ?? FETCH_DEADLINE_MS, FETCH_DEADLINE_MS));
    return classifyPostingPage({ status: fetched.status, contentType: fetched.contentType, html: fetched.body.toString("utf8"), redirected: fetched.redirected, url: fetched.finalUrl }, input.expectedTitle);
  } catch {
    // Refused, unreachable, too large, another host, or a URL this fetch never follows.
    return "unknown";
  }
}

const MAX_JOB_LIST_BYTES = 25_000_000;
const JOB_LIST_DEADLINE_MS = 15_000;

function httpsFor(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PublicSourceFetchError("Source URL is invalid");
  }
  if (url.protocol === "http:") url.protocol = "https:";
  url.hash = "";
  return publicHttpsUrl(url.href);
}

/**
 * Reads a job system's public list of open roles behind the same guards as
 * vacancy verification: HTTPS on a public address, pinned DNS, same-host
 * redirects, a deadline and a size limit. Never called with model-chosen addresses.
 */
export async function fetchPublicJobList(listUrl: string, deadline = Date.now() + JOB_LIST_DEADLINE_MS): Promise<unknown> {
  const fetched = await fetchPinnedHtml(httpsFor(listUrl), deadline, 0, { accept: "application/json", maxBytes: MAX_JOB_LIST_BYTES, userAgent: "JobSeekerWatchlist/1.0" });
  if (fetched.status !== 200) throw new PublicSourceFetchError(`Source page returned HTTP ${fetched.status || "error"}`);
  if (!/^application\/(?:[\w.+-]+\+)?json$/.test(fetched.contentType)) throw new PublicSourceFetchError("Source response is not JSON");
  try {
    return JSON.parse(fetched.body.toString("utf8"));
  } catch {
    throw new PublicSourceFetchError("Source response is not valid JSON");
  }
}

/** Reads a careers page's static HTML behind the same guards, to look for a linked job board. */
export async function fetchPublicPageHtml(url: string, deadline = Date.now() + FETCH_DEADLINE_MS) {
  const fetched = await fetchPinnedHtml(httpsFor(url), deadline, 0, { userAgent: "JobSeekerWatchlist/1.0" });
  if (fetched.status !== 200) throw new PublicSourceFetchError(`Source page returned HTTP ${fetched.status || "error"}`);
  if (!new Set(["text/html", "application/xhtml+xml"]).has(fetched.contentType)) throw new PublicSourceFetchError("Source response is not HTML");
  return { html: fetched.body.toString("utf8"), finalUrl: fetched.finalUrl.href };
}
