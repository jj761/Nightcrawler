import { describe, expect, it } from "vitest";
import { testDatabaseUrl } from "../src/testing.ts";

describe("testDatabaseUrl", () => {
  it("derives <db>_test from DATABASE_URL and never returns the dev database", () => {
    expect(testDatabaseUrl({ DATABASE_URL: "postgres://u:p@localhost:5433/nightshift" })).toBe(
      "postgres://u:p@localhost:5433/nightshift_test",
    );
    expect(testDatabaseUrl({})).toMatch(/\/nightshift_test$/);
    expect(testDatabaseUrl({ TEST_DATABASE_URL: "postgres://x/y_test" })).toBe("postgres://x/y_test");
  });
});
