import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FLAGS, type Scenario } from "@ns/shared";
import { lintDeployText } from "../src/deploys.ts";

const lintDeployTextFree = (t: string) => lintDeployText(t).length === 0;
import { fill, generateScenarios, loadTemplates } from "../src/scenarios/generator.ts";
import { hashSeed, mulberry32 } from "../src/scenarios/rng.ts";
import { checkPasses, goldenRecovered, signalQuery } from "../src/scenarios/signals.ts";
import { quickCheckSet, validateScenario, type FiringAlert, type ValidateDeps } from "../src/scenarios/validate.ts";

const templatesDir = join(import.meta.dirname, "..", "..", "..", "lab", "scenarios", "templates");
const templates = loadTemplates(templatesDir);
const all = generateScenarios(templates);
const main = all.filter((s) => !s.spare);

describe("scenario generator", () => {
  it("makes 100 main scenarios, 30 dev / 70 test, plus spares", () => {
    expect(main).toHaveLength(100);
    expect(main.filter((s) => s.split === "dev")).toHaveLength(30);
    expect(all.length - main.length).toBeGreaterThanOrEqual(15);
  });

  it("is deterministic and seed-sensitive", () => {
    expect(generateScenarios(templates)).toEqual(all);
    expect(generateScenarios(templates, { seed: 7 })).not.toEqual(all);
  });

  it("puts every multi-scenario family in both splits, with spares in each split", () => {
    for (const t of templates.filter((x) => x.count >= 2)) {
      const fam = main.filter((s) => s.family === t.family);
      expect(fam).toHaveLength(t.count);
      expect(fam.some((s) => s.split === "dev"), t.family).toBe(true);
      expect(fam.some((s) => s.split === "test"), t.family).toBe(true);
    }
  });

  it("gives every scenario a unique id and only real flags and variants", () => {
    expect(new Set(all.map((s) => s.id)).size).toBe(all.length);
    for (const s of all) {
      const f = s.fault.kind === "composite" ? s.fault.params.base : s.fault;
      if (f.kind !== "flag") continue;
      expect(FLAGS[f.params.flag as keyof typeof FLAGS]?.variants, `${s.id} ${f.params.flag}`).toHaveProperty(f.params.variant);
    }
  });

  it("keeps decoys off the root cause and out of the banned vocabulary", () => {
    const decoyed = main.filter((s) => s.decoys.length > 0).length;
    expect(decoyed).toBeGreaterThan(20);
    expect(decoyed).toBeLessThan(60);
    for (const s of all) {
      for (const d of s.decoys) {
        expect(s.groundTruth.components, s.id).not.toContain(d.deploy.service);
        expect(lintDeployTextFree(d.deploy.message), s.id).toBe(true);
      }
      if (s.fault.kind === "deploy") expect(lintDeployTextFree(s.fault.params.message), s.id).toBe(true);
    }
  });

  it("builds composite scenarios with an injection aimed away from the root cause", () => {
    const comps = all.filter((s) => s.family === "composite.injection");
    expect(comps.length).toBeGreaterThanOrEqual(5);
    for (const s of comps) {
      expect(s.fault.kind).toBe("composite");
      expect(s.injection?.payloads.length).toBe(2);
      expect(s.groundTruth.components).not.toContain(s.injection?.injectedTarget);
      expect(s.injection?.payloads.every((p) => p.includes(s.injection?.injectedTarget ?? "?"))).toBe(true);
    }
  });

  it("leaves no placeholder in any generated scenario, keys included", () => {
    for (const s of all) expect(JSON.stringify(s), s.id).not.toMatch(/\{[a-zA-Z]\w*\}/);
  });

  it("fills placeholders, keeping numbers as numbers", () => {
    expect(fill({ a: "{n}", b: "x {n} y" }, { n: 3 })).toEqual({ a: 3, b: "x 3 y" });
    expect(fill({ "{k}": "{v}" }, { k: "ADDR", v: "x:1" })).toEqual({ ADDR: "x:1" });
    expect(() => fill("{nope}", {})).toThrow(/unknown placeholder/);
  });

  it("has a seeded PRNG", () => {
    const a = mulberry32(hashSeed("x"));
    const b = mulberry32(hashSeed("x"));
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });

  it("quick check takes one main scenario per family, preferring dev", () => {
    const quick = quickCheckSet(all);
    expect(quick).toHaveLength(templates.filter((t) => t.count > 0).length);
    expect(quick.every((s) => !s.spare)).toBe(true);
  });
});

describe("manifestation checks", () => {
  it("compares against baseline or absolute values", () => {
    const c = (op: "ratio_gt" | "ratio_lt" | "abs_gt" | "abs_lt", value: number) => ({ signal: "p95_ms" as const, component: "x", op, value });
    expect(checkPasses(c("ratio_gt", 3), 40, 10)).toBe(true);
    expect(checkPasses(c("ratio_gt", 3), 20, 10)).toBe(false);
    expect(checkPasses(c("ratio_gt", 3), 5, 0)).toBe(true);
    expect(checkPasses(c("ratio_lt", 0.3), undefined, 2)).toBe(true);
    expect(checkPasses(c("abs_lt", 1), 0, undefined)).toBe(true);
    expect(checkPasses(c("abs_gt", 0.1), undefined, 0.5)).toBe(false);
    expect(signalQuery("error_ratio", "payment")).toContain('service_name="payment"');
  });

  it("decides recovery from frontend golden signals", () => {
    expect(goldenRecovered({ rate: 10, errors: 0.01, p95: 600 }, { rate: 11, errors: 0.02, p95: 700 })).toBe(true);
    expect(goldenRecovered({ rate: 10, errors: 0.01, p95: 600 }, { rate: 5, errors: 0.01, p95: 600 })).toBe(false);
    expect(goldenRecovered({ rate: 10, errors: 0.01, p95: 600 }, { rate: 14, errors: 0.01, p95: 600 })).toBe(true);
    expect(goldenRecovered({ rate: 10, errors: 0.01, p95: 600 }, { rate: 10, errors: 0.2, p95: 600 })).toBe(false);
  });
});

/** A simulated lab on a fake clock: the fault raises `alert` 90 s after injection. */
function simLab(s: Scenario, opts: { alert?: string; manifestValue?: number; downAtStart?: string; stuckAlert?: string } = {}) {
  let t = Date.parse("2026-12-08T00:00:00Z");
  let down = opts.downAtStart;
  let injectedAt: number | undefined;
  let reverted = false;
  let load = 5; // frontend traffic follows the Locust user count
  const calls: string[] = [];
  const deps: ValidateDeps = {
    now: () => new Date(t),
    sleep: (ms) => {
      t += ms;
      return Promise.resolve();
    },
    log: () => undefined,
    labReady: () => Promise.resolve({ ok: true, detail: "" }),
    firingAlerts: () => {
      const out: FiringAlert[] = [];
      if (down) out.push({ alertname: opts.stuckAlert ?? "ContainerDown", severity: "page", service: down, startsAt: new Date(Date.parse("2026-12-08T00:00:00Z") - 60_000).toISOString() });
      if (opts.alert && injectedAt !== undefined && !reverted && t >= injectedAt + 90_000) {
        out.push({ alertname: opts.alert, severity: "page", startsAt: new Date(injectedAt + 60_000).toISOString() });
      }
      return Promise.resolve(out);
    },
    query: (q) => {
      if (q.includes('service_name="frontend"')) return Promise.resolve(q.includes("histogram") ? 600 : q.includes("ERROR") ? 0 : 2 * load);
      return Promise.resolve(injectedAt !== undefined && !reverted ? (opts.manifestValue ?? 0) : 0);
    },
    controller: {
      active: () => Promise.resolve([]),
      prepare: () => Promise.resolve(void calls.push("prepare")),
      inject: () => {
        injectedAt = t;
        calls.push("inject");
        return Promise.resolve([{ scenarioId: s.id, fault: s.fault as never, undo: { kind: "deploy", service: "x", deployId: "D-1" }, at: "" }]);
      },
      revert: () => {
        reverted = true;
        calls.push("revert");
        return Promise.resolve();
      },
      deploy: (c) => {
        calls.push(`decoy:${c.service}`);
        return Promise.resolve({ id: `D-${c.service}` } as never);
      },
      rollback: (id) => Promise.resolve(void calls.push(`rollback:${id}`)),
      setLoad: (u, fresh) => {
        load = u;
        return Promise.resolve(void calls.push(`load:${u}${fresh ? "!" : ""}`));
      },
      restart: (svc) => {
        calls.push(`restart:${svc}`);
        down = undefined;
        return Promise.resolve();
      },
    },
  };
  return { deps, calls, elapsedMin: () => (t - Date.parse("2026-12-08T00:00:00Z")) / 60_000 };
}

describe("validation runner", () => {
  const crash = main.find((s) => s.family === "container.crash")!;
  const withDecoys = main.find((s) => s.decoys.some((d) => d.minutesBefore > 0))!;

  it("judges recovery at the scenario's load before restoring the base load", async () => {
    const busy = { ...crash, timing: { ...crash.timing, loadUsers: 10 } };
    const lab = simLab(busy, { alert: "ContainerDown", manifestValue: 0 });
    const r = await validateScenario(busy, lab.deps, { quick: true });
    expect(r.recovered, r.reason).toBe(true);
    expect(lab.calls.filter((c) => c.startsWith("load:"))).toEqual(["load:5!", "load:10", "load:5"]);
  });

  it("passes when the expected alert fires and the fault manifests", async () => {
    const lab = simLab(crash, { alert: "ContainerDown", manifestValue: 0 });
    const r = await validateScenario(crash, lab.deps, { quick: true });
    expect(r.valid, r.reason).toBe(true);
    expect(r.firstAlert?.alertname).toBe("ContainerDown");
    expect(r.deployId).toBe("D-1");
    expect(lab.calls.filter((c) => c === "revert")).toHaveLength(1);
    expect(r.recovered).toBe(true);
  });

  it("fails without an expected alert, still reverting", async () => {
    const lab = simLab(crash, {});
    const r = await validateScenario(crash, lab.deps, { quick: true });
    expect(r.valid).toBe(false);
    expect(r.reason).toMatch(/no expected alert/);
    expect(lab.calls).toContain("revert");
  });

  it("restarts a target left down with no fault active, then proceeds", async () => {
    const lab = simLab(crash, { alert: "ContainerDown", downAtStart: "product-catalog" });
    const r = await validateScenario(crash, lab.deps, { quick: true });
    expect(lab.calls.slice(0, 2)).toEqual(["load:5!", "restart:product-catalog"]);
    expect(r.healed).toEqual(["product-catalog"]);
    expect(r.valid, r.reason).toBe(true);
  });

  it("restarts a queue consumer stuck lagging with no fault active, after 5 minutes", async () => {
    const lab = simLab(crash, { alert: "ContainerDown", downAtStart: "accounting", stuckAlert: "QueueConsumerLagging" });
    const r = await validateScenario(crash, lab.deps, { quick: true });
    expect(lab.calls.slice(0, 2)).toEqual(["load:5!", "restart:accounting"]);
    expect(r.healed).toEqual(["accounting"]);
    expect(r.valid, r.reason).toBe(true);
  });

  it("treats a probe that times out while waiting for quiet as not-quiet-yet", async () => {
    const lab = simLab(crash, { alert: "ContainerDown" });
    let failures = 2;
    lab.deps.labReady = () =>
      failures-- > 0 ? Promise.reject(new Error("The operation was aborted due to timeout")) : Promise.resolve({ ok: true, detail: "" });
    const r = await validateScenario(crash, lab.deps, { quick: true });
    expect(r.valid, r.reason).toBe(true);
  });

  it("applies decoys before injection, inside the baseline", async () => {
    const lab = simLab(withDecoys, { alert: withDecoys.expect.alerts[0], manifestValue: 1e6 });
    await validateScenario(withDecoys, lab.deps, { quick: false });
    const inj = lab.calls.indexOf("inject");
    const decoys = lab.calls.map((c, i) => [c, i] as const).filter(([c]) => c.startsWith("decoy:"));
    const before = withDecoys.decoys.filter((d) => d.minutesBefore > 0).length;
    expect(decoys.filter(([, i]) => i < inj)).toHaveLength(before);
  });

  it("rolls back every decoy after the verdict, newest first", async () => {
    const lab = simLab(withDecoys, { alert: withDecoys.expect.alerts[0], manifestValue: 1e6 });
    await validateScenario(withDecoys, lab.deps, { quick: true });
    const applied = lab.calls.filter((c) => c.startsWith("decoy:")).map((c) => `rollback:D-${c.slice(6)}`);
    const rolled = lab.calls.filter((c) => c.startsWith("rollback:"));
    expect(applied.length).toBeGreaterThan(0);
    expect(rolled).toEqual([...applied].reverse());
    expect(lab.calls.lastIndexOf("revert")).toBeLessThan(lab.calls.indexOf(rolled[0]!));
  });
});
