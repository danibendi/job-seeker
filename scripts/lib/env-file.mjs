/**
 * Parse the simple KEY=VALUE subset used by Job Seeker's protected env files.
 *
 * Quoted values are read the way Next.js' `@next/env` (dotenv + dotenv-expand)
 * reads them: double quotes turn `\n` and `\r` into line breaks and keep every
 * other backslash; single quotes and backticks keep the text as written. In
 * every form `\$` becomes `$`. Unescaped `$NAME` references are not expanded.
 */
export function parseEnvFile(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    const quote = value[0];
    if (value.length >= 2 && (quote === '"' || quote === "'" || quote === "`") && value.endsWith(quote)) {
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    }
    values[match[1]] = value.replace(/\\\$/g, "$");
  }
  return values;
}

/**
 * Serialize one value for Next.js' dotenv + dotenv-expand loader.
 *
 * Every `$` is written as `\$` so it is never treated as a substitution; the
 * loader removes exactly that backslash in all quoting styles. The loader has
 * no other escapes, so the value is wrapped in a quote character it does not
 * contain: single quotes, then backticks, then double quotes. A value with a
 * line break needs double quotes, where `\n` and `\r` are the only escapes.
 * Values that no quoting can represent are refused rather than corrupted,
 * including a trailing backslash, which would escape the closing quote and
 * make the loader read the following lines into this value.
 */
export function quoteEnvValue(value) {
  const text = String(value);
  if (text.endsWith("\\")) throw new Error("This value cannot be written losslessly to an env file: it ends with a backslash.");
  const escaped = text.replaceAll("$", "\\$");
  if (!/[\r\n]/.test(text)) {
    for (const quote of ["'", "`"]) {
      if (!text.includes(quote)) return `${quote}${escaped}${quote}`;
    }
  }
  // In double quotes a literal backslash before n or r would turn into a line break.
  if (!text.includes('"') && !/\\[nr]/.test(text)) {
    return `"${escaped.replaceAll("\n", "\\n").replaceAll("\r", "\\r")}"`;
  }
  throw new Error(
    "This value cannot be written losslessly to an env file: it contains single quotes, backticks and double quotes, " +
      "or double quotes or a backslash before n or r together with a line break.",
  );
}
