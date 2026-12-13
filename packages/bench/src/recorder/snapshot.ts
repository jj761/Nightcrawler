/** End-of-campaign Prometheus snapshot (PLAN §7.1), copied out of the lab container. */
import { execFile } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function promSnapshot(promUrl: string, destDir: string): Promise<void> {
  const res = await fetch(`${promUrl.replace(/\/$/, "")}/api/v1/admin/tsdb/snapshot`, { method: "POST", signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`snapshot failed: HTTP ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { data?: { name?: string } };
  const name = body.data?.name;
  if (!name) throw new Error("snapshot returned no name");
  const { stdout } = await run("docker", ["ps", "-q", "--filter", "label=com.docker.compose.service=prometheus"]);
  const container = stdout.trim().split(/\s+/)[0];
  if (!container) throw new Error("no running prometheus container");
  if (existsSync(destDir)) rmSync(destDir, { recursive: true, force: true });
  await run("docker", ["cp", `${container}:/prometheus/snapshots/${name}`, destDir], { maxBuffer: 64 * 1024 * 1024 });
  // The copy is what counts; free the space inside the container (best effort).
  await run("docker", ["exec", container, "rm", "-rf", `/prometheus/snapshots/${name}`]).catch(() => undefined);
}
