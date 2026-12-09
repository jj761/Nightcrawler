import request from "supertest";
import { describe, expect, it } from "vitest";
import { DeployError, type DeployRecord } from "@ns/lab";
import { Scenario } from "@ns/shared";
import { createControllerApp, type ControllerDeps } from "../src/app.ts";

const TOKEN = "t0ken-for-tests";

const scenarioFixture = Scenario.parse({
  id: "S-X-01",
  family: "container.hang",
  split: "dev",
  seed: 1,
  description: "cart hangs",
  fault: { kind: "container", params: { action: "hang", service: "cart" } },
  groundTruth: { components: ["cart"], categories: ["dependency_hang"], mechanism: "cart is frozen", remediations: [{ action: "restart_service", target: "cart" }] },
  expect: { alerts: ["ServiceErrorRateHigh"], withinSec: 300 },
  manifest: [{ signal: "request_rate", component: "cart", op: "ratio_lt", value: 0.3 }],
  timing: { baselineMin: 10, observeAfterAlertSec: 300, cooldownMin: 5 },
});
const REC: DeployRecord = {
  id: "D-01JZ0000000000000000000000",
  service: "currency",
  version: "1.2.4",
  at: "2026-12-07T10:00:00.000Z",
  author: "Priya Raman",
  message: "Update CURRENCY_ADDR for currency",
  diff: "--- a\n+++ b\n",
  kind: "config",
  previousVersionRef: "1.2.3",
};

function deps(over: Partial<ControllerDeps> = {}): ControllerDeps {
  return {
    token: TOKEN,
    targets: ["currency", "cart"],
    registry: {
      deploy: () => Promise.resolve(REC),
      rollback: (id) => Promise.resolve({ ...REC, id: "D-01JZ0000000000000000000001", rollbackOf: id }),
      list: () => [REC],
      get: (id) => (id === REC.id ? REC : undefined),
      version: () => "1.2.4",
    },
    events: () => [
      { at: "2026-12-07T10:00:00.000Z", timeNano: "1", containerId: "x", service: "cart", role: "target", action: "pause" },
      { at: "2026-12-07T10:00:01.000Z", timeNano: "2", containerId: "x", service: "cart", role: "target", action: "die", exitCode: 137 },
    ],
    config: (service, version) => Promise.resolve({ service, version, image: "img", env: { A: "1" }, limits: {} }),
    containers: () => Promise.resolve([{ service: "cart", state: "running", restarts: 0, limits: {} }]),
    restart: () => Promise.resolve(),
    health: () => Promise.resolve({ docker: "ok", containers: { total: 30, running: 30 } }),
    faults: {
      active: () => [],
      inject: (scenarioId, fault) => Promise.resolve([{ scenarioId, fault: fault.kind === "composite" ? fault.params.base : fault, undo: { kind: "container.hang", service: "cart" }, at: "2026-12-08T00:00:00Z" }]),
      revertAll: () => Promise.resolve({ reverted: [], failed: [] }),
      prepare: () => Promise.resolve(),
    },
    scenario: (id) => (id === "S-X-01" ? scenarioFixture : undefined),
    setLoad: () => Promise.resolve(),
    ...over,
  };
}

const auth = { "x-ns-lab-token": TOKEN };

interface Body {
  events?: unknown;
  id?: string;
  error?: { code: string; message: string };
}
const body = (r: { body: unknown }) => r.body as Body;

describe("lab controller", () => {
  it("serves /health without a token", async () => {
    const r = await request(createControllerApp(deps())).get("/health");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "ok", docker: "ok" });
  });

  it("rejects requests without the right token", async () => {
    const app = createControllerApp(deps());
    expect((await request(app).get("/deploys")).status).toBe(401);
    expect((await request(app).get("/deploys").set("x-ns-lab-token", "nope")).status).toBe(401);
    expect((await request(app).get("/deploys").set(auth)).status).toBe(200);
  });

  it("filters events through the §6.6 rules", async () => {
    const r = await request(createControllerApp(deps())).get("/events?service=cart").set(auth);
    expect(body(r).events).toEqual([{ at: "2026-12-07T10:00:01.000Z", service: "cart", action: "die", exitCode: 137 }]);
  });

  it("validates query dates and deploy bodies", async () => {
    const app = createControllerApp(deps());
    expect((await request(app).get("/events?from=yesterday").set(auth)).status).toBe(400);
    const bad = await request(app).post("/deploys").set(auth).send({ kind: "config", service: "cart", env: {} });
    expect(bad.status).toBe(400);
    expect(body(bad).error?.code).toBe("bad_request");
    const ok = await request(app).post("/deploys").set(auth).send({ kind: "config", service: "currency", env: { A: "1" } });
    expect(ok.status).toBe(201);
    expect(body(ok).id).toBe(REC.id);
  });

  it("maps registry errors to HTTP statuses", async () => {
    const app = createControllerApp(
      deps({
        registry: {
          ...deps().registry,
          rollback: () => Promise.reject(new DeployError("not_latest", "not the latest")),
        },
      }),
    );
    const r = await request(app).post("/actions/rollback").set(auth).send({ deployId: REC.id });
    expect(r.status).toBe(409);
    expect(body(r).error?.code).toBe("not_latest");
  });

  it("only restarts or configures known targets", async () => {
    const app = createControllerApp(deps());
    expect((await request(app).post("/actions/restart").set(auth).send({ service: "flagd" })).status).toBe(404);
    expect((await request(app).post("/actions/restart").set(auth).send({ service: "cart" })).status).toBe(200);
    expect((await request(app).get("/config/prometheus").set(auth)).status).toBe(404);
    const cfg = await request(app).get("/config/cart").set(auth);
    expect(cfg.body).toMatchObject({ service: "cart", version: "1.2.4" });
  });

  it("returns 501 for scenario routes until M2 and JSON 404 elsewhere", async () => {
    const app = createControllerApp(deps());
    expect((await request(app).post("/scenarios/x/inject").set(auth)).status).toBe(404);
    expect((await request(app).post("/scenarios/S-X-01/inject").set(auth)).status).toBe(201);
    expect((await request(app).post("/scenarios/S-X-01/revert").set(auth)).status).toBe(409);
    expect((await request(app).post("/load").set(auth).send({ users: 0 })).status).toBe(400);
    expect((await request(app).post("/load").set(auth).send({ users: 20 })).status).toBe(200);
    const r = await request(app).get("/nope").set(auth);
    expect(r.status).toBe(404);
    expect(body(r).error?.code).toBe("not_found");
  });

  it("injects and reverts faults, validating the fault body", async () => {
    const app = createControllerApp(deps());
    const ok = await request(app)
      .post("/faults/inject")
      .set(auth)
      .send({ scenarioId: "adhoc-1", fault: { kind: "container", params: { action: "hang", service: "cart" } } });
    expect(ok.status).toBe(201);
    const bad = await request(app).post("/faults/inject").set(auth).send({ scenarioId: "adhoc-1", fault: { kind: "meteor" } });
    expect(bad.status).toBe(400);
    expect((await request(app).post("/faults/revert").set(auth)).status).toBe(200);
    expect((await request(app).get("/faults/active")).status).toBe(401);
  });
});
