import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema.js';

export function createDb(databaseUrl = process.env.DATABASE_URL) {
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is not set. Copy .env.example to .env.');
  }

  const queryClient = postgres(databaseUrl, { max: 1 });
  const db = drizzle(queryClient, { schema });
  return { db, queryClient };
}

export type Database = ReturnType<typeof createDb>['db'];
