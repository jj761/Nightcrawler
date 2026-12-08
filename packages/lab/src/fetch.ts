import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { execSync, mustSucceed } from "./exec.ts";
import type { LabPaths } from "./paths.ts";

export const DemoLock = z.object({
  repo: z.string().url(),
  tag: z.string().min(1),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
});
export type DemoLock = z.infer<typeof DemoLock>;

export function readLock(paths: LabPaths): DemoLock {
  return DemoLock.parse(JSON.parse(readFileSync(paths.lockFile, "utf8")));
}

/** Clone the pinned demo (idempotent) and verify the checked-out SHA. */
export function fetchDemo(paths: LabPaths, log: (s: string) => void = console.log): DemoLock {
  const lock = readLock(paths);
  if (!existsSync(paths.demoDir)) {
    log(`cloning ${lock.repo} @ ${lock.tag} into lab/otel-demo …`);
    mustSucceed(
      execSync("git", [
        "-c",
        "core.autocrlf=false", // keep LF so shell scripts inside images still run
        "-c",
        "advice.detachedHead=false",
        "clone",
        "--depth",
        "1",
        "--branch",
        lock.tag,
        lock.repo,
        paths.demoDir,
      ]),
      "git clone",
    );
  }
  const head = mustSucceed(execSync("git", ["rev-parse", "HEAD"], { cwd: paths.demoDir }), "git rev-parse").stdout.trim();
  if (head !== lock.sha) {
    throw new Error(`lab/otel-demo is at ${head}, but demo.lock.json pins ${lock.sha}. Delete lab/otel-demo and re-run lab:fetch.`);
  }
  log(`otel-demo ${lock.tag} (${head.slice(0, 12)}) ready`);
  return lock;
}
