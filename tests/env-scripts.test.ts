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

/**
 * A directory where npm runs the real migration script and drizzle-kit is a stub:
 * by default it records the database URLs it gets; `printEnvironment` makes it
 * print its whole environment to stdout and stderr and fail instead.
 */
function stubProject({ printEnvironment = false } = {}) {
  const directory = scratch();
  const bin = path.join(directory, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "npm"), `#!/bin/sh\n[ "$1 $2 $3" = "run db:migrate --" ] || exit 9\nshift 3\nexec "${process.execPath}" -- "${path.join(repository, "scripts", "migrate.mjs")}" "$@"\n`);
  chmodSync(path.join(bin, "npm"), 0o755);
  const stub = path.join(directory, "node_modules", "drizzle-kit");
  mkdirSync(stub, { recursive: true });
  const received = path.join(directory, "received.json");
  writeFileSync(path.join(stub, "bin.cjs"), printEnvironment
    ? [
      "console.log('STUB OUTPUT', JSON.stringify(process.env));",
      "console.error(JSON.stringify(process.env));",
      // As a driver would show it: query values decoded, with `+` as a space.
      "console.error([...new URL(process.env.DATABASE_URL).searchParams.values()].join(' '));",
      "process.exitCode = 1;",
    ].join("\n")
    : `const { DATABASE_URL, DATABASE_URL_UNPOOLED } = process.env;\nrequire("node:fs").writeFileSync(${JSON.stringify(received)}, JSON.stringify({ DATABASE_URL, DATABASE_URL_UNPOOLED }));\n`);
  return { directory, path: `${bin}:${process.env.PATH ?? ""}`, received };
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

    // A file that takes the secret from the environment, which the app resolves, is left alone.
    const referencing = protectedFile(scratch(), `SESSION_SECRET=$SESSION_SECRET\nAUTH_PASSWORD_HASH='${hash.replaceAll("$", "\\$")}'\n`);
    const kept = run("setup.mjs", ["--env-file", referencing, "--skip-migrate"], { SESSION_SECRET: secret });
    expect(kept.status, kept.output).toBe(0);
    expect(readFileSync(referencing, "utf8")).toContain("SESSION_SECRET=$SESSION_SECRET\n");
  });

  /** Run setup with migration through `stubProject`, and read back what drizzle-kit got and what the file holds. */
  function setupAndMigrate(fileText: string, environment: Record<string, string>) {
    const project = stubProject();
    const file = protectedFile(project.directory, `SESSION_SECRET=${"s".repeat(64)}\nAUTH_PASSWORD_HASH='${hash.replaceAll("$", "\\$")}'\n${fileText}`);
    const { status, output } = run("setup.mjs", ["--env-file", file], { ...environment, PATH: project.path }, project.directory);
    const migrated = status === 0 ? JSON.parse(readFileSync(project.received, "utf8")) as Record<string, string | undefined> : null;
    // What the file holds, read with the other exported variables its references may need.
    const others = Object.fromEntries(Object.entries(environment).filter(([name]) => !name.startsWith("DATABASE_URL")));
    return { status, output, migrated, saved: parseEnvFile(readFileSync(file, "utf8"), { env: others }) };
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

  it("no script prints a value that expansion pulled in, by any route", () => {
    const token = "fixture-token-5b2e9c";
    // Values the child re-encodes: JSON escapes the backslash, URL decoding turns `+` into a space.
    const slashed = "slash\\token-91cd";
    const plussed = "plus+token-77ab";
    const forms = [token, slashed, JSON.stringify(slashed).slice(1, -1), plussed, plussed.replace("+", " ")];
    // Each route by which a reference can carry the token into what a script or its child sees.
    const routes = [
      "SLASHED=$FIXTURE_SLASHED",
      "PLAIN=$FIXTURE_TOKEN",
      "BRACED=prefix-${FIXTURE_TOKEN}-suffix",
      `DEFAULTED=\${FIXTURE_MISSING:-${token}}`,
      "PGAPPNAME=$FIXTURE_TOKEN",
      "WITH_NUL=prefix\0$FIXTURE_TOKEN",
      "DATABASE_URL=postgres://${FIXTURE_TOKEN}@127.0.0.1:1/app?application_name=$FIXTURE_TOKEN&options=$FIXTURE_PLUSSED",
    ].join("\n");
    const environment = { FIXTURE_TOKEN: token, FIXTURE_SLASHED: slashed, FIXTURE_PLUSSED: plussed };
    const outputs: string[] = [];
    const project = stubProject({ printEnvironment: true });
    const file = protectedFile(project.directory, `${routes}\nSESSION_SECRET=${"s".repeat(64)}\nAUTH_PASSWORD_HASH='${hash.replaceAll("$", "\\$")}'\n`);

    // drizzle-kit (the stub) prints its whole environment and fails. By default
    // only the summary is printed; --show-output adds its messages, masked.
    const migration = run("migrate.mjs", ["--env-file", file], environment, project.directory);
    expect(migration.status).not.toBe(0);
    expect(migration.output).not.toContain("STUB OUTPUT");
    expect(migration.output).toContain("run again with --show-output");
    const shown = run("migrate.mjs", ["--env-file", file, "--show-output"], environment, project.directory);
    expect(shown.status).not.toBe(0);
    expect(shown.output).toContain("STUB OUTPUT");
    expect(shown.output).toContain("[redacted]");
    outputs.push(migration.output, shown.output);
    const setup = run("setup.mjs", ["--env-file", file], { ...environment, PATH: project.path }, project.directory);
    expect(setup.status).not.toBe(0);
    outputs.push(setup.output);

    // The driver quotes settings it rejects: a PG* variable, a URL option, a URL it cannot parse.
    for (const [text, extra] of [
      [`${routes}\nPGTARGETSESSIONATTRS=$FIXTURE_TOKEN\n`, {}],
      ["DATABASE_URL=postgres://fixture@127.0.0.1:1/test?target_session_attrs=$FIXTURE_TOKEN\n", {}],
      ["DATABASE_URL=$FIXTURE_URL\n", { FIXTURE_URL: `postgres://placeholder:placeholder@[${token}]/app` }],
    ] as const) {
      const broken = protectedFile(scratch(), text);
      const refused = run("migrate.mjs", ["--env-file", broken], { ...environment, ...extra });
      expect(refused.status).not.toBe(0);
      expect(refused.output).toMatch(/The PostgreSQL driver rejects DATABASE_URL or a PG\* setting/);
      const inventory = run("db-inventory.mjs", ["--env-file", broken, "--output", path.join(path.dirname(broken), "inventory.json")], { ...environment, ...extra });
      expect(inventory.status).not.toBe(0);
      outputs.push(refused.output, inventory.output);
    }
    outputs.push(run("verify-setup.mjs", ["--env-file", file, "--json"], environment).output);
    outputs.push(run("db-inventory.mjs", ["--env-file", file, "--output", path.join(project.directory, "inventory.json")], environment).output);

    for (const output of outputs) for (const form of forms) expect(output).not.toContain(form);
  });

  it("inventory and verification use the file's PostgreSQL settings and keep their report intact", () => {
    const directory = scratch();
    const settings = protectedFile(directory, `DATABASE_URL=${closedDatabase}\nPGTARGETSESSIONATTRS=\${FIXTURE_MISSING:-not-a-session-kind}\n`);
    const inventory = run("db-inventory.mjs", ["--env-file", settings, "--output", path.join(directory, "inventory.json")], {});
    expect(inventory.output).toContain("The PostgreSQL driver rejects the database URL or a PG* setting");

    // A value that is also a status or JSON text is masked in details only.
    const labelled = protectedFile(scratch(), `LABEL=\${FIXTURE_MISSING:-failed}\nOTHER=\${FIXTURE_MISSING:-"status":}\n`);
    const { output } = run("verify-setup.mjs", ["--env-file", labelled, "--json"], {});
    const report = JSON.parse(output.slice(output.indexOf("{"))) as { checks: { status: string }[] };
    expect(report.checks.some((item) => item.status === "failed")).toBe(true);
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
