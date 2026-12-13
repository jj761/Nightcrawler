/**
 * Contract tests on the real-derived mini bundle (C15): every read tool on
 * data recorded from the lab (ad CPU saturation, cut to three services), with
 * canned PromQL responses, so no Docker is needed.
 */
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { labPaths, readScenarios } from "@ns/lab";
import { mentionsFlagKey, mentionsHiddenComponent, mentionsHiddenPath } from "@ns/shared";
import { MAX_RESULT_CHARS, READ_TOOLS } from "@ns/tools";
import { readBundleData, readManifest, checksumMismatches } from "../src/bundle/io.ts";
import { auditBundle } from "../src/bundle/audit.ts";
import { replayBackends, replayWindow } from "../src/replay/backends.ts";
import { cannedMetrics } from "../src/fixture/real-mini.ts";
import { exerciseMini, type MiniRun } from "../src/fixture/exercise.ts";

const DIR = join(import.meta.dirname, "..", "..", "..", "fixtures", "bundles", "real-mini");
const manifest = readManifest(DIR);
const data = readBundleData(DIR);
let run: MiniRun;

beforeAll(async () => {
  const b = replayBackends(data, replayWindow(manifest), cannedMetrics(DIR));
  run = await exerciseMini(b, {
    component: "ad",
    ...(data.traces[0] ? { traceId: data.traces[0].traceId } : {}),
    ...(data.deploys[0] ? { deployId: data.deploys[0].id } : {}),
  });
}, 60_000);

describe("real-derived mini bundle", () => {
  it("is intact and small", () => {
    expect(checksumMismatches(DIR, manifest)).toEqual([]);
    expect(manifest.counts.traces).toBeLessThanOrEqual(60);
    expect(new Set(data.containers.map((c) => c.service))).toEqual(new Set(["ad", "frontend", "product-catalog"]));
  });

  it("the pre-pass ranks the faulty component first", () => {
    expect(run.prepassTop[0]).toBe("ad");
  });

  it("every read tool answers within the cap, without leaks", () => {
    expect(Object.keys(run.results).sort()).toEqual(READ_TOOLS.map((t) => t.name).sort());
    for (const [name, r] of Object.entries(run.results)) {
      expect(r.content.startsWith("evidence_id: E1\n"), name).toBe(true);
      expect(r.content.length, name).toBeLessThanOrEqual(MAX_RESULT_CHARS + 200);
      const body = r.content.slice(r.content.indexOf("\n") + 1);
      expect(mentionsFlagKey(body) || mentionsHiddenComponent(body) || mentionsHiddenPath(body) || /nightshift/i.test(body), `${name}: ${body.slice(0, 300)}`).toBe(false);
      // A flag scenario has no deploys, so there is no diff to fetch.
      expect(r.isError, `${name}: ${body.slice(0, 300)}`).toBe(name === "get_deploy_diff");
    }
  });

  it("golden signals show the ad CPU problem", () => {
    const r = run.results.golden_signals;
    const json = JSON.parse(r?.content.slice(r.content.indexOf("\n") + 1) ?? "{}") as { signals?: { cpu?: { current?: number; z?: number } } };
    expect(json.signals?.cpu?.current ?? 0).toBeGreaterThan(0.5);
  });

  it("passes the leak audit", async () => {
    const root = join(DIR, "..", "..", "..");
    const families = [...new Set(readScenarios(labPaths(root).scenariosGenerated).map((s) => s.family))];
    expect(families.length).toBeGreaterThan(10);
    const r = await auditBundle(DIR, { families, samples: 60, metrics: cannedMetrics(DIR) });
    expect(r.hits).toEqual([]);
  });
});
