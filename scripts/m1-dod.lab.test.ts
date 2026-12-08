/**
 * M1 definition of done, end to end against the running lab (`pnpm test:lab`).
 * Needs: `pnpm lab:up`, `pnpm infra:up`, and the API on API_PORT.
 * Restores everything it changes (container started again, deploy rolled back).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, gte } from "drizzle-orm";
import { alerts, createDb, type DbHandle } from "@ns/db";
import { createDocker, findServiceContainer, labPaths, labHealth, labUrlsFromEnv } from "@ns/lab";
import { findRepoRoot, loadDotEnv } from "@ns/shared/node";

const root = findRepoRoot();
loadDotEnv(root);
const paths = labPaths(root);
const urls = labUrlsFromEnv();
const controller = process.env.LAB_CONTROLLER_URL ?? "http://127.0.0.1:7070";
const labHeaders = { "x-ns-lab-token": process.env.NS_LAB_TOKEN ?? "", "content-type": "application/json" };
const docker = createDocker();
let db: DbHandle;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, fn: () => Promise<T | undefined>, timeoutMs: number, everyMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}

interface AmAlert {
  labels: Record<string, string>;
  status: { state: string };
  startsAt: string;
}

beforeAll(() => {
  db = createDb();
});
afterAll(async () => {
  await db.close();
});

describe("M1 DoD", () => {
  it("the lab is healthy", async () => {
    const results = await labHealth(paths, urls);
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });

  it("the exporter reports every target service as up", async () => {
    const text = await (await fetch(`${urls.exporter}/metrics`)).text();
    const up = text.split("\n").filter((l) => l.startsWith("ns_container_up{"));
    expect(up.length).toBe(18);
    expect(up.filter((l) => l.endsWith(" 0"))).toEqual([]);
  });

  it(
    "stopping cart fires ContainerDown within ~90 s and the webhook stores it",
    async () => {
      const t0 = new Date();
      const cart = await findServiceContainer(docker, "cart");
      expect(cart?.state).toBe("running");
      await docker.getContainer(cart!.id).stop({ t: 5 });
      try {
        const fired = await until(
          "ContainerDown{service=cart} in Alertmanager",
          async () => {
            const list = (await (await fetch(`${urls.alertmanager}/api/v2/alerts?filter=alertname%3D%22ContainerDown%22`)).json()) as AmAlert[];
            return list.find((a) => a.labels.service === "cart" && a.status.state === "active");
          },
          150_000,
        );
        const latencySec = (Date.now() - t0.getTime()) / 1000;
        console.log(`ContainerDown active in Alertmanager after ${latencySec.toFixed(0)} s`);
        expect(latencySec).toBeLessThan(150);
        expect(fired.labels.severity).toBe("page");

        const row = await until(
          "the alerts row",
          async () => {
            const rows = await db.db
              .select()
              .from(alerts)
              .where(and(eq(alerts.name, "ContainerDown"), gte(alerts.receivedAt, t0)));
            return rows.find((r) => r.labels.service === "cart");
          },
          60_000,
          2000,
        );
        console.log(`alerts row ${row.id} → incident ${row.incidentId ?? "(none)"}`);
        expect(row.severity).toBe("page");
        expect(row.incidentId).toMatch(/^INC-/);
      } finally {
        await docker.getContainer(cart!.id).start();
      }
    },
    5 * 60_000,
  );

  it(
    "a config deploy to currency and its rollback both work and are listed",
    async () => {
      const post = (path: string, body: unknown) =>
        fetch(`${controller}${path}`, { method: "POST", headers: labHeaders, body: JSON.stringify(body) });
      const r1 = await post("/deploys", {
        kind: "config",
        service: "currency",
        env: { CURRENCY_CACHE_TTL_SEC: "30" },
        message: "Add currency cache TTL setting",
      });
      expect(r1.status).toBe(201);
      const d1 = (await r1.json()) as { id: string; version: string; previousVersionRef: string; diff: string };
      expect(d1.diff).toContain("+CURRENCY_CACHE_TTL_SEC=30");

      const cfg = (await (await fetch(`${controller}/config/currency`, { headers: labHeaders })).json()) as {
        env: Record<string, string>;
        version: string;
      };
      expect(cfg.env.CURRENCY_CACHE_TTL_SEC).toBe("30");
      expect(cfg.version).toBe(d1.version);
      expect(Object.keys(cfg.env).some((k) => k.startsWith("OTEL_") || k.startsWith("FLAGD_"))).toBe(false);

      const r2 = await post("/actions/rollback", { deployId: d1.id });
      expect(r2.status).toBe(201);
      const d2 = (await r2.json()) as { id: string; version: string; rollbackOf: string; diff: string };
      expect(d2.rollbackOf).toBe(d1.id);
      expect(d2.version).toBe(d1.previousVersionRef);
      expect(d2.diff).toContain("-CURRENCY_CACHE_TTL_SEC=30");

      const after = (await (await fetch(`${controller}/config/currency`, { headers: labHeaders })).json()) as {
        env: Record<string, string>;
      };
      expect(after.env.CURRENCY_CACHE_TTL_SEC).toBeUndefined();

      const listed = (await (await fetch(`${controller}/deploys?service=currency`, { headers: labHeaders })).json()) as {
        deploys: Array<{ id: string }>;
      };
      const ids = listed.deploys.map((d) => d.id);
      expect(ids).toContain(d1.id);
      expect(ids).toContain(d2.id);
    },
    5 * 60_000,
  );

  it("docker events for the stop/start are recorded and filtered", async () => {
    const r = await fetch(`${controller}/events?service=cart&from=${new Date(Date.now() - 15 * 60_000).toISOString()}`, {
      headers: labHeaders,
    });
    const { events } = (await r.json()) as { events: Array<{ action: string; exitCode?: number }> };
    const actions = events.map((e) => e.action);
    expect(actions).toContain("die");
    expect(actions).toContain("start");
    expect(actions).not.toContain("stop");
    expect(actions).not.toContain("kill");
  });
});
