import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseEnvFile, quoteEnvValue, setEnvValue } from "../scripts/lib/env-file.mjs";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

// Load the file with @next/env in a separate process, so the loader's cached
// environment and markers never touch this test process.
const loader = `
const { loadEnvConfig } = require("@next/env");
const [directory, ...names] = process.argv.slice(1);
loadEnvConfig(directory, false, { info() {}, error() {} }, true);
process.stdout.write(JSON.stringify(Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]))));
`;

// Every comparison runs on a synthetic environment, so a variable exported where the
// tests run can neither change a result nor appear in a failure message.
const baseEnvironment = { PATH: "/usr/bin:/bin", NODE_ENV: "production" as const };
const withBase = (environment: Record<string, string> = {}) => ({ ...baseEnvironment, ...environment });

function readWithNext(text: string, names: string[], environment: Record<string, string> = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "env-file-test-"));
  directories.push(directory);
  writeFileSync(path.join(directory, ".env"), text);
  const output = execFileSync(process.execPath, ["-e", loader, directory, ...names], {
    cwd: process.cwd(),
    env: withBase(environment),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(output) as Record<string, string | null>;
}

// Run many files through the loader Next.js uses (`processEnv`), each with its
// own process environment, and report what the app would see for each variable
// or that Next.js could not load the file.
const batchLoader = `
const { processEnv } = require("@next/env");
const cases = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const results = cases.map(({ text, environment, names }) => {
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, environment);
  let failed = false;
  processEnv([{ path: ".env", contents: text, env: {} }], "/", { info() {}, error() { failed = true; } }, true);
  return failed ? { failed } : { failed, values: Object.fromEntries(names.map((name) => [name, process.env[name] ?? null])) };
});
process.stdout.write(JSON.stringify(results));
`;

type BatchCase = { text: string; environment: Record<string, string>; names: string[] };

function readBatchWithNext(cases: BatchCase[]) {
  // Next.js expands by recursion and fails a looping file only when the stack runs
  // out, which takes seconds and over a gigabyte with the default stack. A smaller
  // stack fails those files sooner and still fits the few levels real values need.
  const output = execFileSync(process.execPath, ["--stack-size=100", "-e", batchLoader], {
    cwd: process.cwd(),
    env: baseEnvironment,
    input: JSON.stringify(cases),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(output) as { failed: boolean; values?: Record<string, string | null> }[];
}

/** Write the values with quoteEnvValue and read them back as Next.js and the local parser do. */
function roundTrip(values: Record<string, string>) {
  const names = Object.keys(values);
  const text = names.map((name) => `${name}=${quoteEnvValue(values[name])}`).join("\n") + "\n";
  // The process environment defines HOME and PATH, which the values reference.
  const environment = { HOME: "/home/example", PATH: "/usr/bin" };
  return { next: readWithNext(text, names, environment), local: parseEnvFile(text, { env: withBase(environment) }) };
}

describe("quoteEnvValue through @next/env", () => {
  const values = {
    ENV_TEST_BCRYPT: "$2b$10$abcdefghijklmnopqrstuuVWXYZ0123456789./abcdefghijklm",
    ENV_TEST_JSON: '[{"id":"worker-1","token":"t$ok\\\\en"}]',
    ENV_TEST_QUOTES_AND_DOLLAR: `He said "pay $5" and 'left'`,
    ENV_TEST_SINGLE_AND_DOUBLE: `a'b"c`,
    ENV_TEST_SINGLE_AND_BACKTICK: "a'b`c \\$x",
    ENV_TEST_ALL_QUOTES: `[{"name":"it's \`x\`"}]`,
    ENV_TEST_BACKSLASHES: "C:\\new\\temp\\ and \\$HOME \\\\$x",
    ENV_TEST_TRAILING_BACKSLASH: "C:\\temp\\",
    ENV_TEST_HASH: "value # not a comment",
    ENV_TEST_SPACES: "  padded  ",
    ENV_TEST_REFERENCE: "${HOME} and $PATH",
    ENV_TEST_EMPTY: "",
    ENV_TEST_NEWLINES: "line one\nline two $x\r\nend",
    ENV_TEST_UNICODE: "naïve \u2028 separator \u{1F600}",
  };

  it("round-trips quotes, backslashes and dollar signs", () => {
    const { next, local } = roundTrip(values);
    expect(next).toEqual(values);
    expect(local).toEqual(values);
  });

  it("round-trips or refuses every mix of the loader's special characters", () => {
    const alphabet = ["a", "n", "r", "$", "{", "}", "\\", '"', "'", "`", "#", " ", "=", ":", "\n", "\r", "\u2028", "\u2029", "\0"];
    let seed = 145;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const values: Record<string, string> = {};
    for (let index = 0; index < 2000; index += 1) {
      const length = Math.floor(random() * 12);
      const value = Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
      try {
        quoteEnvValue(value);
        values[`ENV_FUZZ_${index}`] = value;
      } catch (error) {
        expect(String(error)).toMatch(/cannot be written/);
      }
    }
    expect(Object.keys(values).length).toBeGreaterThan(1000);
    const { next, local } = roundTrip(values);
    expect(next).toEqual(values);
    expect(local).toEqual(values);
  });

  it("refuses a value it cannot write losslessly, without echoing it", () => {
    for (const value of [`a'b"c\`d\ne`, 'say "hi"\nthere', "C:\\new\nline", "ends with # and \\", " 'a\"b`c", "nul\0", "\ud800", `lead\u2028"it's \`ok\`"`, `lead\u2029'a"b\`c'`]) {
      expect(() => quoteEnvValue(value)).toThrow(/cannot be written/);
      try {
        quoteEnvValue(value);
      } catch (error) {
        expect(String(error)).not.toContain(value);
      }
    }
  });
});

describe("parseEnvFile", () => {
  it("reads hand-written and previous-format files exactly as Next.js does", () => {
    const text = [
      'AUTH_PASSWORD_HASH="\\$2b\\$10\\$abc"',
      "PLAIN=\\$2a",
      'OLD_JSON="[{\\"id\\":\\"w\\"}]"',
      'DATABASE_URL="postgres://user@host/db" # pooled',
      "  export SPACED = value with spaces   ",
      "COMMENTED=abc # note",
      "SINGLE='keeps \\n as text'",
      "DOUBLE=\"turns \\n into a break\"",
      "SEPARATOR=a\u2028b",
      "# A comment line",
      "",
    ].join("\r\n");
    const local = parseEnvFile(text, { env: withBase() });
    expect(local).toEqual(readWithNext(text, Object.keys(local)));
    expect(local.AUTH_PASSWORD_HASH).toBe("$2b$10$abc");
    expect(local.DATABASE_URL).toBe("postgres://user@host/db");
    expect(Object.keys(local)).toHaveLength(9);
  });

  it("expands references exactly as Next.js does", () => {
    const text = [
      "BASE=postgres://user@db.example.test/app",
      "PLAIN=$BASE",
      "BRACED=${BASE}/extra",
      'QUOTED="$BASE?sslmode=require"',
      "SINGLE_QUOTED='$BASE'",
      "DEFAULTED=${ENV_TEST_MISSING:-fallback value}",
      "DEFAULT_UNUSED=${BASE:-unused}",
      "DEFAULT_FOR_EMPTY=${ENV_TEST_EMPTY:-was empty}",
      "UNDEFINED=a${ENV_TEST_MISSING}b$ENV_TEST_MISSING",
      "ESCAPED=\\$BASE",
      'ESCAPED_BRACES="\\${BASE} costs \\$5"',
      "MIXED=$BASE and \\$BASE",
      // Next.js replaces the first occurrence of the reference text, here the escaped one.
      "ESCAPED_THEN_REFERENCE=\\$BASE then $BASE",
      "FROM_PROCESS=host=$ENV_TEST_HOST",
      "PROCESS_BEATS_FILE=$SHADOWED",
      "SHADOWED=file value",
      "FORWARD=$LATER/forward",
      "LATER=later value",
      "CHAIN=${PLAIN}/chain",
      "PROCESS_VALUE_EXPANDED=$ENV_TEST_REFERENCING",
      "TRAILING_DOLLAR=$BASE costs 5$",
      "DATABASE_URL_UNPOOLED=$DATABASE_URL",
      "DATABASE_URL=postgres://pooled.example.test/app",
      // Next.js sets this marker before expanding, and looks names up like properties of process.env.
      "MARKER=$__NEXT_PROCESSED_ENV",
      "INHERITED=$constructor",
      "PROTO=${__proto__}",
      // process.env keeps a value only up to its first NUL character.
      "WITH_NUL=prefix\0$ENV_TEST_HOST",
      `MANY=${"$ENV_TEST_HOST".repeat(1001)}`,
      // A long value with a reference is fine; only growth from expanding is limited.
      `LONG="${"a".repeat(2 ** 20)}\${ENV_TEST_MISSING:-z}"`,
      "",
    ].join("\n");
    const environment = {
      ENV_TEST_HOST: "db.example.test",
      ENV_TEST_EMPTY: "",
      SHADOWED: "process value with \\$ and $BASE",
      ENV_TEST_REFERENCING: "process sees ${BASE}",
      // An own property, as an exported variable of this name is.
      ["__proto__"]: "exported proto",
    };
    const local = parseEnvFile(text, { env: withBase(environment) });
    expect(local).toEqual(readWithNext(text, Object.keys(local), environment));
    expect(local.MANY).toBe("db.example.test".repeat(1001));
    expect(local).toMatchObject({
      PLAIN: "postgres://user@db.example.test/app",
      BRACED: "postgres://user@db.example.test/app/extra",
      SINGLE_QUOTED: "postgres://user@db.example.test/app",
      DEFAULTED: "fallback value",
      DEFAULT_FOR_EMPTY: "was empty",
      UNDEFINED: "ab",
      ESCAPED: "$BASE",
      ESCAPED_BRACES: "${BASE} costs $5",
      FROM_PROCESS: "host=db.example.test",
      PROCESS_BEATS_FILE: "process value with $ and postgres://user@db.example.test/app",
      SHADOWED: "process value with $ and postgres://user@db.example.test/app",
      FORWARD: "later value/forward",
      DATABASE_URL_UNPOOLED: "postgres://pooled.example.test/app",
      MARKER: "true",
      PROTO: "exported proto",
      WITH_NUL: "prefix",
    });
  });

  it("reads references against the process environment without changing it", () => {
    vi.stubEnv("ENV_TEST_SOURCE", "from process");
    vi.stubEnv("ENV_TEST_SHADOWED", "exported");
    try {
      const before = JSON.stringify(process.env);
      const text = "ENV_TEST_ONLY_IN_FILE=$ENV_TEST_SOURCE/extra\nENV_TEST_SHADOWED=from file\nUSES_SHADOWED=$ENV_TEST_SHADOWED\n";
      expect(parseEnvFile(text)).toEqual({
        ENV_TEST_ONLY_IN_FILE: "from process/extra",
        ENV_TEST_SHADOWED: "exported",
        USES_SHADOWED: "exported",
      });
      // Compared as text so that a failure cannot print the environment.
      expect(JSON.stringify(process.env) === before).toBe(true);
      expect(parseEnvFile(text, { env: {} })).toMatchObject({ ENV_TEST_ONLY_IN_FILE: "/extra", ENV_TEST_SHADOWED: "from file" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("stops with a clear error where Next.js could not load the file", () => {
    const loops: [string, Record<string, string>][] = [
      ["LOOP=$LOOP", {}],
      ["FIRST=$SECOND\nSECOND=$FIRST", {}],
      ["LOOP=${ENV_TEST_LOOP}", { ENV_TEST_LOOP: "$ENV_TEST_LOOP" }],
      // String#replace turns `$&` back into the reference it replaces.
      ["LOOP=$ENV_TEST_MATCH", { ENV_TEST_MATCH: "$&" }],
      // Names are looked up like properties, so a built-in method is called as the replacement.
      ["LOOP=$hasOwnProperty", {}],
    ];
    for (const [text, environment] of loops) {
      expect(readWithNext(text, ["LOOP", "FIRST"], environment)).toEqual({ LOOP: null, FIRST: null });
      expect(() => parseEnvFile(text, { env: environment })).toThrow(/^Next.js cannot load this env file: the references in (LOOP|FIRST) cannot be expanded\.$/);
    }
    // Growing references exhaust Next.js' stack or memory; they are refused without running Next.js on them.
    for (const text of ["GROW=$GROW$GROW", "GROW=a${GROW}b", "GROW=$PART$PART$PART\nPART=$GROW"]) {
      expect(() => parseEnvFile(text, { env: {} })).toThrow(/the references in GROW cannot be expanded/);
    }
  });

  it("matches Next.js on random mixes of references, defaults and escapes", () => {
    // Each variable refers only to earlier ones and the process environment holds no
    // references, so no file loops; `$'` and `` $` `` would let a value grow without end.
    const names = ["A", "B", "C", "D"];
    const literal = ["${MISSING:-x y}", "$MISSING", "${MISSING:-}", "\\$A", "\\${B}", "$", "${", "}", ":-", "\\", "x", " ", "/", "$$", "$&", "-", "'", '"', "{A}"];
    const references = (position: number) => [
      ...names.slice(0, position).flatMap((name, index) => [`$${name}`, `\${${name}}`, `\${${name}:-d${index}}`]),
      "$ENV_ONE", "${ENV_TWO:-two}",
    ];
    let seed = 170;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const pick = <T,>(items: T[]) => items[Math.floor(random() * items.length)];
    const sample = (tokens: string[], count: number) => Array.from({ length: Math.floor(random() * count) }, () => pick(tokens)).join("");
    const cases: BatchCase[] = [];
    for (let index = 0; index < 400; index += 1) {
      const environment: Record<string, string> = { ENV_ONE: sample(literal, 4) };
      if (random() < 0.5) environment.ENV_TWO = sample(literal, 3);
      if (random() < 0.3) environment[pick(names)] = sample(literal, 3);
      const lines = names.flatMap((name, position) => {
        if (random() >= 0.85) return [];
        const quote = pick(["", "", "'", '"', "`"]);
        const tokens = [...literal, ...references(position), ...references(position)];
        return [`${name}=${quote}${sample(tokens, 6).replace(/[\r\n'"`]/g, quote ? "" : "$&")}${quote}`];
      });
      cases.push({ text: lines.join("\n") + "\n", environment, names });
    }
    const results = readBatchWithNext(cases);
    let failures = 0;
    cases.forEach(({ text, environment, names: expected }, index) => {
      const result = results[index];
      if (result.failed) {
        failures += 1;
        expect(() => parseEnvFile(text, { env: environment }), text).toThrow(/Next.js cannot load this env file/);
        return;
      }
      const local = parseEnvFile(text, { env: environment });
      const fromNext = Object.fromEntries(expected.filter((name) => name in local).map((name) => [name, result.values?.[name]]));
      expect(local, text).toEqual(fromNext);
    });
    expect(failures).toBeLessThan(cases.length / 4);
  });
});

describe("setEnvValue", () => {
  it("changes the assignment Next.js keeps and nothing else", () => {
    const cases: [string, string][] = [
      ["", "plain"],
      ["# header\nOTHER=1", "with $ and 'quotes'"],
      ["TARGET=old\n# keep this comment\nOTHER=2\n", "new"],
      ["export TARGET: first # note\nTARGET=second\nOTHER=3\n", "new"],
      ["TARGET=\nOTHER=4\n", "new"],
      ["  TARGET = spaced   \r\nOTHER=5\r\n", "new"],
      ['TARGET="multi\nline"\nOTHER=6\n', "new"],
      ['TARGET=old\nNOTE="first\nTARGET=inside a note\nlast"\n', "new"],
      // An unquoted value runs to the next line break, past U+2028.
      ['TARGET="old"\u2028OTHER=7\n', "ends with a backslash\\"],
    ];
    for (const [text, value] of cases) {
      const updated = setEnvValue(text, "TARGET", value);
      const expected = { ...parseEnvFile(text, { env: {} }), TARGET: value };
      expect(readWithNext(updated, Object.keys(expected)), JSON.stringify(text)).toEqual(expected);
    }
  });
});
