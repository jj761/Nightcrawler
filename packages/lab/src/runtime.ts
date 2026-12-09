/**
 * Live, agent-safe views of lab containers: runtime config and state
 * (paused shows as running, no restart policy, no hidden env vars).
 */
import type Docker from "dockerode";
import { isHiddenEnvKey } from "./deploys.ts";
import { findServiceContainer } from "./docker.ts";

export interface RuntimeConfig {
  service: string;
  version: string;
  image: string;
  env: Record<string, string>;
  limits: { cpus?: number; memoryBytes?: number };
}

export function scrubEnv(envList: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const kv of envList) {
    const i = kv.indexOf("=");
    const k = i < 0 ? kv : kv.slice(0, i);
    if (!k || isHiddenEnvKey(k)) continue;
    env[k] = i < 0 ? "" : kv.slice(i + 1);
  }
  return Object.fromEntries(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)));
}

/** Docker state as the agent may see it. */
export function visibleState(state: string): string {
  return state === "paused" ? "running" : state;
}

export async function runtimeConfig(docker: Docker, service: string, version: string): Promise<RuntimeConfig | undefined> {
  const c = await findServiceContainer(docker, service);
  if (!c) return undefined;
  const info = await docker.getContainer(c.id).inspect();
  const hc = info.HostConfig;
  const limits: RuntimeConfig["limits"] = {};
  if (hc.NanoCpus) limits.cpus = hc.NanoCpus / 1e9;
  else if (hc.CpuQuota && hc.CpuPeriod) limits.cpus = hc.CpuQuota / hc.CpuPeriod;
  if (hc.Memory) limits.memoryBytes = hc.Memory;
  return { service, version, image: info.Config.Image, env: scrubEnv(info.Config.Env ?? []), limits };
}

export interface ContainerView {
  service: string;
  state: string;
  health?: string;
  restarts: number;
  startedAt?: string;
  finishedAt?: string;
  lastExitCode?: number;
  oomKilled?: boolean;
  limits: { cpus?: number; memoryBytes?: number };
}

/**
 * Agent-safe container state (PLAN §6.6): paused shows as running, the restart
 * policy is never exposed. Restarts count `start` events after the container's
 * creation beyond the first, so a stop-and-start is visible like a restart.
 */
export async function containerStatus(
  docker: Docker,
  service: string,
  starts: (service: string, since: number) => number,
): Promise<ContainerView | undefined> {
  const c = await findServiceContainer(docker, service);
  if (!c) return undefined;
  const info = await docker.getContainer(c.id).inspect();
  const st = info.State;
  const hc = info.HostConfig;
  const limits: ContainerView["limits"] = {};
  if (hc.NanoCpus) limits.cpus = hc.NanoCpus / 1e9;
  else if (hc.CpuQuota && hc.CpuPeriod) limits.cpus = hc.CpuQuota / hc.CpuPeriod;
  if (hc.Memory) limits.memoryBytes = hc.Memory;
  const created = Date.parse(info.Created);
  const view: ContainerView = {
    service,
    state: visibleState(st.Status),
    restarts: Math.max(info.RestartCount ?? 0, starts(service, created) - 1),
    limits,
  };
  if (st.Health?.Status) view.health = st.Health.Status;
  if (st.StartedAt && !st.StartedAt.startsWith("0001")) view.startedAt = st.StartedAt;
  if (st.FinishedAt && !st.FinishedAt.startsWith("0001")) view.finishedAt = st.FinishedAt;
  if (st.Status !== "running" && st.Status !== "paused") view.lastExitCode = st.ExitCode;
  if (st.OOMKilled) view.oomKilled = true;
  return view;
}
