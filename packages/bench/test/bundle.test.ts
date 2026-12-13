/**
 * Bundle IO, verify, audit and the replay backends, over a bundle built from
 * the mini fixture (no Docker).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Backends, Trace } from "@ns/shared";
import { fixtureBackends, scrubBackends } from "@ns/tools";
import { checksumMismatches, readBundleData, readManifest, writeBundle, type BundleData } from "../src/bundle/io.ts";
import { verifyBundle } from "../src/bundle/verify.ts";
import { rescrubBundle } from "../src/bundle/rescrub.ts";
import { auditBundle, findLeaks, mechanismShingles } from "../src/bundle/audit.ts";
import { BUNDLE_SCHEMA_VERSION } from "../src/bundle/manifest.ts";
import { replayBackends, replayMetrics, type ReplayWindow } from "../src/replay/backends.ts";
import { readGroundTruth } from "../src/scorer/ground-truth.ts";

const MIN = 60_000;
const GT = {
  components: ["ad"],
  categories: ["cpu_saturation"],
  mechanism: "The ad service burns its whole CPU allowance in a tight loop while serving ads.",
  remediations: [{ action: "restart_service", target: "ad" }],
};

async function fromFixture(b: Backends): Promise<{ data: BundleData; w: ReplayWindow }> {
  const now = b.clock.now();
  const from = b.visibleFrom();
  const traces = new Map<string, Trace>();
  for (const svc of await b.traces.services()) for (const t of await b.traces.find({ service: svc, start: from, end: now, limit: 1000 })) traces.set(t.traceId, t);
  const containers = await b.containers.list();
  const configs = (await Promise.all(containers.map((c) => b.configs.get(c.service)))).filter((c) => c !== undefined);
  return {
    w: { visibleFrom: from, investigationNow: now },
    data: {
      alerts: await b.alerts.list(from, now),
      traces: [...traces.values()],
      logs: await b.logs.scan({ start: from, end: now, limit: 100_000 }),
      events: await b.events.list(from, now),
      deploys: await b.deploys.list(from, now),
      configs,
      containers,
      topology: [{ from: "frontend", to: "ad", source: "traces" }],
    },
  };
}

let root: string;
let dir: string;
let data: BundleData;
let w: ReplayWindow;

beforeAll(async () => {
  ({ data, w } = await fromFixture(scrubBackends(fixtureBackends("fixtures/bundles/mini"))));
  root = mkdtempSync(join(tmpdir(), "ns-bundle-"));
  dir = join(root, "bundles", "S-FLAG-ADCPU-01__t1");
  mkdirSync(join(root, "campaigns", "t1", "prom"), { recursive: true });
  const firstAlert = data.alerts[0];
  writeBundle(
    dir,
    {
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      bundleId: "S-FLAG-ADCPU-01__t1",
      scenarioId: "S-FLAG-ADCPU-01",
      split: "dev",
      campaign: "t1",
      demo: { tag: "3.1.0", sha: "abc" },
      recordedAt: new Date(w.investigationNow + 5 * MIN).toISOString(),
      times: {
        visibleFrom: new Date(w.visibleFrom).toISOString(),
        injectedAt: new Date(w.investigationNow - 6 * MIN).toISOString(),
        alertFiredAt: new Date(w.investigationNow - MIN).toISOString(),
        investigationNow: new Date(w.investigationNow).toISOString(),
      },
      firstAlert: { alertname: firstAlert?.name ?? "none" },
      prom: { snapshotDir: "prom" },
    },
    data,
    GT,
  );
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("bundle io", () => {
  it("round-trips the data and records counts and checksums", () => {
    const m = readManifest(dir);
    expect(readBundleData(dir)).toEqual(JSON.parse(JSON.stringify(data)));
    expect(m.counts.traces).toBe(data.traces.length);
    expect(checksumMismatches(dir, m)).toEqual([]);
    expect(readGroundTruth(dir).components).toEqual(["ad"]);
  });

  it("detects a tampered file", () => {
    const copy = join(root, "bundles", "tampered");
    writeBundle(copy, { ...readManifest(dir), bundleId: "tampered" }, data, GT);
    const f = join(copy, "logs.jsonl");
    writeFileSync(f, readFileSync(f, "utf8").replace(/.$/s, " \n"));
    expect(checksumMismatches(copy, readManifest(copy))).toEqual(["logs.jsonl"]);
    expect(verifyBundle(copy, join(root, "campaigns")).problems.join()).toMatch(/checksum/);
  });

  it("rescrub drops lines a tightened rule hides and keeps checksums valid", () => {
    const copy = join(root, "bundles", "rescrub");
    const deploys = [{ id: "D-9", service: "frontend", version: "2", previousVersion: "1", t: data.deploys[0]?.t ?? 0, author: "x", kind: "config" as const, message: "m", diff: " P=http://h/otlp-http/v1\n-R=a:1\n+R=a:2" }];
    writeBundle(copy, { ...readManifest(dir), bundleId: "rescrub" }, { ...data, deploys }, GT);
    expect(rescrubBundle(copy)).toEqual(["deploys.json"]);
    expect(readBundleData(copy).deploys[0]?.diff).toBe("-R=a:1\n+R=a:2");
    expect(checksumMismatches(copy, readManifest(copy))).toEqual([]);
    expect(readGroundTruth(copy).components).toEqual(["ad"]);
    expect(rescrubBundle(copy)).toEqual([]);
  });

  it("verify reports a missing snapshot", () => {
    const m = readManifest(dir);
    const copy = join(root, "bundles", "nosnap");
    writeBundle(copy, { ...m, bundleId: "nosnap", campaign: "elsewhere" }, data, GT);
    expect(verifyBundle(copy, join(root, "campaigns"), { maxTraceGapMinutes: 1000 }).problems.join()).toMatch(/snapshot/);
  });
});

describe("leakage audit", () => {
  const rules = { families: ["flag.adHighCpu", "container.crash"], mechanismShingles: mechanismShingles(GT.mechanism) };

  it("flags each kind of leak", () => {
    const rule = (t: string) => findLeaks(t, "x", rules).map((h) => h.rule);
    expect(rule("flag adHighCpu set")).toContain("flag key");
    expect(rule("running S-FLAG-ADCPU-01 now")).toContain("scenario id");
    expect(rule("family flag.adHighCpu")).toContain("family flag.adHighCpu");
    expect(rule("note: ad service burns its whole CPU allowance quickly").some((r) => r.startsWith("mechanism"))).toBe(true);
    expect(rule("image nightshift-lab/payment:1.2.4")).toContain("lab tooling");
    expect(rule("High CPU-Load problempattern enabled")).toContain("fault marker");
    expect(rule("GET /api/ads 200 in 12 ms; cpu 41%")).toEqual([]);
  });

  it("finds no leaks in the fixture bundle or 120 sampled tool outputs", async () => {
    const r = await auditBundle(dir, { families: rules.families, samples: 120 });
    expect(r.hits).toEqual([]);
    expect(r.toolCalls).toBe(120);
    // Metric tools fail without a replay Prometheus; most others must run.
    expect(r.toolErrors).toBeLessThan(80);
  });
});

describe("replay backends", () => {
  it("never return anything after investigationNow or before visibleFrom", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 50 }), fc.integer({ min: 0, max: 40 }), async (cutMin, startOff) => {
        const win = { visibleFrom: w.visibleFrom + startOff * MIN, investigationNow: w.investigationNow - cutMin * MIN };
        if (win.investigationNow <= win.visibleFrom) return;
        const b = replayBackends(data, win);
        const s = 0;
        const e = Number.MAX_SAFE_INTEGER;
        expect(b.clock.now()).toBe(win.investigationNow);
        for (const svc of await b.traces.services()) {
          for (const t of await b.traces.find({ service: svc, start: s, end: e, limit: 500 })) {
            for (const sp of t.spans) {
              expect(sp.start).toBeGreaterThanOrEqual(win.visibleFrom);
              expect(sp.start + sp.durationMs).toBeLessThanOrEqual(win.investigationNow);
            }
          }
        }
        for (const r of [...(await b.logs.scan({ start: s, end: e, limit: 100_000 })), ...(await b.logs.search({ start: s, end: e, limit: 1000 }))]) {
          expect(r.t).toBeGreaterThanOrEqual(win.visibleFrom);
          expect(r.t).toBeLessThanOrEqual(win.investigationNow);
        }
        for (const x of await b.events.list(s, e)) expect(x.t).toBeLessThanOrEqual(win.investigationNow);
        for (const x of await b.deploys.list(s, e)) expect(x.t).toBeLessThanOrEqual(win.investigationNow);
        for (const a of await b.alerts.list(s, e)) {
          expect(a.startsAt).toBeLessThanOrEqual(win.investigationNow);
          if (a.endsAt !== undefined) expect(a.endsAt).toBeLessThanOrEqual(win.investigationNow);
        }
      }),
      { numRuns: 25 },
    );
  }, 60_000);

  it("clamps metric query times and applies the look-back guard", async () => {
    // Prometheus is called with POST form bodies.
    const calls: URLSearchParams[] = [];
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      calls.push(new URLSearchParams(init?.body as URLSearchParams));
      const resultType = u.includes("query_range") ? "matrix" : "vector";
      return Promise.resolve(new Response(JSON.stringify({ status: "success", data: { resultType, result: [] } })));
    });
    try {
      const m = replayMetrics("http://prom", { visibleFrom: 1_000 * MIN, investigationNow: 1_060 * MIN });
      await m.instant("up", 2_000 * MIN);
      expect(Number(calls[0]?.get("time")) * 1000).toBe(1_060 * MIN);
      await m.range("up", 900 * MIN, 2_000 * MIN, 60);
      expect(Number(calls[1]?.get("start")) * 1000).toBe(1_005 * MIN); // visibleFrom + 5m look-back
      expect(Number(calls[1]?.get("end")) * 1000).toBe(1_060 * MIN);
      await expect(m.instant("rate(x[2h])", 1_060 * MIN)).rejects.toThrow();
      await expect(m.instant("x @ 100", 1_060 * MIN)).rejects.toThrow();
      await expect(m.range("up", 2_000 * MIN, 3_000 * MIN, 60)).resolves.toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
