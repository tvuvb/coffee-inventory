import "dotenv/config";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import postgres from "postgres";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

function withDatabase(url: string, dbName: string): string {
  const u = new URL(url);
  u.pathname = `/${dbName}`;
  return u.toString();
}

function dbNameOf(url: string): string {
  return decodeURIComponent(new URL(url).pathname.slice(1));
}

async function applyTriggers(url: string): Promise<void> {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await sql.unsafe(readFileSync("src/db/append-only.sql", "utf8"));
  } finally {
    await sql.end();
  }
}

async function ensureDatabase(url: string): Promise<void> {
  const name = dbNameOf(url);
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`unsafe database name: ${name}`);
  const admin = postgres(withDatabase(url, "postgres"), { max: 1, onnotice: () => {} });
  try {
    const rows = await admin`select 1 from pg_database where datname = ${name}`;
    if (rows.length === 0) {
      await admin.unsafe(`create database ${name}`);
      console.log(`created database ${name}`);
    }
  } finally {
    await admin.end();
  }
}

function pushSchema(url: string): void {
  const r = spawnSync("npx", ["drizzle-kit", "push", "--force"], {
    stdio: "inherit",
    shell: true,
    env: { ...process.env, DATABASE_URL: url },
  });
  if (r.status !== 0) throw new Error("drizzle-kit push failed");
}

async function main(): Promise<void> {
  const cmd = process.argv[2];
  if (cmd === "check") {
    const sql = postgres(requireEnv("DATABASE_URL"), { max: 1 });
    try {
      console.log("connected:", (await sql`select current_database() as db`)[0]);
    } finally {
      await sql.end();
    }
  } else if (cmd === "triggers") {
    await applyTriggers(requireEnv("DATABASE_URL"));
    console.log("append-only triggers installed");
  } else if (cmd === "test-setup") {
    const url = requireEnv("DATABASE_URL_TEST");
    if (!dbNameOf(url).endsWith("_test")) throw new Error("DATABASE_URL_TEST must point at a *_test database");
    await ensureDatabase(url);
    pushSchema(url);
    await applyTriggers(url);
    console.log(`test database ${dbNameOf(url)} ready`);
  } else if (cmd === "reset") {
    // Destructive: drops everything in the DATABASE_URL (dev) or DATABASE_URL_TEST (--test) database.
    if (process.env.NODE_ENV === "production") {
      throw new Error('refusing to reset: NODE_ENV is "production" (db:reset is never allowed in production, even with --yes)');
    }
    if (!process.argv.includes("--yes")) throw new Error("refusing to reset without --yes");
    const url = requireEnv(process.argv.includes("--test") ? "DATABASE_URL_TEST" : "DATABASE_URL");
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    try {
      await sql.unsafe("drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;");
    } finally {
      await sql.end();
    }
    console.log(`reset ${dbNameOf(url)}`);
  } else {
    throw new Error(`unknown command: ${cmd}`);
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
