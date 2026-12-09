import "dotenv/config";
import { readFileSync } from "node:fs";
import postgres from "postgres";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const sql = postgres(url, { max: 1 });

async function main(): Promise<void> {
  const cmd = process.argv[2];
  if (cmd === "check") {
    const rows = await sql`select current_database() as db, version() as v`;
    console.log("connected:", rows[0]);
  } else if (cmd === "triggers") {
    await sql.unsafe(readFileSync("src/db/append-only.sql", "utf8"));
    console.log("append-only triggers installed");
  } else {
    throw new Error(`unknown command: ${cmd}`);
  }
}

main().finally(() => sql.end());
