// The assignment pattern of dotenv 16 as vendored in Next.js' `@next/env`, so that
// the setup and diagnostic scripts split a file exactly as the app does.
const QUOTED = /^(['"`])([\s\S]*)\1$/gm;
const ASSIGNMENT =
  /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/gm;

/**
 * Split a file into its assignments exactly as dotenv 16 in `@next/env` does,
 * before any reference is expanded: double quotes turn `\n` and `\r` into line
 * breaks and keep every other backslash; single quotes, backticks and unquoted
 * values keep the text as written; `#` starts a comment outside quotes.
 */
function splitEnvFile(text) {
  const values = {};
  for (const match of String(text).replace(/\r\n?/gm, "\n").matchAll(ASSIGNMENT)) {
    let value = (match[2] || "").trim();
    const quote = value[0];
    value = value.replace(QUOTED, "$2");
    if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    values[match[1]] = value;
  }
  return values;
}

// A port of dotenv-expand 11 as vendored in `@next/env` (`_interpolate`), kept
// literal so its quirks match: the last unescaped `$` is expanded first and the
// result is scanned again, so text a reference brings in is expanded too; the
// first occurrence of the reference text anywhere in the value is the one
// replaced, with String#replace's `$` patterns applied to the replacement; an
// empty value counts as unset; a `$` that starts no reference stops all
// expansion to its left.
const REFERENCE = /((?!(?<=\\))\${?([\w]+)(?::-([^}\\]*))?}?)/;
// Next.js recurses once per substitution and fails to load the file when a
// reference loops (stack overflow) or grows without end (out of memory). These
// limits refuse such files early, far below what a real configuration needs.
const MAX_SUBSTITUTIONS = 1000;
const MAX_EXPANDING_LENGTH = 2 ** 20;

/** The index of the last `$` not preceded by a backslash, as `/(?!(?<=\\))\$/g` finds it. */
function lastUnescapedDollar(value) {
  for (let index = value.lastIndexOf("$"); index >= 0; index = index > 0 ? value.lastIndexOf("$", index - 1) : -1) {
    if (value[index - 1] !== "\\") return index;
  }
  return -1;
}

function interpolate(value, environment, parsed) {
  for (let substitutions = 0; ; substitutions += 1) {
    const index = lastUnescapedDollar(value);
    if (index === -1) return value;
    const match = value.slice(index).match(REFERENCE);
    if (match == null) return value;
    if (substitutions >= MAX_SUBSTITUTIONS || value.length > MAX_EXPANDING_LENGTH) {
      throw new RangeError("Expansion does not finish");
    }
    const [, reference, name, fallback] = match;
    value = value.replace(reference, environment[name] || fallback || parsed[name] || "");
  }
}

/** Thrown where Next.js could not load a file because expanding its references fails. */
export class EnvExpansionError extends Error {
  constructor(name) {
    super(`Next.js cannot load this env file: the references in ${name} cannot be expanded.`);
    this.name = "EnvExpansionError";
  }
}

/**
 * Read a protected env file and return the value Next.js' `@next/env` (dotenv +
 * dotenv-expand) gives each variable it defines, so scripts and the app agree.
 *
 * The file is split as `splitEnvFile` describes. Then, in file order, unescaped
 * `$NAME`, `${NAME}` and `${NAME:-default}` references are expanded, looking a
 * name up in `env` first, then the default, then the file's own variables
 * (earlier ones already expanded); an unknown name becomes empty. Finally every
 * `\$` becomes `$`, so files written with `quoteEnvValue` read back unchanged.
 * As in Next.js, a variable that `env` already defines keeps that value, run
 * through the same expansion, instead of the file's.
 *
 * `env` defaults to `process.env` and is never modified. Pass `{ env: {} }` to
 * read the file on its own. Where Next.js would fail to load the file, because
 * a reference loops or grows without end, this throws `EnvExpansionError`; the
 * message names the variable but no value.
 */
export function parseEnvFile(text, { env = process.env } = {}) {
  // A plain copy, like process.env it inherits Object.prototype for names such as `constructor`.
  const environment = Object.fromEntries(Object.entries(env).filter(([, value]) => typeof value === "string"));
  const parsed = splitEnvFile(text);
  for (const name in parsed) {
    const value = Object.prototype.hasOwnProperty.call(environment, name) ? environment[name] : parsed[name];
    try {
      parsed[name] = interpolate(value, environment, parsed).replace(/\\\$/g, "$");
    } catch {
      // A loop, unbounded growth, or a name that reaches a built-in such as `hasOwnProperty`.
      throw new EnvExpansionError(name);
    }
  }
  return parsed;
}

function unrepresentable(reason) {
  return new Error(`This value cannot be written losslessly to an env file: ${reason}.`);
}

/**
 * Serialize one value for Next.js' dotenv + dotenv-expand loader.
 *
 * Every `$` is written as `\$` so it is never treated as a substitution; the
 * loader removes exactly that backslash in all quoting styles. The loader has
 * no other escapes, so the value is wrapped in a quote character it does not
 * contain: single quotes, then backticks, then double quotes, where `\n` and
 * `\r` are the only escapes and line breaks are written. A single-line value
 * that fits none of them is written unquoted when the loader keeps it whole.
 * Every result fits on one physical line, as `scripts/setup.mjs` updates files
 * line by line. Anything else is refused rather than corrupted.
 */
export function quoteEnvValue(value) {
  const text = String(value);
  if (text.includes("\0") || !text.isWellFormed()) {
    throw unrepresentable("it contains a NUL character or an unpaired surrogate");
  }
  const escaped = text.replaceAll("$", "\\$");
  const multiline = /[\r\n]/.test(text);
  // A trailing backslash would escape the closing quote and pull the next lines into this value.
  if (!text.endsWith("\\")) {
    if (!multiline) {
      for (const quote of ["'", "`"]) {
        if (!text.includes(quote)) return `${quote}${escaped}${quote}`;
      }
    }
    // In double quotes a literal backslash before n or r would turn into a line break.
    if (!text.includes('"') && !/\\[nr]/.test(text)) {
      return `"${escaped.replaceAll("\n", "\\n").replaceAll("\r", "\\r")}"`;
    }
  }
  // Unquoted values run to the end of the line or a `#` and are trimmed; a leading quote starts a quoted value.
  // The loader also strips quotes around text that follows U+2028 or U+2029, so check that too.
  if (
    !multiline && !text.includes("#") && /^[^\s'"`]/.test(text) && !/\s$/.test(text)
    && escaped.replace(QUOTED, "$2") === escaped
  ) {
    return escaped;
  }
  throw unrepresentable(
    "it needs several quote characters together with a line break, a #, surrounding spaces, " +
      "a leading quote or a trailing backslash",
  );
}
