import request from "supertest";
import { describe, expect, it } from "vitest";
import { processWebhook, type AlertStore, type AlertStoreTx, type IncidentSummary, type NewAlertRow } from "../src/alerts/manager.ts";
import { AmWebhookPayload, endsAtOrNull, severityOf, type AmAlert } from "../src/alerts/payload.ts";
import { createApp } from "../src/app.ts";

/** In-memory store with the same semantics as the Postgres one. */
function memStore() {
  const incidents: Array<IncidentSummary & { alertNames: string[] }> = [];
  const alerts: NewAlertRow[] = [];
  const events: Array<{ incidentId: string; type: string }> = [];
  let n = 0;
  const tx: AlertStoreTx = {
    latestLiveIncident: () => Promise.resolve(incidents.at(-1)),
    alertExists: (fp, s, st) =>
      Promise.resolve(alerts.some((a) => a.fingerprint === fp && a.startsAt.getTime() === s.getTime() && a.status === st)),
    incidentOfFiring: (fp, s) =>
      Promise.resolve(
        alerts.find((a) => a.fingerprint === fp && a.startsAt.getTime() === s.getTime() && a.status === "firing")?.incidentId ??
          null,
      ),
    createIncident: ({ alertName, now }) => {
      const id = `INC-${++n}`;
      incidents.push({ id, status: "opened", openedAt: now, alertNames: [alertName] });
      return Promise.resolve(id);
    },
    addAlertName: (id, name) => {
      const i = incidents.find((x) => x.id === id);
      if (i && !i.alertNames.includes(name)) i.alertNames.push(name);
      return Promise.resolve();
    },
    insertAlert: (row) => {
      alerts.push(row);
      return Promise.resolve();
    },
    addEvent: (incidentId, type) => {
      events.push({ incidentId, type });
      return Promise.resolve();
    },
  };
  let chain: Promise<unknown> = Promise.resolve();
  const store: AlertStore = {
    transaction: <T>(fn: (t: AlertStoreTx) => Promise<T>) => {
      const run = chain.then(() => fn(tx));
      chain = run.catch(() => undefined);
      return run;
    },
  };
  return { store, incidents, alerts, events };
}

const T0 = new Date("2026-12-07T10:00:00Z");
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

function alert(name: string, severity: string, over: Partial<AmAlert> = {}): AmAlert {
  return {
    status: "firing",
    labels: { alertname: name, severity, service: "cart" },
    annotations: { summary: `${name} on cart` },
    startsAt: T0.toISOString(),
    endsAt: "0001-01-01T00:00:00Z",
    generatorURL: "http://prometheus:9090/graph",
    fingerprint: `fp-${name}`,
    ...over,
  };
}

function payload(alerts: AmAlert[]): AmWebhookPayload {
  return AmWebhookPayload.parse({
    version: "4",
    groupKey: "{}:{alertname}",
    status: alerts.some((a) => a.status === "firing") ? "firing" : "resolved",
    receiver: "nightshift",
    alerts,
  });
}

describe("payload helpers", () => {
  it("treats Alertmanager's zero time as no end and only `page` as paging", () => {
    expect(endsAtOrNull("0001-01-01T00:00:00Z")).toBeNull();
    expect(endsAtOrNull("2026-12-07T10:05:00Z")?.toISOString()).toBe("2026-12-07T10:05:00.000Z");
    expect(severityOf({ severity: "page" })).toBe("page");
    expect(severityOf({ severity: "critical" })).toBe("warn");
    expect(severityOf({})).toBe("warn");
  });

  it("rejects payloads without alertname or of another version", () => {
    expect(AmWebhookPayload.safeParse({ version: "3", groupKey: "", status: "firing", receiver: "x", alerts: [] }).success).toBe(false);
    const bad = { ...alert("X", "page"), labels: { severity: "page" } };
    expect(AmWebhookPayload.safeParse({ version: "4", groupKey: "", status: "firing", receiver: "x", alerts: [bad] }).success).toBe(false);
  });
});

describe("incident manager", () => {
  it("opens one incident for a page alert and attaches the storm that follows", async () => {
    const m = memStore();
    const r1 = await processWebhook(m.store, payload([alert("ContainerDown", "page")]), { config: "NS-full", now: at(0) });
    expect(r1.opened).toEqual(["INC-1"]);
    const r2 = await processWebhook(
      m.store,
      payload([alert("FrontendErrorRateHigh", "page"), alert("ContainerCpuSaturated", "warn")]),
      { config: "NS-full", now: at(2) },
    );
    expect(r2.opened).toEqual([]);
    expect(r2.attached).toEqual(["INC-1"]);
    expect(m.incidents).toHaveLength(1);
    expect(m.incidents[0]?.alertNames).toEqual(["ContainerDown", "FrontendErrorRateHigh", "ContainerCpuSaturated"]);
    expect(m.alerts.every((a) => a.incidentId === "INC-1")).toBe(true);
    expect(m.events.map((e) => e.type)).toEqual(["incident_opened", "alert_firing", "alert_firing", "alert_firing"]);
  });

  it("never opens an incident for warn alerts; stores them unattached when nothing is active", async () => {
    const m = memStore();
    const r = await processWebhook(m.store, payload([alert("TrafficSurge", "warn")]), { config: "NS-full", now: at(0) });
    expect(r).toMatchObject({ stored: 1, opened: [], attached: [] });
    expect(m.alerts[0]?.incidentId).toBeNull();
  });

  it("is idempotent for re-sent notifications", async () => {
    const m = memStore();
    const p = payload([alert("ContainerDown", "page")]);
    await processWebhook(m.store, p, { config: "NS-full", now: at(0) });
    const again = await processWebhook(m.store, p, { config: "NS-full", now: at(1) });
    expect(again).toMatchObject({ stored: 0, duplicates: 1, opened: [] });
    expect(m.alerts).toHaveLength(1);
  });

  it("files a resolved alert under its firing alert's incident", async () => {
    const m = memStore();
    await processWebhook(m.store, payload([alert("ContainerDown", "page")]), { config: "NS-full", now: at(0) });
    await processWebhook(
      m.store,
      payload([alert("ContainerDown", "page", { status: "resolved", endsAt: at(3).toISOString() })]),
      { config: "NS-full", now: at(3) },
    );
    expect(m.alerts.map((a) => [a.status, a.incidentId])).toEqual([
      ["firing", "INC-1"],
      ["resolved", "INC-1"],
    ]);
    expect(m.alerts[1]?.endsAt?.toISOString()).toBe(at(3).toISOString());
  });

  it("opens a new incident once the previous one is terminal and older than 10 minutes", async () => {
    const m = memStore();
    await processWebhook(m.store, payload([alert("ContainerDown", "page")]), { config: "NS-full", now: at(0) });
    m.incidents[0]!.status = "resolved";
    const within = await processWebhook(
      m.store,
      payload([alert("ServiceErrorRateHigh", "page", { startsAt: at(5).toISOString(), fingerprint: "fp-2" })]),
      { config: "NS-full", now: at(5) },
    );
    expect(within.attached).toEqual(["INC-1"]);
    const later = await processWebhook(
      m.store,
      payload([alert("ServiceErrorRateHigh", "page", { startsAt: at(20).toISOString(), fingerprint: "fp-3" })]),
      { config: "NS-full", now: at(20) },
    );
    expect(later.opened).toEqual(["INC-2"]);
  });

  it("stops attaching to an idle `opened` incident after 10 minutes", async () => {
    const m = memStore();
    await processWebhook(m.store, payload([alert("ContainerDown", "page")]), { config: "NS-full", now: at(0) });
    const warn = await processWebhook(
      m.store,
      payload([alert("TrafficSurge", "warn", { startsAt: at(12).toISOString(), fingerprint: "fp-w" })]),
      { config: "NS-full", now: at(12) },
    );
    expect(m.alerts.at(-1)?.incidentId).toBeNull();
    expect(warn.attached).toEqual([]);
    const page = await processWebhook(
      m.store,
      payload([alert("ContainerDown", "page", { startsAt: at(12).toISOString(), fingerprint: "fp-p" })]),
      { config: "NS-full", now: at(12) },
    );
    expect(page.opened).toEqual(["INC-2"]);
  });

  it("keeps attaching to an incident that is still being worked on, however old", async () => {
    const m = memStore();
    await processWebhook(m.store, payload([alert("ContainerDown", "page")]), { config: "NS-full", now: at(0) });
    m.incidents[0]!.status = "remediation_pending";
    const r = await processWebhook(
      m.store,
      payload([alert("CheckoutThroughputDrop", "page", { startsAt: at(90).toISOString(), fingerprint: "fp-x" })]),
      { config: "NS-full", now: at(90) },
    );
    expect(r.attached).toEqual(["INC-1"]);
  });

  it("serializes concurrent webhook calls so a storm opens one incident", async () => {
    const m = memStore();
    const results = await Promise.all(
      ["A", "B", "C"].map((n) => processWebhook(m.store, payload([alert(n, "page")]), { config: "NS-full", now: at(0) })),
    );
    expect(results.flatMap((r) => r.opened)).toEqual(["INC-1"]);
  });
});

describe("POST /api/alerts/webhook", () => {
  const health = {
    pingDb: () => Promise.resolve(true),
    pingLab: () => Promise.resolve("down" as const),
    autoInvestigate: false,
    autonomy: "suggest" as const,
  };
  const TOKEN = "hook-token";

  function app(autoInvestigate = false, opened: string[] = []) {
    const m = memStore();
    return {
      m,
      app: createApp({
        health,
        alerts: {
          store: m.store,
          webhookToken: TOKEN,
          config: "NS-full",
          autoInvestigate,
          onIncidentOpened: (id) => opened.push(id),
          now: () => at(0),
        },
      }),
    };
  }

  it("requires the bearer token", async () => {
    const { app: a } = app();
    const body = payload([alert("ContainerDown", "page")]);
    expect((await request(a).post("/api/alerts/webhook").send(body)).status).toBe(401);
    expect((await request(a).post("/api/alerts/webhook").set("authorization", "Bearer nope").send(body)).status).toBe(401);
    const ok = await request(a).post("/api/alerts/webhook").set("authorization", `Bearer ${TOKEN}`).send(body);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ stored: 1, opened: ["INC-1"], autoInvestigate: false });
  });

  it("rejects malformed payloads with 400", async () => {
    const { app: a } = app();
    const r = await request(a).post("/api/alerts/webhook").set("authorization", `Bearer ${TOKEN}`).send({ version: "4" });
    expect(r.status).toBe(400);
    expect((r.body as { error: { code: string } }).error.code).toBe("bad_payload");
  });

  it("starts nothing unless NS_AUTO_INVESTIGATE is on", async () => {
    const opened: string[] = [];
    const off = app(false, opened);
    await request(off.app).post("/api/alerts/webhook").set("authorization", `Bearer ${TOKEN}`).send(payload([alert("A", "page")]));
    expect(opened).toEqual([]);
    const on = app(true, opened);
    await request(on.app).post("/api/alerts/webhook").set("authorization", `Bearer ${TOKEN}`).send(payload([alert("A", "page")]));
    expect(opened).toEqual(["INC-1"]);
  });
});
