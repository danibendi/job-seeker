// The assignment pattern of dotenv 16 as vendored in Next.js' `@next/env`, so that
// the setup and diagnostic scripts split a file exactly as the app does.
const QUOTED = /^(['"`])([\s\S]*)\1$/gm;
const ASSIGNMENT =
  /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/gm;

/**
 * Parse a protected env file the way Next.js' `@next/env` (dotenv + dotenv-expand)
 * reads it: double quotes turn `\n` and `\r` into line breaks and keep every other
 * backslash; single quotes, backticks and unquoted values keep the text as written;
 * `#` starts a comment outside quotes. In every form `\$` becomes `$`. Unescaped
 * `$NAME` references are not expanded.
 */
export function parseEnvFile(text) {
  const values = {};
  for (const match of String(text).replace(/\r\n?/gm, "\n").matchAll(ASSIGNMENT)) {
    let value = (match[2] || "").trim();
    const quote = value[0];
    value = value.replace(QUOTED, "$2");
    if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    values[match[1]] = value.replace(/\\\$/g, "$");
  }
  return values;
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
