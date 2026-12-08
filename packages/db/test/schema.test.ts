import { getTableName } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import * as schema from "../src/schema.ts";

describe("@ns/db schema", () => {
  it("defines every planned table", () => {
    const names = Object.values(schema)
      .map((t) => getTableName(t))
      .sort();
    expect(names).toEqual(
      [
        "alerts",
        "audit_log",
        "bench_results",
        "bench_runs",
        "boards",
        "events",
        "findings",
        "incident_memory",
        "incidents",
        "labels",
        "ledger",
        "llm_calls",
        "proposals",
        "reports",
      ].sort(),
    );
  });
});
