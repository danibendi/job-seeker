import { spawnSync } from "node:child_process";
import path from "node:path";

// One redactor for the setup and database scripts. After an env file is expanded,
// a value can reach a child process or an error message through any reference, so
// every script masks the values it could have pulled in before printing anything.

const MASK = "[redacted]";
// Environment names whose values are treated as secrets wherever they come from.
const SECRET_NAME = /PASS|SECRET|TOKEN|KEY|HASH|AUTH|CREDENTIAL|COOKIE|SESSION|DATABASE_URL|^PG/i;
// Shorter values are too common in ordinary output to mask reliably. Masking is a
// second line of defence: output that may quote configuration is not printed by default.
const MIN_INSERTED = 4;
const MIN_VALUE = 8;

/** The credentials and query values of a connection string, raw and decoded. */
function connectionParts(value) {
  const parts = [];
  const credentials = /^[a-z][\w+.-]*:\/\/([^:@/?#\s]*)(?::([^@/?#\s]*))?@/i.exec(value);
  if (credentials) parts.push(credentials[1], credentials[2] ?? "");
  const query = value.indexOf("?");
  if (/^[a-z][\w+.-]*:\/\//i.test(value) && query >= 0) {
    for (const pair of value.slice(query + 1).split("#")[0].split("&")) parts.push(pair.slice(pair.indexOf("=") + 1));
  }
  return parts.flatMap((part) => {
    const decoded = [part];
    // Query strings may encode a space as `+`.
    for (const form of [part, part.replaceAll("+", " ")]) {
      try {
        decoded.push(form, decodeURIComponent(form));
      } catch {
        decoded.push(form);
      }
    }
    return decoded;
  });
}

/**
 * Build `redact(text)`, which replaces every secret it knows with `[redacted]`:
 * - each text a reference inserted while expanding (`inserted` from parseEnvFile),
 *   at least 4 characters long;
 * - each value the env file defines, and each value of an environment variable
 *   whose name looks secret (password, token, key, database URL, PG* setting and
 *   similar) or that the file defines, at least 8 characters long;
 * - the user, password and query values of any of those that is a connection
 *   string, at least 4 characters long.
 * Longer secrets are replaced first, so a secret that contains another is masked whole.
 */
export function createRedactor({ fileValues = {}, inserted = [], environment = {} } = {}) {
  const secrets = new Set();
  const add = (value, minimum) => {
    if (typeof value !== "string") return;
    const forms = [value, value.replace(/\\\$/g, "$"), value.split("\0", 1)[0]];
    // The same text as JSON or a JavaScript string would print it.
    for (const form of [...forms]) forms.push(JSON.stringify(form).slice(1, -1));
    for (const variant of new Set(forms)) {
      if (variant.length >= minimum) secrets.add(variant);
      for (const part of connectionParts(variant)) if (part.length >= MIN_INSERTED) secrets.add(part);
    }
  };
  for (const value of inserted) add(value, MIN_INSERTED);
  for (const value of Object.values(fileValues)) add(value, MIN_VALUE);
  for (const [name, value] of Object.entries(environment)) {
    if (SECRET_NAME.test(name) || Object.hasOwn(fileValues, name)) add(value, MIN_VALUE);
  }
  const ordered = [...secrets].sort((left, right) => right.length - left.length);
  return (text) => ordered.reduce((output, secret) => output.split(secret).join(MASK), String(text ?? ""));
}

/**
 * Run a child process to completion with its output captured. Masking text can
 * miss a value the child has re-encoded, so the output is printed only with
 * `show`, redacted, when the child ends (a secret split across two writes is
 * still masked). Returns spawnSync's result.
 */
export function runRedacted(command, args, { env, cwd = process.cwd(), show = true }, redact) {
  let result;
  try {
    result = spawnSync(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch {
    // Node's message would quote the offending environment value.
    throw new Error(`${path.basename(command)} could not start`);
  }
  if (show && result.stdout) process.stdout.write(redact(result.stdout));
  if (show && result.stderr) process.stderr.write(redact(result.stderr));
  return result;
}
