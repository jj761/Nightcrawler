/**
 * The narrow surface fault injectors use to touch the lab. The real
 * implementation drives dockerode, the docker CLI (helper containers), the
 * flagd file and the deploy registry; tests swap in a fake.
 */
import { closeSync, fsyncSync, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type Docker from "dockerode";
import type { DeployRecord, DeployRegistry, DeployRequest } from "../deploys.ts";
import { findServiceContainer } from "../docker.ts";
import { execAsync, type ExecResult } from "../exec.ts";
import type { LabPaths } from "../paths.ts";

/** Helper image for netem and in-network HTTP (D-037). Pulled by `pnpm lab:pull`. */
export const HELPER_IMAGE = "nicolaka/netshoot:v0.15";
/** The demo's docker network. */
export const LAB_NETWORK = "opentelemetry-demo";

export interface RestartPolicy {
  Name: string;
  MaximumRetryCount?: number;
}

export interface ContainerInfo {
  id: string;
  /** Docker's state: running, paused, exited, … */
  state: string;
  restartPolicy: RestartPolicy;
}

export interface HelperRun {
  /** `container:<service>` to join a target's network namespace, or a network name. */
  network: string;
  netAdmin?: boolean;
  cmd: string[];
}

export interface LabOps {
  inspect(service: string): Promise<ContainerInfo>;
  setRestartPolicy(service: string, policy: RestartPolicy): Promise<void>;
  kill(service: string): Promise<void>;
  start(service: string): Promise<void>;
  pause(service: string): Promise<void>;
  unpause(service: string): Promise<void>;
  /** Run a short-lived chaos helper container (hidden from every agent tool). */
  helper(run: HelperRun): Promise<ExecResult>;
  readFlagFile(): Buffer;
  /** Write in place: truncate + write, never rename (D-038). */
  writeFlagFile(bytes: Buffer): void;
  deploy(req: DeployRequest): Promise<DeployRecord>;
  /** Build a code patch's image ahead of its deploy. */
  prepareCode(service: string, patch: string): Promise<void>;
  rollback(deployId: string, author: string): Promise<DeployRecord>;
  deploys(service: string): DeployRecord[];
  sleep(ms: number): Promise<void>;
}

export function flagFilePath(paths: LabPaths): string {
  return join(paths.demoDir, "src", "flagd", "demo.flagd.json");
}

export function writeInPlace(file: string, bytes: Buffer): void {
  const fd = openSync(file, "r+");
  try {
    ftruncateSync(fd, 0);
    let off = 0;
    while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off, off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function helperArgs(run: HelperRun): string[] {
  return [
    "run",
    "--rm",
    "--label",
    "nightshift.role=chaos",
    "--network",
    run.network,
    ...(run.netAdmin ? ["--cap-add", "NET_ADMIN"] : []),
    HELPER_IMAGE,
    ...run.cmd,
  ];
}

export function dockerLabOps(
  paths: LabPaths,
  docker: Docker,
  registry: DeployRegistry,
  buildCode: (service: string, patch: string) => Promise<unknown>,
): LabOps {
  const container = async (service: string) => {
    const c = await findServiceContainer(docker, service);
    if (!c) throw new Error(`no container for service ${service}`);
    return docker.getContainer(c.id);
  };
  const flagFile = flagFilePath(paths);
  return {
    async inspect(service) {
      const info = await (await container(service)).inspect();
      const p = info.HostConfig.RestartPolicy ?? { Name: "no" };
      return {
        id: info.Id,
        state: info.State.Status,
        restartPolicy: { Name: p.Name ?? "no", ...(p.MaximumRetryCount ? { MaximumRetryCount: p.MaximumRetryCount } : {}) },
      };
    },
    async setRestartPolicy(service, policy) {
      await (await container(service)).update({ RestartPolicy: policy });
    },
    async kill(service) {
      await (await container(service)).kill({ signal: "SIGKILL" });
    },
    async start(service) {
      await (await container(service)).start();
    },
    async pause(service) {
      await (await container(service)).pause();
    },
    async unpause(service) {
      await (await container(service)).unpause();
    },
    helper: (run) => execAsync("docker", helperArgs(run)),
    readFlagFile: () => readFileSync(flagFile),
    writeFlagFile: (bytes) => writeInPlace(flagFile, bytes),
    deploy: (req) => registry.deploy(req),
    prepareCode: async (service, patch) => {
      await buildCode(service, patch);
    },
    rollback: (id, author) => registry.rollback(id, author),
    deploys: (service) => registry.list({ service }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

/** POST/GET a URL from inside the lab network through the helper (nothing is published or logged by envoy). */
export async function inNetworkHttp(
  ops: LabOps,
  url: string,
  opts: { method?: "GET" | "POST"; json?: unknown; form?: Record<string, string> } = {},
): Promise<{ status: number; body: string }> {
  const args = ["curl", "-s", "-m", "10", "-w", "\n%{http_code}", "-X", opts.method ?? "GET"];
  if (opts.json !== undefined) args.push("-H", "content-type: application/json", "--data-raw", JSON.stringify(opts.json));
  for (const [k, v] of Object.entries(opts.form ?? {})) args.push("--data-urlencode", `${k}=${v}`);
  args.push(url);
  const r = await ops.helper({ network: LAB_NETWORK, cmd: args });
  if (r.code !== 0) throw new Error(`helper curl ${url} failed (exit ${r.code}): ${r.stderr.trim()}`);
  const i = r.stdout.lastIndexOf("\n");
  return { status: Number.parseInt(r.stdout.slice(i + 1), 10), body: r.stdout.slice(0, i) };
}
