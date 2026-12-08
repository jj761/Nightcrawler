/** Needs Postgres (`pnpm infra:up`); runs in `pnpm test:db`. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { alerts, createDb, events, incidents, type DbHandle } from "@ns/db";
import { prepareTestDatabase } from "@ns/db/testing";
import { processWebhook } from "../src/alerts/manager.ts";
import { AmWebhookPayload } from "../src/alerts/payload.ts";
import { pgAlertStore } from "../src/alerts/store.ts";

let h: DbHandle;
beforeAll(async () => {
  h = createDb(await prepareTestDatabase());
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.sql`truncate events, alerts, incidents cascade`;
});

const T0 = "2026-12-07T10:00:00Z";
const body = (name: string, severity: string, extra: Record<string, unknown> = {}) =>
  AmWebhookPayload.parse({
    version: "4",
    groupKey: `{}:{alertname="${name}"}`,
    status: "firing",
    receiver: "nightshift",
    alerts: [
      {
        status: "firing",
        labels: { alertname: name, severity, service: "cart" },
        annotations: {},
        startsAt: T0,
        endsAt: "0001-01-01T00:00:00Z",
        fingerprint: `fp-${name}`,
        ...extra,
      },
    ],
  });

describe("pgAlertStore", () => {
  it("opens one incident under concurrent webhook calls and stores every alert once", async () => {
    const store = pgAlertStore(h.db);
    const now = new Date(T0);
    const results = await Promise.all(
      ["ContainerDown", "ContainerRestarting", "FrontendErrorRateHigh"].map((n) =>
        processWebhook(store, body(n, "page"), { config: "NS-full", now }),
      ),
    );
    expect(results.flatMap((r) => r.opened)).toHaveLength(1);
    const inc = await h.db.select().from(incidents);
    expect(inc).toHaveLength(1);
    expect(inc[0]?.alertNames.sort()).toEqual(["ContainerDown", "ContainerRestarting", "FrontendErrorRateHigh"]);
    expect(inc[0]).toMatchObject({ mode: "live", status: "opened", config: "NS-full" });
    const rows = await h.db.select().from(alerts);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.incidentId))).toEqual(new Set([inc[0]?.id]));
    expect((await h.db.select().from(events)).length).toBe(4);

    const again = await processWebhook(store, body("ContainerDown", "page"), { config: "NS-full", now });
    expect(again.duplicates).toBe(1);
    expect(await h.db.select().from(alerts)).toHaveLength(3);
  });

  it("stores warn alerts without an incident", async () => {
    const r = await processWebhook(pgAlertStore(h.db), body("TrafficSurge", "warn"), { config: "NS-full", now: new Date(T0) });
    expect(r.opened).toEqual([]);
    const [row] = await h.db.select().from(alerts);
    expect(row).toMatchObject({ name: "TrafficSurge", severity: "warn", incidentId: null, endsAt: null });
  });
});
