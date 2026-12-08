import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.ts";

export type Db = PostgresJsDatabase<typeof schema>;

export interface DbHandle {
  db: Db;
  /** Raw postgres.js client, for health checks and shutdown. */
  sql: postgres.Sql;
  close(): Promise<void>;
}

export const DEFAULT_DATABASE_URL = "postgres://nightshift:nightshift@localhost:5433/nightshift";

export function createDb(url: string = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL): DbHandle {
  const sql = postgres(url, { max: 10, onnotice: () => {} });
  const db = drizzle(sql, { schema, casing: "snake_case" });
  return { db, sql, close: () => sql.end({ timeout: 5 }) };
}

/** True if the database answers `select 1` within the timeout. */
export async function pingDb(handle: DbHandle, timeoutMs = 2000): Promise<boolean> {
  const timeout = new Promise<false>((resolve) => setTimeout(() => resolve(false), timeoutMs));
  const ping = handle.sql`select 1 as ok`.then(() => true as const).catch(() => false as const);
  return Promise.race([ping, timeout]);
}
