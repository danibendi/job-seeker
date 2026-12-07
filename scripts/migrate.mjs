#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseEnvFile } from "./lib/env-file.mjs";
import { createRedactor, runRedacted } from "./lib/redact.mjs";

// Until the env file is read there is nothing to mask.
let redact = (text) => String(text);

function optionsFor(argv) {
  const options = { envFile: ".env.local" };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--env-file") options.envFile = argv[++index] ?? "";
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
// connection string and the PG* settings it reads from its environment and
// connects to nothing. Exits 0 when the driver accepts them; prints nothing.
const driverCheck = `
const { default: postgres } = await import(process.argv[1]);
try { await postgres(process.argv[2], { max: 1 }).end({ timeout: 0 }); } catch { process.exitCode = 1; }
`;

/** Whether the driver accepts `url` in `environment`, the environment drizzle-kit will get. */
function driverAccepts(url, environment) {
  try {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", driverCheck, import.meta.resolve("postgres"), url], {
      cwd: process.cwd(),
      env: environment,
      stdio: "ignore",
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

async function main() {
  const options = optionsFor(process.argv.slice(2));
  if (options.help) {
    console.log("Usage: npm run db:migrate -- [--env-file PATH]");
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
  if (!driverAccepts(url, environment)) {
    const name = environment.DATABASE_URL_UNPOOLED ? "DATABASE_URL_UNPOOLED" : "DATABASE_URL";
    throw new Error(`The PostgreSQL driver rejects ${name} or a PG* setting`);
  }
  const cli = path.resolve("node_modules/drizzle-kit/bin.cjs");
  const result = runRedacted(process.execPath, [cli, "migrate"], { env: environment }, redact);
  if (result.error || result.status !== 0) throw new Error("Drizzle migration failed");
}

main().catch((error) => {
  console.error(redact(`Migration failed: ${error instanceof Error ? error.message : "unknown error"}`));
  process.exitCode = 1;
});
