import postgres from "postgres";
const sql = postgres(process.env.DATABASE_URL, { max: 1 });
const q = process.argv[2];
console.log(JSON.stringify(await sql.unsafe(q), null, 1));
await sql.end();
