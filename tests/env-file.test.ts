import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadEnvConfig } from "@next/env";
import { afterEach, describe, expect, it } from "vitest";
import { parseEnvFile, quoteEnvValue } from "../scripts/lib/env-file.mjs";

const silent = { info() {}, error() {} };
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** Write the values with quoteEnvValue and read them back exactly as Next.js does. */
function roundTrip(values: Record<string, string>) {
  const directory = mkdtempSync(path.join(tmpdir(), "env-file-test-"));
  directories.push(directory);
  const names = Object.keys(values);
  const text = names.map((name) => `${name}=${quoteEnvValue(values[name])}`).join("\n") + "\n";
  writeFileSync(path.join(directory, ".env"), text);
  for (const name of names) delete process.env[name];
  try {
    loadEnvConfig(directory, false, silent, true);
    return {
      next: Object.fromEntries(names.map((name) => [name, process.env[name]])),
      local: parseEnvFile(text),
    };
  } finally {
    for (const name of names) delete process.env[name];
  }
}

describe("quoteEnvValue through @next/env", () => {
  const values = {
    ENV_TEST_BCRYPT: "$2b$10$abcdefghijklmnopqrstuuVWXYZ0123456789./abcdefghijklm",
    ENV_TEST_JSON: '[{"id":"worker-1","token":"t$ok\\\\en"}]',
    ENV_TEST_QUOTES_AND_DOLLAR: `He said "pay $5" and 'left'`,
    ENV_TEST_SINGLE_AND_DOUBLE: `a'b"c`,
    ENV_TEST_SINGLE_AND_BACKTICK: "a'b`c \\$x",
    ENV_TEST_BACKSLASHES: "C:\\new\\temp\\ and \\$HOME \\\\$x",
    ENV_TEST_HASH: "value # not a comment",
    ENV_TEST_SPACES: "  padded  ",
    ENV_TEST_REFERENCE: "${HOME} and $PATH",
    ENV_TEST_EMPTY: "",
    ENV_TEST_NEWLINES: "line one\nline two $x\r\nend",
  };

  it("round-trips quotes, backslashes and dollar signs", () => {
    const { next, local } = roundTrip(values);
    expect(next).toEqual(values);
    expect(local).toEqual(values);
  });

  it("round-trips or refuses every mix of the loader's special characters", () => {
    const alphabet = ["a", "n", "r", "$", "{", "}", "\\", '"', "'", "`", "#", " ", "=", "\n", "\r"];
    let seed = 145;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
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

  it("refuses a value it cannot write losslessly", () => {
    expect(() => quoteEnvValue(`a'b"c\`d\ne`)).toThrow(/cannot be written/);
    expect(() => quoteEnvValue(`a'b"c\`d`)).toThrow(/cannot be written/);
    expect(() => quoteEnvValue('say "hi"\nthere')).toThrow(/cannot be written/);
    expect(() => quoteEnvValue("C:\\new\nline")).toThrow(/cannot be written/);
    expect(() => quoteEnvValue("ends with a backslash\\")).toThrow(/cannot be written/);
  });
});

describe("parseEnvFile", () => {
  it("reads files written by the previous double-quoted format like Next.js does", () => {
    const text = 'AUTH_PASSWORD_HASH="\\$2b\\$10\\$abc"\nPLAIN=\\$2a\n';
    expect(parseEnvFile(text)).toEqual({ AUTH_PASSWORD_HASH: "$2b$10$abc", PLAIN: "$2a" });
  });
});
