/**
 * Lab readiness (used by `lab:up` and later by the recorder): every check must
 * pass before the lab counts as healthy.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LabPaths } from "./paths.ts";

export interface LabUrls {
  store: string;
  prometheus: string;
  jaeger: string;
  opensearch: string;
  alertmanager: string;
  exporter: string;
}

export const DEFAULT_LAB_URLS: LabUrls = {
  store: "http://127.0.0.1:8080",
  prometheus: "http://127.0.0.1:9090",
  jaeger: "http://127.0.0.1:16686",
  opensearch: "http://127.0.0.1:9200",
  alertmanager: "http://127.0.0.1:9093",
  exporter: "http://127.0.0.1:9417",
};

export function labUrlsFromEnv(env: NodeJS.ProcessEnv = process.env): LabUrls {
  return {
    ...DEFAULT_LAB_URLS,
    ...(env.LAB_PROMETHEUS_URL ? { prometheus: env.LAB_PROMETHEUS_URL } : {}),
    ...(env.LAB_JAEGER_URL ? { jaeger: env.LAB_JAEGER_URL } : {}),
    ...(env.LAB_OPENSEARCH_URL ? { opensearch: env.LAB_OPENSEARCH_URL } : {}),
    ...(env.LAB_ALERTMANAGER_URL ? { alertmanager: env.LAB_ALERTMANAGER_URL } : {}),
  };
}

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

async function getJson(url: string, timeoutMs = 5000): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, body };
}

async function check(name: string, fn: () => Promise<string>): Promise<CheckResult> {
  try {
    return { name, ok: true, detail: await fn() };
  } catch (e) {
    return { name, ok: false, detail: (e as Error).message.slice(0, 200) };
  }
}

function expectStatus(r: { status: number }, what: string): void {
  if (r.status !== 200) throw new Error(`${what}: HTTP ${r.status}`);
}

/** Flag keys whose default variant isn't "off" in the file flagd serves. */
export function flagsNotOff(paths: LabPaths): string[] {
  const doc = JSON.parse(readFileSync(join(paths.demoDir, "src", "flagd", "demo.flagd.json"), "utf8")) as {
    flags: Record<string, { defaultVariant?: string; state?: string }>;
  };
  return Object.entries(doc.flags)
    .filter(([, f]) => f.state !== "DISABLED" && f.defaultVariant !== "off")
    .map(([k]) => k);
}

export async function labHealth(paths: LabPaths, urls: LabUrls = DEFAULT_LAB_URLS): Promise<CheckResult[]> {
  return Promise.all([
    check("store", async () => {
      const r = await fetch(`${urls.store}/`, { signal: AbortSignal.timeout(10_000) });
      expectStatus(r, "frontend-proxy /");
      return "HTTP 200";
    }),
    check("prometheus", async () => {
      expectStatus(await getJson(`${urls.prometheus}/-/ready`), "/-/ready");
      return "ready";
    }),
    check("alert rules", async () => {
      const r = await getJson(`${urls.prometheus}/api/v1/rules`);
      expectStatus(r, "/api/v1/rules");
      const groups = ((r.body as { data?: { groups?: Array<{ name: string; rules: unknown[] }> } }).data?.groups ?? []).filter(
        (g) => g.name.startsWith("nightshift"),
      );
      if (groups.length === 0) throw new Error("no nightshift rule group loaded");
      return `${groups.length} groups, ${groups.reduce((n, g) => n + g.rules.length, 0)} rules`;
    }),
    check("jaeger", async () => {
      const r = await getJson(`${urls.jaeger}/jaeger/ui/api/services`);
      expectStatus(r, "jaeger services API");
      const n = ((r.body as { data?: unknown[] }).data ?? []).length;
      if (n === 0) throw new Error("no services reported yet");
      return `${n} services`;
    }),
    check("opensearch", async () => {
      const r = await getJson(`${urls.opensearch}/_cluster/health`);
      expectStatus(r, "_cluster/health");
      const status = (r.body as { status?: string }).status;
      if (status !== "green" && status !== "yellow") throw new Error(`cluster ${status}`);
      return status;
    }),
    check("alertmanager", async () => {
      expectStatus(await getJson(`${urls.alertmanager}/-/ready`), "/-/ready");
      return "ready";
    }),
    check("exporter", async () => {
      const r = await getJson(`${urls.exporter}/metrics`);
      expectStatus(r, "/metrics");
      const up = String(r.body)
        .split("\n")
        .filter((l) => l.startsWith("ns_container_up{"));
      if (up.length === 0) throw new Error("no ns_container_up series");
      const down = up.filter((l) => l.endsWith(" 0")).length;
      return `${up.length} targets, ${down} down`;
    }),
    check("flags off", () => {
      const on = flagsNotOff(paths);
      if (on.length > 0) return Promise.reject(new Error(`flags not off: ${on.join(", ")}`));
      return Promise.resolve("all off");
    }),
  ]);
}

/** Poll until every check passes or the timeout expires; returns the last results. */
export async function waitForLab(
  paths: LabPaths,
  opts: { urls?: LabUrls; timeoutMs?: number; intervalMs?: number; onProgress?: (r: CheckResult[]) => void } = {},
): Promise<{ ok: boolean; results: CheckResult[] }> {
  const deadline = Date.now() + (opts.timeoutMs ?? 10 * 60_000);
  let results: CheckResult[];
  for (;;) {
    results = await labHealth(paths, opts.urls);
    opts.onProgress?.(results);
    if (results.every((r) => r.ok)) return { ok: true, results };
    if (Date.now() > deadline) return { ok: false, results };
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 10_000));
  }
}
