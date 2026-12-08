import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { loadApiEnv } from "../src/env.ts";
import type { HealthDeps } from "../src/routes/health.ts";

interface HealthBody {
  status: string;
  db: string;
  lab: string;
  autoInvestigate: boolean;
  autonomy: string;
}
interface ErrorBody {
  error: { code: string; message: string };
}

function app(overrides: Partial<HealthDeps> = {}) {
  return createApp({
    health: {
      pingDb: () => Promise.resolve(true),
      pingLab: () => Promise.resolve("ok"),
      autoInvestigate: false,
      autonomy: "suggest",
      ...overrides,
    },
  });
}

describe("GET /api/health", () => {
  it("reports ok when db and lab answer", async () => {
    const res = await request(app()).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      db: "ok",
      lab: "ok",
      autoInvestigate: false,
      autonomy: "suggest",
    });
  });

  it("is degraded (still 200) when only the lab is down", async () => {
    const res = await request(app({ pingLab: () => Promise.resolve("down") })).get("/api/health");
    expect(res.status).toBe(200);
    expect((res.body as HealthBody).status).toBe("degraded");
  });

  it("returns 503 when the db is down", async () => {
    const res = await request(app({ pingDb: () => Promise.resolve(false) })).get("/api/health");
    expect(res.status).toBe(503);
    expect((res.body as HealthBody).db).toBe("down");
  });

  it("reports the auto-investigate switch (recording refuses to start when it is on)", async () => {
    const res = await request(app({ autoInvestigate: true })).get("/api/health");
    expect((res.body as HealthBody).autoInvestigate).toBe(true);
  });
});

describe("errors", () => {
  it("returns the uniform error shape for unknown routes", async () => {
    const res = await request(app()).get("/api/nope");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: { code: "not_found", message: "No route for GET /api/nope" },
    });
  });

  it("rejects malformed JSON with the uniform shape", async () => {
    const res = await request(app())
      .post("/api/health")
      .set("content-type", "application/json")
      .send("{not json");
    expect(res.status).toBe(400);
    expect((res.body as ErrorBody).error.code).toBeTypeOf("string");
  });

  it("sets helmet security headers", async () => {
    const res = await request(app()).get("/api/health");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});

describe("env", () => {
  it("applies defaults and parses booleans", () => {
    const env = loadApiEnv({ NS_AUTO_INVESTIGATE: "true" });
    expect(env.API_PORT).toBe(4000);
    expect(env.API_HOST).toBe("127.0.0.1");
    expect(env.NS_AUTO_INVESTIGATE).toBe(true);
  });

  it("fails fast with a readable message", () => {
    expect(() => loadApiEnv({ API_PORT: "not-a-port" })).toThrow(/API_PORT/);
  });
});
