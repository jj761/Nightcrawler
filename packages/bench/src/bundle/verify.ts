/** `ns bundle:verify` (M4 step 5): schema, checksums, time order, trace coverage, snapshot present. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { checksumMismatches, readBundleData, readManifest } from "./io.ts";

export interface VerifyResult {
  bundle: string;
  ok: boolean;
  problems: string[];
  /** Minutes of [visibleFrom, investigationNow) with no trace starting in them. */
  traceGaps: number;
}

const MIN = 60_000;

export function verifyBundle(dir: string, campaignsRoot: string, opts: { maxTraceGapMinutes?: number } = {}): VerifyResult {
  const problems: string[] = [];
  let manifest;
  try {
    manifest = readManifest(dir);
  } catch (e) {
    return { bundle: dir, ok: false, problems: [`manifest: ${(e as Error).message.slice(0, 300)}`], traceGaps: 0 };
  }
  const bad = checksumMismatches(dir, manifest);
  if (bad.length) problems.push(`checksum mismatch: ${bad.join(", ")}`);

  const t = manifest.times;
  const order: Array<[string, string]> = [
    ["visibleFrom", t.visibleFrom],
    ["injectedAt", t.injectedAt],
    ["alertFiredAt", t.alertFiredAt],
    ["investigationNow", t.investigationNow],
  ];
  for (let i = 1; i < order.length; i++) {
    const [a, x] = order[i - 1] as [string, string];
    const [b, y] = order[i] as [string, string];
    if (Date.parse(x) > Date.parse(y)) problems.push(`time order: ${a} after ${b}`);
  }

  let gaps = 0;
  if (!bad.length) {
    const d = readBundleData(dir);
    const from = Date.parse(t.visibleFrom);
    const to = Date.parse(t.investigationNow);
    const minutes = new Set(d.traces.map((tr) => Math.floor(Math.min(...tr.spans.map((s) => s.start)) / MIN)));
    for (let m = Math.floor(from / MIN); m < Math.floor(to / MIN); m++) if (!minutes.has(m)) gaps++;
    if (gaps > (opts.maxTraceGapMinutes ?? 0)) problems.push(`traces missing for ${gaps} minute(s) of the window`);
    if (!d.logs.length) problems.push("no logs");
    if (!d.alerts.some((a) => a.name === manifest.firstAlert.alertname)) problems.push(`first alert ${manifest.firstAlert.alertname} not in alerts.json`);
  }
  if (!existsSync(join(campaignsRoot, manifest.campaign, manifest.prom.snapshotDir))) problems.push(`campaign ${manifest.campaign} has no Prometheus snapshot yet`);
  return { bundle: manifest.bundleId, ok: problems.length === 0, problems, traceGaps: gaps };
}
