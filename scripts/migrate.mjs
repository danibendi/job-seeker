#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseEnvFile } from "./lib/env-file.mjs";
import { createRedactor, runRedacted } from "./lib/redact.mjs";

// Until the env file is read there is nothing to mask.
let redact = (text) => String(text);

function optionsFor(argv) {
  const options = { envFile: ".env.local", showOutput: false };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--env-file") options.envFile = argv[++index] ?? "";
    else if (value === "--show-output") options.showOutput = true;
    else if (value === "--help" || value === "-h") options.help = true;
    else throw new Error(`Unknown option: ${value}`);
  }
  if (!options.envFile) throw new Error("--env-file requires a path");
  return options;
}

async function fileEnvironment(file, inserted) {
  try { return parseEnvFile(await readFile(path.resolve(file), "utf8"), { inserted }); }
  catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

// Construct and end a client of the driver drizzle-kit uses, which parses the
// connection string (chosen as drizzle.config.ts does, from the environment, so
// it never appears in a command line) and the PG* settings, and connects to
// nothing. Prints nothing; exits 0 when the driver accepts them and
// DRIVER_REJECTED when it does not, so any other ending means the check failed.
const DRIVER_REJECTED = 3;
const driverCheck = `
const { default: postgres } = await import(process.argv[1]);
const url = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
try { await postgres(url, { max: 1 }).end({ timeout: 0 }); } catch { process.exitCode = ${DRIVER_REJECTED}; }
`;

/**
 * Whether the driver accepts the connection settings in `environment`, the
 * environment drizzle-kit will get. Throws, without values, when the check cannot run.
 */
function driverAccepts(environment) {
  let result;
  try {
    result = spawnSync(process.execPath, ["--input-type=module", "-e", driverCheck, import.meta.resolve("postgres")], {
      cwd: process.cwd(),
      env: environment,
      stdio: "ignore",
    });
  } catch {
    throw new Error("The PostgreSQL driver check could not start; run npm ci and try again");
  }
  if (result.status === 0) return true;
  if (result.status === DRIVER_REJECTED) return false;
  throw new Error("The PostgreSQL driver check could not finish; run npm ci and try again");
}

async function main() {
  const options = optionsFor(process.argv.slice(2));
  if (options.help) {
    console.log(`Usage: npm run db:migrate -- [--env-file PATH] [--show-output]

drizzle-kit's own messages can quote configuration values, so only a fixed
summary is printed. --show-output also prints them, with recognised secrets
masked; use it on a private terminal when a migration fails.`);
    return;
  }
  const inserted = [];
  const fromFile = await fileEnvironment(options.envFile, inserted);
  // parseEnvFile already gives a variable the process environment sets the value Next.js would give it.
  // This one object is what the driver check and drizzle-kit both receive.
  const environment = { ...process.env, ...fromFile };
  redact = createRedactor({ fileValues: fromFile, inserted, environment });
  // drizzle.config.ts makes the same choice. The driver's errors for settings it
  // rejects quote them, so check them first and report only the variable names.
  const url = environment.DATABASE_URL_UNPOOLED || environment.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL or DATABASE_URL_UNPOOLED is required");
  if (!driverAccepts(environment)) {
    const name = environment.DATABASE_URL_UNPOOLED ? "DATABASE_URL_UNPOOLED" : "DATABASE_URL";
    throw new Error(`The PostgreSQL driver rejects ${name} or a PG* setting`);
  }
  const cli = path.resolve("node_modules/drizzle-kit/bin.cjs");
  console.log("Applying database migrations");
  const result = runRedacted(process.execPath, [cli, "migrate"], { env: environment, show: options.showOutput }, redact);
  if (result.error || result.status !== 0) {
    const detail = options.showOutput ? "" : "; run again with --show-output to see drizzle-kit's messages";
    throw new Error(`drizzle-kit migrate exited with ${result.status ?? "an error"}${detail}`);
  }
  console.log("Database migrations applied");
}

main().catch((error) => {
  console.error(redact(`Migration failed: ${error instanceof Error ? error.message : "unknown error"}`));
  process.exitCode = 1;
});
