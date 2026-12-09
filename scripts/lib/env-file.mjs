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
// Next.js recurses once per substitution and fails to load the file when its
// stack runs out: with Node's default stack, after about 4,400 to 9,600
// substitutions in one value depending on its text, which is also how a loop
// ends. A value that grows without end can exhaust memory first. This port
// loops instead, and refuses a value once it needs more substitutions than
// Next.js can always perform, or once expanding has made it more than 1 MiB
// longer than it started while a reference is still left.
const MAX_SUBSTITUTIONS = 4000;
const MAX_GROWTH = 2 ** 20;

/** The index of the last `$` not preceded by a backslash, as `/(?!(?<=\\))\$/g` finds it. */
function lastUnescapedDollar(value) {
  for (let index = value.lastIndexOf("$"); index >= 0; index = index > 0 ? value.lastIndexOf("$", index - 1) : -1) {
    if (value[index - 1] !== "\\") return index;
  }
  return -1;
}

function interpolate(value, environment, parsed, inserted) {
  const limit = value.length + MAX_GROWTH;
  for (let substitutions = 0; ; substitutions += 1) {
    const index = lastUnescapedDollar(value);
    if (index === -1) return value;
    const match = value.slice(index).match(REFERENCE);
    if (match == null) return value;
    if (substitutions >= MAX_SUBSTITUTIONS || value.length > limit) {
      throw new RangeError("Expansion does not finish");
    }
    const [, reference, name, fallback] = match;
    const replacement = environment[name] || fallback || parsed[name] || "";
    if (typeof replacement === "string" && replacement) inserted?.push(replacement);
    value = value.replace(reference, replacement);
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
 * `\$` becomes `$`, so files written with `quoteEnvValue` read back unchanged,
 * and a value ends at its first NUL character, as `process.env` stores it.
 * As in Next.js, a variable that `env` already defines keeps that value, run
 * through the same expansion, instead of the file's, except for the names in
 * `fromFile`, which take the file's own assignment (its references still
 * resolve against `env`). Every text a reference brings in is appended to the
 * `inserted` array when one is given, so that output can be redacted.
 *
 * `env` defaults to `process.env` and is never modified. Pass `{ env: {} }` to
 * read the file on its own. Where Next.js would fail to load the file, because
 * a reference loops or grows without end, this throws `EnvExpansionError`; the
 * message names the variable but no value.
 */
export function parseEnvFile(text, { env = process.env, fromFile = [], inserted } = {}) {
  const parsed = splitEnvFile(text);
  // Names are looked up like properties of `process.env`, inherited ones such as
  // `constructor` included, and Next.js sets its marker before expanding.
  const environment = Object.create(Object.getPrototypeOf(process.env));
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string") {
      // A data property, so that a name such as `__proto__` is stored rather than handled by a setter.
      Object.defineProperty(environment, name, { value, writable: true, enumerable: true, configurable: true });
    }
  }
  environment.__NEXT_PROCESSED_ENV = "true";
  for (const name in parsed) {
    const value = Object.hasOwn(environment, name) && !fromFile.includes(name) ? environment[name] : parsed[name];
    try {
      parsed[name] = interpolate(value, environment, parsed, inserted).replace(/\\\$/g, "$");
    } catch {
      // A loop, unbounded growth, or a name that reaches a built-in such as `hasOwnProperty`.
      throw new EnvExpansionError(name);
    }
  }
  for (const name in parsed) parsed[name] = parsed[name].split("\0", 1)[0];
  return parsed;
}

/**
 * Set `name` in a file's text by replacing its last assignment, which is the one
 * the loader keeps, or by appending one. Assignments are found as the loader
 * finds them, so text inside a multi-line quoted value is never mistaken for one,
 * and `export NAME=` and `NAME: value` count. Line breaks become `\n`.
 */
export function setEnvValue(text, name, value) {
  const normalized = String(text).replace(/\r\n?/gm, "\n");
  const replacement = `${name}=${quoteEnvValue(value)}`;
  const assignments = [...normalized.matchAll(new RegExp(ASSIGNMENT.source, "gmd"))].filter((match) => match[1] === name);
  const last = assignments.at(-1);
  if (!last) return `${normalized.replace(/\n*$/, "")}${normalized.trim() ? "\n\n" : ""}${replacement}\n`;
  const [nameStart, nameEnd] = last.indices[1];
  // The value ends where the loader's value group ends; without a value, after the separator.
  const end = last.indices[2]?.[1] ?? nameEnd + normalized.slice(nameEnd).match(/^(?:\s*=|:\s)/)[0].length;
  const rest = normalized.slice(end);
  // An unquoted value runs to the next line break, so give it its own line when
  // anything follows on this one (such as text after U+2028, which ends a quoted value).
  const separator = !/^['"`]/.test(replacement.slice(name.length + 1)) && /^[^\n]/.test(rest) ? "\n" : "";
  return normalized.slice(0, nameStart) + replacement + separator + rest;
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
