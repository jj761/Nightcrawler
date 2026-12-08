/**
 * `pnpm doctor`: check prerequisites. Credential values are never printed.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { findRepoRoot } from "@ns/shared/node";

type Level = "ok" | "warn" | "fail";
interface Check {
  name: string;
  level: Level;
  detail: string;
}

const PORTS: ReadonlyArray<[number, string]> = [
  [4000, "api"],
  [5173, "web"],
  [5433, "postgres"],
  [7070, "lab-controller"],
  [8080, "store"],
  [9090, "prometheus"],
  [9093, "alertmanager"],
  [9200, "opensearch"],
  [9417, "docker-exporter"],
  [16686, "jaeger"],
];

/** Run a fixed, constant command line (no user input) and capture stdout. */
function run(cmd: string, args: string[]): { ok: boolean; out: string } {
  // On Windows, pnpm/ant are .cmd shims that need a shell; pass one command
  // string rather than an args array (Node deprecates args + shell).
  const r =
    platform() === "win32"
      ? spawnSync([cmd, ...args.map((a) => (/\s/.test(a) ? `"${a}"` : a))].join(" "), {
          encoding: "utf8",
          shell: true,
          timeout: 20_000,
        })
      : spawnSync(cmd, args, { encoding: "utf8", timeout: 20_000 });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() };
}

function major(version: string): number {
  return Number.parseInt(version.replace(/^v/, "").split(".")[0] ?? "0", 10);
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    srv.listen(port, "127.0.0.1");
  });
}

async function main(): Promise<void> {
  const checks: Check[] = [];
  const root = findRepoRoot();

  const node = process.versions.node;
  checks.push({
    name: "node",
    level: major(node) >= 22 ? "ok" : "fail",
    detail: `v${node} (need ≥ 22)`,
  });

  const pnpm = run("pnpm", ["--version"]);
  checks.push({
    name: "pnpm",
    level: pnpm.ok && major(pnpm.out) >= 9 ? "ok" : "fail",
    detail: pnpm.ok ? `${pnpm.out} (need ≥ 9)` : "not found",
  });

  const docker = run("docker", ["info", "--format", "{{json .}}"]);
  if (!docker.ok) {
    checks.push({
      name: "docker",
      level: "fail",
      detail: "not installed or not running (see Prerequisites in the README)",
    });
  } else {
    const info = JSON.parse(docker.out) as {
      ServerVersion?: string;
      MemTotal?: number;
      NCPU?: number;
    };
    const memGb = (info.MemTotal ?? 0) / 1024 ** 3;
    checks.push({ name: "docker", level: "ok", detail: `server ${info.ServerVersion ?? "?"}` });
    checks.push({
      name: "docker memory",
      level: memGb >= 9 ? "ok" : "warn",
      detail: `${memGb.toFixed(1)} GB, ${info.NCPU ?? "?"} CPUs (lab needs ≥ 9 GB, see H2)`,
    });
  }

  if (platform() === "win32") {
    const wslconfig = join(homedir(), ".wslconfig");
    checks.push({
      name: ".wslconfig",
      level: existsSync(wslconfig) ? "ok" : "warn",
      detail: existsSync(wslconfig)
        ? "present"
        : "missing: create it with memory=10GB (see Prerequisites in the README)",
    });
  }

  checks.push({
    name: ".env",
    level: existsSync(join(root, ".env")) ? "ok" : "warn",
    detail: existsSync(join(root, ".env")) ? "present" : "missing: copy .env.example to .env",
  });

  // Credentials: report presence only, never the value.
  let creds: Check;
  if (process.env.ANTHROPIC_API_KEY) {
    creds = { name: "claude credentials", level: "ok", detail: "ANTHROPIC_API_KEY is set" };
  } else if (run("ant", ["auth", "status"]).ok) {
    creds = { name: "claude credentials", level: "ok", detail: "ant auth profile found" };
  } else {
    creds = {
      name: "claude credentials",
      level: "warn",
      detail: "none yet (needed from M5: run `ant auth login` or set ANTHROPIC_API_KEY)",
    };
  }
  checks.push(creds);

  for (const [port, what] of PORTS) {
    const free = await portFree(port);
    checks.push({
      name: `port ${port}`,
      level: free ? "ok" : "warn",
      detail: free ? `free (${what})` : `in use (${what})`,
    });
  }

  const icon: Record<Level, string> = { ok: "✔", warn: "!", fail: "✖" };
  const width = Math.max(...checks.map((c) => c.name.length));
  for (const c of checks) console.log(`${icon[c.level]}  ${c.name.padEnd(width)}  ${c.detail}`);

  const failed = checks.filter((c) => c.level === "fail").length;
  const warned = checks.filter((c) => c.level === "warn").length;
  console.log(`\n${failed} failing, ${warned} warnings`);
  if (failed > 0) process.exitCode = 1;
}

await main();
