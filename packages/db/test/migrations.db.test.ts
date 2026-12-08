/**
 * Needs Postgres (`pnpm infra:up`). Runs in `pnpm test:db` and in CI, not in `pnpm check`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type DbHandle } from "../src/client.ts";
import { prepareTestDatabase } from "../src/testing.ts";
import { auditLog } from "../src/schema.ts";

let handle: DbHandle;

beforeAll(async () => {
  handle = createDb(await prepareTestDatabase());
});
afterAll(async () => {
  await handle.close();
});

describe("migrations", () => {
  it("installs pgvector", async () => {
    const rows = await handle.sql`select extname from pg_extension where extname = 'vector'`;
    expect(rows).toHaveLength(1);
  });

  it("makes audit_log append-only", async () => {
    const [row] = await handle.db
      .insert(auditLog)
      .values({ actor: "test", action: "noop", target: "none", decision: "allowed" })
      .returning();
    expect(row?.id).toBeGreaterThan(0);
    await expect(
      handle.sql`update audit_log set actor = 'x' where id = ${row!.id}`,
    ).rejects.toThrow(/append-only/);
    await expect(handle.sql`delete from audit_log where id = ${row!.id}`).rejects.toThrow(
      /append-only/,
    );
  });
});
