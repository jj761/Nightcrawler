/** Recorder pieces that need no lab: trace sampling, alert timeline, log paging, campaign state and resume. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import type { AlertRecord, Backends, LogRecord, Scenario, Trace } from "@ns/shared";
import { AlertTimeline, exportLogs, sampleTraces } from "../src/recorder/collect.ts";
import { idsInAnyCampaign, initState, nextPending, pickSpare, readState, selectScenarios, writeState } from "../src/recorder/campaign.ts";

const MIN = 60_000;
const T0 = 1_800_000_000_000;

function trace(id: string, svc: string, startMin: number, ms: number, error = false): Trace {
  return {
    traceId: id,
    spans: [{ traceId: id, spanId: `${id}-1`, service: svc, operation: "op", kind: "server", start: T0 + startMin * MIN, durationMs: ms, error, attributes: {} }],
  };
}

describe("sampleTraces", () => {
  it("keeps every error, at most 5 slowest + 5 random others per service-minute, and is deterministic", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 5000 }), fc.boolean()), { maxLength: 120 }), (rows) => {
        const list = rows.map(([m, ms, err], i) => trace(`t${i}`, "cart", m, ms, err && i % 4 === 0));
        const by = new Map([["cart", list]]);
        const out = sampleTraces(by);
        expect(sampleTraces(by)).toEqual(out);
        for (const t of list.filter((x) => x.spans[0]?.error)) expect(out.some((o) => o.traceId === t.traceId)).toBe(true);
        for (let m = 0; m <= 3; m++) {
          const inMin = out.filter((t) => (t.spans[0]?.start ?? 0) === T0 + m * MIN);
          const errs = inMin.filter((t) => t.spans[0]?.error).length;
          expect(inMin.length - errs).toBeLessThanOrEqual(10);
        }
      }),
    );
  });

  it("caps the total, keeping errors first", () => {
    const list = Array.from({ length: 50 }, (_, i) => trace(`t${i}`, "cart", i, 10, i < 3));
    const out = sampleTraces(new Map([["cart", list]]), { cap: 5 });
    expect(out).toHaveLength(5);
    expect(out.filter((t) => t.spans[0]?.error)).toHaveLength(3);
  });
});

describe("AlertTimeline", () => {
  it("opens on first sight and resolves when an alert disappears", () => {
    const a: AlertRecord = { name: "ServiceLatencyHigh", severity: "page", labels: { service: "ad" }, startsAt: T0, state: "firing" };
    const tl = new AlertTimeline();
    tl.observe([a], T0 + MIN);
    tl.observe([a], T0 + 2 * MIN);
    expect(tl.records(T0)).toEqual([a]);
    tl.observe([], T0 + 3 * MIN);
    expect(tl.records(T0)).toEqual([{ ...a, state: "resolved", endsAt: T0 + 3 * MIN }]);
    expect(tl.records(T0 + 4 * MIN)).toEqual([]);
  });
});

describe("exportLogs", () => {
  it("pages through records sharing a boundary timestamp without duplicates", async () => {
    const logs: LogRecord[] = Array.from({ length: 23 }, (_, i) => ({ t: T0 + Math.floor(i / 2) * 1000, service: "cart", level: "info", body: `line ${i}`, attributes: {} }));
    const b = {
      logs: {
        scan: (q: { start: number; end: number; limit: number }) => Promise.resolve(logs.filter((r) => r.t >= q.start && r.t <= q.end).slice(0, q.limit)),
      },
    } as unknown as Backends;
    const got = await exportLogs(b, T0, T0 + MIN, 1000, 5);
    expect(got.truncated).toBe(false);
    expect(got.logs.map((r) => r.body).sort()).toEqual(logs.map((r) => r.body).sort());
    expect((await exportLogs(b, T0, T0 + MIN, 10, 5)).truncated).toBe(true);
  });
});

describe("campaign state", () => {
  const root = mkdtempSync(join(tmpdir(), "ns-campaign-"));
  const paths = { campaignsRoot: join(root, "campaigns"), bundlesRoot: join(root, "bundles") };
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const sc = (id: string, family: string, split: "dev" | "test", spare = false) => ({ id, family, split, spare }) as unknown as Scenario;
  const all = [sc("S-A-01", "a", "dev"), sc("S-A-02", "a", "dev"), sc("S-B-01", "b", "dev"), sc("S-A-90", "a", "dev", true), sc("S-A-91", "a", "dev", true), sc("S-C-01", "c", "test")];

  it("selects non-spare scenarios of a split, optionally by shard", () => {
    expect(selectScenarios(all, "dev").map((s) => s.id)).toEqual(["S-A-01", "S-A-02", "S-B-01"]);
    expect(selectScenarios(all, "dev", { k: 1, n: 2 }).map((s) => s.id)).toEqual(["S-A-01", "S-B-01"]);
    expect(selectScenarios(all, "dev", { k: 2, n: 2 }).map((s) => s.id)).toEqual(["S-A-02"]);
  });

  it("resumes at the first scenario without a result after a crash", () => {
    const s = initState("dev-a", "dev", ["S-A-01", "S-A-02", "S-B-01"], new Date(T0));
    s.results["S-A-01"] = { status: "recorded", bundle: "x", at: "t" };
    writeState(paths, s);
    // Crash during S-A-02: nothing was written for it.
    const back = readState(paths, "dev-a");
    expect(back && nextPending(back)).toBe("S-A-02");
  });

  it("never reuses a spare another campaign already queued", () => {
    writeState(paths, initState("dev-b", "dev", ["S-A-90"], new Date(T0)));
    const used = idsInAnyCampaign(paths);
    expect(used.has("S-A-90")).toBe(true);
    expect(pickSpare(all, sc("S-A-02", "a", "dev"), used)?.id).toBe("S-A-91");
    expect(pickSpare(all, sc("S-B-01", "b", "dev"), used)).toBeUndefined();
  });
});

describe("withRetry", () => {
  it("retries, then names the failing step", async () => {
    const { withRetry } = await import("../src/recorder/campaign.ts");
    const naps: number[] = [];
    const sleep = (ms: number) => {
      naps.push(ms);
      return Promise.resolve();
    };
    let n = 0;
    await expect(withRetry("x", async () => (++n < 3 ? Promise.reject(new Error("t")) : "ok"), sleep)).resolves.toBe("ok");
    expect(naps).toEqual([10_000, 10_000]);
    await expect(withRetry("containers", () => Promise.reject(new Error("aborted")), sleep, 2, 1)).rejects.toThrow("containers: aborted");
  });
});
