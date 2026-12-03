import postgres from "postgres";
const sql = postgres("postgres://postgres@127.0.0.1:54432/postgres", { max: 1 });
for (const name of process.argv.slice(2)) { await sql.unsafe(`drop database if exists ${name} with (force)`); await sql.unsafe(`create database ${name}`); }
await sql.end(); console.log("recreated", process.argv.slice(2));
