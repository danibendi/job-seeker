import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseEnvFile } from "../scripts/lib/env-file.mjs";

// The setup and database scripts on synthetic env files, with a synthetic process
// environment. No database is reached: URLs point at a closed local port, or
// drizzle-kit is replaced by a stub that only reports what it received.
const repository = process.cwd();
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function scratch() {
  const directory = mkdtempSync(path.join(tmpdir(), "env-scripts-test-"));
  directories.push(directory);
  return directory;
}

function protectedFile(directory: string, text: string) {
  const file = path.join(directory, "app.env");
  writeFileSync(file, text, { mode: 0o600 });
  return file;
}

function run(script: string, args: string[], environment: Record<string, string>, cwd = repository) {
  const result = spawnSync(process.execPath, ["--", path.join(repository, "scripts", script), ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "production" as const, ...environment },
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const closedDatabase = "postgres://nobody@127.0.0.1:1/none";
const hash = "$2b$12$abcdefghijklmnopqrstuuVWXYZ0123456789./abcdefghijklm";

describe("env files in the setup and database scripts", { timeout: 60_000 }, () => {
  it("setup keeps what the file holds when exported variables shadow it", () => {
    const directory = scratch();
    const secret = "file-session-secret-".padEnd(64, "x");
    const file = protectedFile(directory, `SESSION_SECRET=${secret}\nAUTH_PASSWORD_HASH='${hash.replaceAll("$", "\\$")}'\nOWNER_MCP_TOKEN=\n`);
    const { status, output } = run("setup.mjs", ["--env-file", file, "--skip-migrate", "--with-owner-mcp"], {
      SESSION_SECRET: "",
      OWNER_MCP_TOKEN: "exported-owner-token",
    });
    expect(status, output).toBe(0);
    const written = parseEnvFile(readFileSync(file, "utf8"), { env: {} });
    expect(written.SESSION_SECRET).toBe(secret);
    expect(written.AUTH_PASSWORD_HASH).toBe(hash);
    expect(written.OWNER_MCP_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(output).not.toContain(secret);
  });

  it("setup migrates with the database URL it wrote, from its own env file", () => {
    const directory = scratch();
    const url = "postgres://placeholder:placeholder@db.example.test/app$cash${X}";
    const file = protectedFile(directory, `SESSION_SECRET=${"s".repeat(64)}\nAUTH_PASSWORD_HASH='${hash.replaceAll("$", "\\$")}'\n`);
    // An npm that runs the migration script, which runs a drizzle-kit stub that records its URL.
    const bin = path.join(directory, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "npm"), `#!/bin/sh\n[ "$1 $2 $3" = "run db:migrate --" ] || exit 9\nshift 3\nexec "${process.execPath}" -- "${path.join(repository, "scripts", "migrate.mjs")}" "$@"\n`);
    chmodSync(path.join(bin, "npm"), 0o755);
    const stub = path.join(directory, "node_modules", "drizzle-kit");
    mkdirSync(stub, { recursive: true });
    const received = path.join(directory, "received.json");
    writeFileSync(path.join(stub, "bin.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(received)}, JSON.stringify(process.env.DATABASE_URL));\n`);
    const result = spawnSync(process.execPath, ["--", path.join(repository, "scripts", "setup.mjs"), "--env-file", file], {
      cwd: directory,
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, NODE_ENV: "production" as const, DATABASE_URL: url, X: "not expanded" },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(JSON.parse(readFileSync(received, "utf8"))).toBe(url);
    expect(parseEnvFile(readFileSync(file, "utf8"), { env: {} }).DATABASE_URL).toBe(url);
  });

  it("migration never prints a value an env file pulls in", () => {
    const directory = scratch();
    const token = "synthetic-token-7d1f";
    const file = protectedFile(directory, `DATABASE_URL=${closedDatabase}\nRESULT=prefix\0$ENV_TEST_TOKEN\n`);
    const { status, output } = run("migrate.mjs", ["--env-file", file], { ENV_TEST_TOKEN: token });
    expect(status).not.toBe(0);
    expect(output).not.toContain(token);
  });

  it("verify:setup reports a file Next.js cannot load even when the environment has every credential", () => {
    const directory = scratch();
    const file = protectedFile(directory, "BROKEN=$BROKEN\n");
    const { output } = run("verify-setup.mjs", ["--env-file", file, "--json"], {
      DATABASE_URL: closedDatabase,
      SESSION_SECRET: "s".repeat(64),
      AUTH_PASSWORD_HASH: hash,
    });
    const checks = JSON.parse(output.slice(output.indexOf("{"))).checks as { id: string; status: string; detail: string }[];
    expect(checks.find((check) => check.id === "environment_file")).toEqual({
      id: "environment_file",
      status: "failed",
      detail: "Next.js cannot load this env file: the references in BROKEN cannot be expanded.",
    });
  });
});
