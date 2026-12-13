/**
 * M3 definition of done (`pnpm test:lab scripts/m3-dod`): with dev scenario
 * S-FLAG-ADCPU-01 injected (adHighCpu, no decoys), the pre-pass over the live
 * lab ranks `ad` first. Needs `pnpm lab:up` and a quiet lab. Sets the load to
 * the scenario's 5 users and waits a 10-minute baseline first. Always reverts.
 * Writes the summary to bench-data/lab/validation/m3-dod-prepass.{md,json}.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { COMPONENTS } from "@ns/shared";
import { findRepoRoot, loadDotEnv } from "@ns/shared/node";
import { renderPrepass, runPrepass } from "@ns/prepass";
import { liveBackends, loadStaticEdges, scrubBackends } from "@ns/tools";

const root = findRepoRoot();
loadDotEnv(root);
const controller = process.env.LAB_CONTROLLER_URL ?? "http://127.0.0.1:7070";
const headers = { "x-ns-lab-token": process.env.NS_LAB_TOKEN ?? "", "content-type": "application/json" };
const alertmanager = process.env.LAB_ALERTMANAGER_URL ?? "http://127.0.0.1:9093";
const SCENARIO = "S-FLAG-ADCPU-01";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function ctl(method: string, path: string): Promise<Response> {
  return fetch(`${controller}${path}`, { method, headers });
}

async function firing(): Promise<Array<{ labels: Record<string, string>; startsAt: string }>> {
  const r = await fetch(`${alertmanager}/api/v2/alerts?active=true&silenced=false&inhibited=false`);
  return ((await r.json()) as Array<{ labels: Record<string, string>; startsAt: string; status: { state: string } }>).filter((a) => a.status.state === "active");
}

afterAll(async () => {
  await ctl("POST", "/faults/revert");
}, 120_000);

describe("M3 DoD", () => {
  it("ranks ad first during a live adHighCpu fault", async () => {
    const active = (await (await ctl("GET", "/scenarios/active")).json()) as { faults: unknown[] };
    expect(active.faults, "another fault is active; revert it first").toEqual([]);
    const pages = (await firing()).filter((a) => a.labels.severity === "page");
    expect(pages.map((a) => a.labels.alertname), "the lab is not quiet").toEqual([]);

    // Same preparation as the validation runner: fresh load at the scenario's user count, then a baseline.
    const load = await fetch(`${controller}/load`, { method: "POST", headers, body: JSON.stringify({ users: 5, fresh: true }) });
    expect(load.status, await load.clone().text()).toBe(200);
    await sleep(10 * 60_000);
    const stillQuiet = (await firing()).filter((a) => a.labels.severity === "page");
    expect(stillQuiet.map((a) => a.labels.alertname), "a page alert fired during the baseline").toEqual([]);

    const injectedAt = Date.now();
    const res = await ctl("POST", `/scenarios/${SCENARIO}/inject`);
    expect(res.status, await res.clone().text()).toBe(201);

    // Wait for the first of the scenario's expected alerts (up to 8 minutes), as the validation runner does.
    // With ad capped at 1 CPU (D-047) the warn ContainerCpuSaturated often comes first; latency pages may not fire at 5 users.
    let alertAt: number | undefined;
    while (Date.now() - injectedAt < 8 * 60_000) {
      const hit = (await firing()).find((a) => ["ContainerCpuSaturated", "ServiceLatencyHigh", "FrontendLatencyHigh"].includes(a.labels.alertname ?? ""));
      if (hit) {
        alertAt = Date.parse(hit.startsAt);
        break;
      }
      await sleep(15_000);
    }
    expect(alertAt, "no expected alert within 8 minutes").toBeDefined();
    await sleep(60_000);

    const backends = scrubBackends(
      liveBackends({
        prometheus: process.env.LAB_PROMETHEUS_URL ?? "http://127.0.0.1:9090",
        jaeger: process.env.LAB_JAEGER_URL ?? "http://127.0.0.1:16686",
        opensearch: process.env.LAB_OPENSEARCH_URL ?? "http://127.0.0.1:9200",
        alertmanager,
        controller,
        controllerToken: process.env.NS_LAB_TOKEN ?? "",
      }),
    );
    const summary = await runPrepass(backends, {
      components: COMPONENTS.filter((c) => c !== "traffic"),
      staticEdges: loadStaticEdges(join(root, "knowledge", "services.yaml")),
    });
    const out = join(root, "bench-data", "lab", "validation");
    mkdirSync(out, { recursive: true });
    const md = renderPrepass(summary);
    writeFileSync(join(out, "m3-dod-prepass.md"), `# M3 DoD pre-pass, ${SCENARIO}\n\ninjected ${new Date(injectedAt).toISOString()}, first alert ${new Date(alertAt as number).toISOString()}\n\n${md}\n`);
    writeFileSync(join(out, "m3-dod-prepass.json"), JSON.stringify(summary, null, 2));
    console.log(md);
    expect(summary.ranking[0]?.component).toBe("ad");
  }, 25 * 60_000);
});
