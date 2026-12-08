/**
 * ns-docker-exporter: polls the Docker Engine API over the mounted socket every
 * EXPORTER_INTERVAL_MS and serves the latest snapshot at /metrics.
 * Only containers labeled nightshift.role=target in our compose project count.
 */
import { createServer, request } from "node:http";
import {
  aggregate,
  cpuRatio,
  limitCpus,
  memoryLimit,
  memoryUsage,
  renderMetrics,
  type ContainerReading,
  type CpuSample,
  type HostConfigLimits,
  type MemoryStats,
} from "./metrics.ts";

const SOCKET = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
const PORT = Number(process.env.EXPORTER_PORT ?? 9417);
const INTERVAL_MS = Number(process.env.EXPORTER_INTERVAL_MS ?? 5000);
const PROJECT = process.env.EXPORTER_PROJECT ?? "nightshift-lab";
const LABEL_FILTERS = ["nightshift.role=target", `com.docker.compose.project=${PROJECT}`];

function dockerGet<T>(path: string, timeoutMs = 10_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: SOCKET, path, method: "GET", timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => {
        if ((res.statusCode ?? 500) >= 400) return reject(new Error(`docker ${path}: ${res.statusCode} ${body.slice(0, 200)}`));
        try {
          resolve(JSON.parse(body) as T);
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error(`docker ${path}: timeout`)));
    req.on("error", reject);
    req.end();
  });
}

interface ContainerSummary {
  Id: string;
  State: string;
  Labels: Record<string, string>;
}
interface ContainerInspect {
  HostConfig: HostConfigLimits;
  State?: { StartedAt?: string };
}
interface StatsResponse {
  cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
  memory_stats?: MemoryStats;
}

const prevCpu = new Map<string, CpuSample>();
/**
 * Last StartedAt seen per container id. When it changes, the same container was
 * started again: a restart. A recreated container (new id, e.g. a deploy) is not.
 */
const startedAt = new Map<string, string>();
const restarts = new Map<string, number>();
const ooms = new Map<string, number>();
let hostCpus = 1;
let errors = 0;
let latest = renderMetrics([], 0);

const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

async function readContainer(c: ContainerSummary): Promise<ContainerReading> {
  const service = c.Labels["com.docker.compose.service"] ?? c.Id.slice(0, 12);
  const reading: ContainerReading = { service, state: c.State };
  if (c.State !== "running" && c.State !== "paused") {
    prevCpu.delete(c.Id);
    return reading;
  }
  const [inspect, stats] = await Promise.all([
    dockerGet<ContainerInspect>(`/containers/${c.Id}/json`),
    dockerGet<StatsResponse>(`/containers/${c.Id}/stats?stream=false&one-shot=true`),
  ]);
  const at = inspect.State?.StartedAt;
  if (at) {
    const prev = startedAt.get(c.Id);
    if (prev !== undefined && prev !== at) {
      bump(restarts, service);
      prevCpu.delete(c.Id);
    }
    startedAt.set(c.Id, at);
  }
  const cpu: CpuSample = {
    total: stats.cpu_stats?.cpu_usage?.total_usage ?? 0,
    system: stats.cpu_stats?.system_cpu_usage ?? 0,
    onlineCpus: stats.cpu_stats?.online_cpus ?? hostCpus,
  };
  const ratio = cpuRatio(prevCpu.get(c.Id), cpu, limitCpus(inspect.HostConfig, hostCpus));
  prevCpu.set(c.Id, cpu);
  if (ratio !== undefined) reading.cpuRatio = ratio;
  const mem = stats.memory_stats ?? {};
  reading.memoryBytes = memoryUsage(mem);
  reading.memoryLimitBytes = memoryLimit(inspect.HostConfig, mem);
  return reading;
}

async function poll(): Promise<void> {
  try {
    const filters = encodeURIComponent(JSON.stringify({ label: LABEL_FILTERS }));
    const list = await dockerGet<ContainerSummary[]>(`/containers/json?all=true&filters=${filters}`);
    const settled = await Promise.allSettled(list.map(readContainer));
    const readings: ContainerReading[] = [];
    settled.forEach((r, i) => {
      if (r.status === "fulfilled") readings.push(r.value);
      else {
        errors++;
        const c = list[i];
        // Stats can fail while a container is stopping; report its state anyway.
        if (c) readings.push({ service: c.Labels["com.docker.compose.service"] ?? c.Id.slice(0, 12), state: c.State });
      }
    });
    latest = renderMetrics(aggregate(readings, restarts, ooms), errors);
  } catch (e) {
    errors++;
    console.error(`poll failed: ${(e as Error).message}`);
  }
}

/** Follow the event stream for OOM kills; reconnect on any error. */
function followEvents(): void {
  const filters = encodeURIComponent(JSON.stringify({ type: ["container"], label: LABEL_FILTERS, event: ["oom"] }));
  const req = request({ socketPath: SOCKET, path: `/events?filters=${filters}`, method: "GET" }, (res) => {
    let buf = "";
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as { Action?: string; id?: string; Actor?: { Attributes?: Record<string, string> } };
          const service = ev.Actor?.Attributes?.["com.docker.compose.service"];
          if (service && ev.Action === "oom") bump(ooms, service);
        } catch {
          errors++;
        }
      }
    });
    res.on("end", () => setTimeout(followEvents, 1000));
  });
  req.on("error", (e) => {
    errors++;
    console.error(`event stream: ${e.message}`);
    setTimeout(followEvents, 2000);
  });
  req.end();
}

async function main(): Promise<void> {
  try {
    hostCpus = (await dockerGet<{ NCPU?: number }>("/info")).NCPU ?? 1;
  } catch (e) {
    console.error(`docker /info failed: ${(e as Error).message}`);
  }
  await poll();
  followEvents();
  setInterval(() => void poll(), INTERVAL_MS);

  createServer((req, res) => {
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(latest);
    } else if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok\n");
    } else {
      res.writeHead(404);
      res.end();
    }
  }).listen(PORT, "0.0.0.0", () => console.log(`ns-docker-exporter on :${PORT}, every ${INTERVAL_MS}ms, host cpus ${hostCpus}`));
}

await main();
