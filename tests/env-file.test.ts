import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseEnvFile, quoteEnvValue } from "../scripts/lib/env-file.mjs";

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

function readWithNext(text: string, names: string[]) {
  const directory = mkdtempSync(path.join(tmpdir(), "env-file-test-"));
  directories.push(directory);
  writeFileSync(path.join(directory, ".env"), text);
  const output = execFileSync(process.execPath, ["-e", loader, directory, ...names], {
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "production" },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(output) as Record<string, string | null>;
}

/** Write the values with quoteEnvValue and read them back as Next.js and the local parser do. */
function roundTrip(values: Record<string, string>) {
  const names = Object.keys(values);
  const text = names.map((name) => `${name}=${quoteEnvValue(values[name])}`).join("\n") + "\n";
  return { next: readWithNext(text, names), local: parseEnvFile(text) };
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
    const local = parseEnvFile(text);
    expect(local).toEqual(readWithNext(text, Object.keys(local)));
    expect(local.AUTH_PASSWORD_HASH).toBe("$2b$10$abc");
    expect(local.DATABASE_URL).toBe("postgres://user@host/db");
    expect(Object.keys(local)).toHaveLength(9);
  });
});
