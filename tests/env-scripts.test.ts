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

  /** Run setup with migration, where npm runs the real migration script and drizzle-kit is a stub that records the URLs it gets. */
  function setupAndMigrate(fileText: string, environment: Record<string, string>) {
    const directory = scratch();
    const file = protectedFile(directory, `SESSION_SECRET=${"s".repeat(64)}\nAUTH_PASSWORD_HASH='${hash.replaceAll("$", "\\$")}'\n${fileText}`);
    const bin = path.join(directory, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "npm"), `#!/bin/sh\n[ "$1 $2 $3" = "run db:migrate --" ] || exit 9\nshift 3\nexec "${process.execPath}" -- "${path.join(repository, "scripts", "migrate.mjs")}" "$@"\n`);
    chmodSync(path.join(bin, "npm"), 0o755);
    const stub = path.join(directory, "node_modules", "drizzle-kit");
    mkdirSync(stub, { recursive: true });
    const received = path.join(directory, "received.json");
    writeFileSync(path.join(stub, "bin.cjs"), `const { DATABASE_URL, DATABASE_URL_UNPOOLED } = process.env;\nrequire("node:fs").writeFileSync(${JSON.stringify(received)}, JSON.stringify({ DATABASE_URL, DATABASE_URL_UNPOOLED }));\n`);
    const result = spawnSync(process.execPath, ["--", path.join(repository, "scripts", "setup.mjs"), "--env-file", file], {
      cwd: directory,
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, NODE_ENV: "production" as const, ...environment },
      encoding: "utf8",
      timeout: 60_000,
    });
    const output = `${result.stdout}${result.stderr}`;
    const migrated = result.status === 0 ? JSON.parse(readFileSync(received, "utf8")) as Record<string, string | undefined> : null;
    // What the file holds, read with the other exported variables its references may need.
    const others = Object.fromEntries(Object.entries(environment).filter(([name]) => !name.startsWith("DATABASE_URL")));
    return { status: result.status, output, migrated, saved: parseEnvFile(readFileSync(file, "utf8"), { env: others }) };
  }

  const fileTarget = "postgres://placeholder:placeholder@file.example.test/app";
  const exportedTarget = "postgres://placeholder:placeholder@exported.example.test/app";

  it("setup migrates with the database URL it wrote, from its own env file", () => {
    const url = "postgres://placeholder:placeholder@db.example.test/app$cash${X}";
    const { status, output, migrated, saved } = setupAndMigrate("", { DATABASE_URL: url, X: "not expanded" });
    expect(status, output).toBe(0);
    expect(migrated?.DATABASE_URL).toBe(url);
    expect(saved.DATABASE_URL).toBe(url);
  });

  it("setup migrates the database the app would use with the same exported variables", () => {
    const { status, output, migrated } = setupAndMigrate(`DATABASE_URL=$PG_TARGET\nPG_TARGET=${fileTarget}\n`, { PG_TARGET: exportedTarget });
    expect(status, output).toBe(0);
    expect(migrated?.DATABASE_URL).toBe(exportedTarget);
  });

  it("setup updates the assignment that counts and references to it", () => {
    const duplicate = setupAndMigrate(`DATABASE_URL=${fileTarget}\nOTHER=x\nDATABASE_URL=${fileTarget}\n`, { DATABASE_URL: exportedTarget });
    expect(duplicate.status, duplicate.output).toBe(0);
    expect(duplicate.migrated?.DATABASE_URL).toBe(exportedTarget);
    expect(duplicate.saved.DATABASE_URL).toBe(exportedTarget);

    const referenced = setupAndMigrate("DATABASE_URL=${DATABASE_URL_UNPOOLED}\nDATABASE_URL_UNPOOLED=\n", { DATABASE_URL_UNPOOLED: exportedTarget });
    expect(referenced.status, referenced.output).toBe(0);
    expect(referenced.migrated).toEqual({ DATABASE_URL: exportedTarget, DATABASE_URL_UNPOOLED: exportedTarget });

    // A line inside a multi-line quoted value is not an assignment.
    const note = `"first line\nDATABASE_URL=words in a note\nlast line"`;
    for (const exported of [fileTarget, exportedTarget]) {
      const quoted = setupAndMigrate(`DATABASE_URL=${fileTarget}\nNOTE=${note}\n`, { DATABASE_URL: exported });
      expect(quoted.status, quoted.output).toBe(0);
      expect(quoted.saved).toMatchObject({ DATABASE_URL: exported, NOTE: "first line\nDATABASE_URL=words in a note\nlast line" });
      expect(quoted.migrated?.DATABASE_URL).toBe(exported);
    }
  });

  it("setup accepts what the app and driver accept", () => {
    // Names setup does not write keep their exported values while it reads the file.
    const host = setupAndMigrate("DB_HOST=$DB_HOST\nDATABASE_URL=postgres://fixture@${DB_HOST}/test\n", { DB_HOST: "exported.example.test" });
    expect(host.status, host.output).toBe(0);
    expect(host.migrated?.DATABASE_URL).toBe("postgres://fixture@exported.example.test/test");

    const hosts = "postgres://fixture@db1.example.test:5432,db2.example.test:5432/app";
    const multiple = setupAndMigrate("", { DATABASE_URL: hosts });
    expect(multiple.status, multiple.output).toBe(0);
    expect(multiple.migrated?.DATABASE_URL).toBe(hosts);
  });

  it("migration never prints a value an env file pulls in", () => {
    const directory = scratch();
    const token = "synthetic-token-7d1f";
    const file = protectedFile(directory, `DATABASE_URL=${closedDatabase}\nRESULT=prefix\0$ENV_TEST_TOKEN\n`);
    const { status, output } = run("migrate.mjs", ["--env-file", file], { ENV_TEST_TOKEN: token });
    expect(status).not.toBe(0);
    expect(output).not.toContain(token);

    // The driver quotes a connection string it rejects; the scripts refuse it first, by name only.
    for (const [text, environment] of [
      ["DATABASE_URL=$ENV_TEST_URL\n", { ENV_TEST_URL: "postgres://placeholder:placeholder@[broken]/app" }],
      ["DATABASE_URL=postgres://fixture@127.0.0.1:1/test?target_session_attrs=$ENV_TEST_TOKEN\n", { ENV_TEST_TOKEN: token }],
    ] as const) {
      const broken = protectedFile(scratch(), text);
      const migration = run("migrate.mjs", ["--env-file", broken], environment);
      expect(migration.status).not.toBe(0);
      expect(migration.output).toContain("DATABASE_URL is not a connection string the PostgreSQL driver accepts");
      const inventory = run("db-inventory.mjs", ["--env-file", broken, "--output", path.join(path.dirname(broken), "inventory.json")], environment);
      expect(inventory.status).not.toBe(0);
      expect(inventory.output).toContain("The database URL is not a connection string the PostgreSQL driver accepts");
      for (const output of [migration.output, inventory.output]) {
        expect(output).not.toContain(token);
        expect(output).not.toContain("broken");
      }
    }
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
