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
