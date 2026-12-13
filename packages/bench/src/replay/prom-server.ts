/**
 * Replay Prometheus (PLAN §7.2, C10): the lab's Prometheus version on
 * 127.0.0.1:<19090+k>, serving a temporary copy of a campaign snapshot (a
 * TSDB can't be opened read-only: lock file, WAL). Nothing is scraped. The
 * original snapshot is never written.
 */
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Same image as the lab (lab/otel-demo/.env PROMETHEUS_IMAGE). */
export const DEFAULT_PROM_IMAGE = "quay.io/prometheus/prometheus:v3.13.1";

export interface ReplayPromServer {
  url: string;
  name: string;
  stop(): Promise<void>;
}

export interface ReplayPromOptions {
  snapshotDir: string;
  /** Scratch directory for the copy; removed on stop. */
  workDir: string;
  index?: number;
  image?: string;
  readyTimeoutMs?: number;
}

export async function startReplayProm(o: ReplayPromOptions): Promise<ReplayPromServer> {
  if (!existsSync(o.snapshotDir)) throw new Error(`no snapshot at ${o.snapshotDir}`);
  const k = o.index ?? 0;
  const port = 19090 + k;
  const name = `ns-replay-prom-${k}`;
  const data = resolve(o.workDir, "data");
  rmSync(o.workDir, { recursive: true, force: true });
  mkdirSync(data, { recursive: true });
  cpSync(o.snapshotDir, data, { recursive: true });
  const config = resolve(o.workDir, "prometheus.yml");
  writeFileSync(config, "global:\n  scrape_interval: 1h\nscrape_configs: []\n");
  await run("docker", ["rm", "-f", name]).catch(() => undefined);
  await run("docker", [
    "run", "-d", "--name", name,
    "--label", "nightshift.role=replay",
    "-p", `127.0.0.1:${port}:9090`,
    "-v", `${data}:/prometheus`,
    "-v", `${config}:/etc/prometheus/prometheus.yml:ro`,
    "--user", "root",
    o.image ?? DEFAULT_PROM_IMAGE,
    "--config.file=/etc/prometheus/prometheus.yml",
    "--storage.tsdb.path=/prometheus",
    "--storage.tsdb.retention.time=3650d",
    "--web.listen-address=:9090",
  ]);
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + (o.readyTimeoutMs ?? 120_000);
  for (;;) {
    const ok = await fetch(`${url}/-/ready`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok).catch(() => false);
    if (ok) break;
    if (Date.now() > deadline) {
      const logs = await run("docker", ["logs", "--tail", "20", name]).then((r) => r.stdout + r.stderr).catch(() => "");
      await run("docker", ["rm", "-f", name]).catch(() => undefined);
      throw new Error(`replay Prometheus did not become ready:\n${logs}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return {
    url,
    name,
    async stop() {
      await run("docker", ["rm", "-f", name]).catch(() => undefined);
      rmSync(o.workDir, { recursive: true, force: true });
    },
  };
}

/** Where a campaign keeps its snapshot. */
export function campaignSnapshotDir(benchData: string, campaign: string): string {
  return join(benchData, "campaigns", campaign, "prom");
}
