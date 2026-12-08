/**
 * Test-database helpers. `*.db.test.ts` files never touch the dev database:
 * they run against `<dev database>_test` (or TEST_DATABASE_URL), created and
 * migrated on first use.
 */
import postgres from "postgres";
import { DEFAULT_DATABASE_URL } from "./client.ts";
import { runMigrations } from "./migrate.ts";

export function testDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TEST_DATABASE_URL) return env.TEST_DATABASE_URL;
  const u = new URL(env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
  u.pathname = `${u.pathname.replace(/^\//, "") || "nightshift"}_test`;
  return u.toString();
}

/** Create the test database if needed, migrate it, and return its URL. */
export async function prepareTestDatabase(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const url = testDatabaseUrl(env);
  const name = new URL(url).pathname.replace(/^\//, "");
  if (!/^[a-z0-9_]+$/.test(name) || !name.endsWith("_test")) throw new Error(`refusing to use ${name} as a test database`);
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const sql = postgres(admin.toString(), { max: 1, onnotice: () => {} });
  try {
    const rows = await sql`select 1 from pg_database where datname = ${name}`;
    if (rows.length === 0) await sql.unsafe(`create database "${name}"`);
  } finally {
    await sql.end({ timeout: 5 });
  }
  await runMigrations(url);
  return url;
}
