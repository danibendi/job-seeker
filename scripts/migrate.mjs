#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseEnvFile } from "./lib/env-file.mjs";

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

async function fileEnvironment(file) {
  try { return parseEnvFile(await readFile(path.resolve(file), "utf8")); }
  catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

function isPostgresUrl(value) {
  try {
    const url = new URL(value);
    return ["postgres:", "postgresql:"].includes(url.protocol);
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
  const fromFile = await fileEnvironment(options.envFile);
  // parseEnvFile already gives a variable the process environment sets the value Next.js would give it.
  const environment = { ...process.env, ...fromFile };
  // drizzle.config.ts makes the same choice. Drizzle quotes a URL it cannot parse, so check it first.
  const url = environment.DATABASE_URL_UNPOOLED || environment.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL or DATABASE_URL_UNPOOLED is required");
  if (!isPostgresUrl(url)) {
    throw new Error(`${environment.DATABASE_URL_UNPOOLED ? "DATABASE_URL_UNPOOLED" : "DATABASE_URL"} is not a valid postgres:// or postgresql:// URL`);
  }
  const cli = path.resolve("node_modules/drizzle-kit/bin.cjs");
  let result;
  try {
    result = spawnSync(process.execPath, [cli, "migrate"], { cwd: process.cwd(), env: environment, stdio: "inherit" });
  } catch {
    // Node's message would quote the offending environment value.
    throw new Error("Drizzle migration could not start");
  }
  if (result.error || result.status !== 0) throw new Error("Drizzle migration failed");
}

main().catch((error) => {
  console.error(`Migration failed: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exitCode = 1;
});
