/**
 * HTTP wiring for the validation runner and the scenario CLI: the lab
 * controller (x-ns-lab-token), Prometheus and Alertmanager, all on 127.0.0.1.
 */
import type { DeployChange, Scenario } from "@ns/shared";
import type { DeployRecord, DeployRequest } from "../deploys.ts";
import type { ActiveFault } from "../faults/injector.ts";
import { labHealth, type LabUrls } from "../health.ts";
import type { LabPaths } from "../paths.ts";
import type { FiringAlert, ValidateDeps } from "./validate.ts";

export interface LabEndpoints {
  controllerUrl: string;
  token: string;
  urls: LabUrls;
  fetch?: typeof fetch;
}

export class ControllerClient {
  constructor(private readonly ep: LabEndpoints) {}

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const f = this.ep.fetch ?? fetch;
    const res = await f(`${this.ep.controllerUrl}${path}`, {
      method,
      headers: { "x-ns-lab-token": this.ep.token, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(300_000),
    });
    const json = (await res.json().catch(() => ({}))) as { error?: { code: string; message: string } };
    if (!res.ok) throw new Error(json.error ? `${json.error.code}: ${json.error.message}` : `HTTP ${res.status} on ${path}`);
    return json as T;
  }

  async active(): Promise<ActiveFault[]> {
    return (await this.call<{ faults: ActiveFault[] }>("GET", "/faults/active")).faults;
  }
  async prepare(s: Scenario): Promise<void> {
    await this.call("POST", "/faults/prepare", { fault: s.fault });
  }
  async inject(s: Scenario): Promise<ActiveFault[]> {
    return (await this.call<{ faults: ActiveFault[] }>("POST", `/scenarios/${s.id}/inject`)).faults;
  }
  async revert(): Promise<{ reverted: string[]; failed: Array<{ scenarioId: string; error: string }> }> {
    const r = await this.call<{ reverted: string[]; failed: Array<{ scenarioId: string; error: string }> }>("POST", "/faults/revert");
    if (r.failed.length) throw new Error(`revert failed: ${r.failed.map((f) => `${f.scenarioId}: ${f.error}`).join("; ")}`);
    return r;
  }
  async deploy(change: DeployChange): Promise<DeployRecord> {
    return this.call<DeployRecord>("POST", "/deploys", deployRequest(change));
  }
  async setLoad(users: number, fresh = false): Promise<void> {
    await this.call("POST", "/load", fresh ? { users, fresh } : { users });
  }
  async rollback(deployId: string): Promise<DeployRecord> {
    return this.call<DeployRecord>("POST", "/actions/rollback", { deployId });
  }
  async restart(service: string): Promise<void> {
    await this.call("POST", "/actions/restart", { service });
  }
}

export function deployRequest(c: DeployChange): DeployRequest {
  switch (c.change) {
    case "config":
      return { kind: "config", service: c.service, env: c.env, message: c.message };
    case "resources":
      return { kind: "resources", service: c.service, limits: c.limits, message: c.message };
    case "code":
      return { kind: "code", service: c.service, patch: c.patch, message: c.message };
  }
}

async function getJson(f: typeof fetch, url: string): Promise<unknown> {
  const r = await f(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${url}`);
  return r.json();
}

export async function promQuery(f: typeof fetch, promUrl: string, q: string): Promise<number | undefined> {
  const body = (await getJson(f, `${promUrl}/api/v1/query?query=${encodeURIComponent(q)}`)) as {
    data?: { result?: Array<{ value?: [number, string] }> };
  };
  const v = body.data?.result?.[0]?.value?.[1];
  return v === undefined ? undefined : Number(v);
}

export async function firingAlerts(f: typeof fetch, alertmanagerUrl: string): Promise<FiringAlert[]> {
  const list = (await getJson(f, `${alertmanagerUrl}/api/v2/alerts?active=true&silenced=false&inhibited=false`)) as Array<{
    labels: Record<string, string>;
    startsAt: string;
    status?: { state?: string };
  }>;
  return list
    .filter((a) => (a.status?.state ?? "active") === "active")
    .map((a) => ({
      alertname: a.labels.alertname ?? "?",
      severity: a.labels.severity ?? "?",
      // Consumer-lag alerts carry the consumer group, which is named after its service.
      ...(a.labels.service_name || a.labels.service || a.labels.group
        ? { service: a.labels.service_name ?? a.labels.service ?? a.labels.group }
        : {}),
      startsAt: a.startsAt,
    }));
}

export function httpValidateDeps(paths: LabPaths, ep: LabEndpoints, log: (l: string) => void): ValidateDeps {
  const f = ep.fetch ?? fetch;
  const ctl = new ControllerClient(ep);
  return {
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log,
    labReady: async () => {
      const checks = await labHealth(paths, ep.urls);
      const bad = checks.filter((c) => !c.ok);
      return { ok: bad.length === 0, detail: bad.map((c) => `${c.name}: ${c.detail}`).join("; ") };
    },
    firingAlerts: () => firingAlerts(f, ep.urls.alertmanager),
    query: (q) => promQuery(f, ep.urls.prometheus, q),
    controller: {
      active: () => ctl.active(),
      prepare: (s) => ctl.prepare(s),
      inject: (s) => ctl.inject(s),
      revert: async () => {
        await ctl.revert();
      },
      deploy: (c) => ctl.deploy(c),
      rollback: async (id) => {
        await ctl.rollback(id);
      },
      setLoad: (u, fresh) => ctl.setLoad(u, fresh),
      restart: (svc) => ctl.restart(svc),
    },
  };
}
