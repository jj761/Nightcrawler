/** `pnpm lab:*` entry point (M1). */
import { spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  composeAsync,
  composeSync,
  createDocker,
  fetchDemo,
  generateLabFiles,
  HELPER_IMAGE,
  execAsync,
  labPaths,
  labUrlsFromEnv,
  listDemoServices,
  listLabContainers,
  mustSucceed,
  waitForLab,
  type CheckResult,
} from "@ns/lab";
import { findRepoRoot, loadDotEnv } from "@ns/shared/node";
import { discover } from "./lab-discover.ts";

const root = findRepoRoot();
loadDotEnv(root);
const paths = labPaths(root);
const controllerUrl = process.env.LAB_CONTROLLER_URL ?? "http://127.0.0.1:7070";
const log = (s: string) => console.error(s);

function prepare(): void {
  fetchDemo(paths, log);
  generateLabFiles(paths, {
    demoServices: listDemoServices(paths),
    webhookToken: process.env.NS_WEBHOOK_TOKEN ?? "",
  });
}

function readPid(): number | undefined {
  if (!existsSync(paths.controllerPid)) return undefined;
  const pid = Number.parseInt(readFileSync(paths.controllerPid, "utf8"), 10);
  return Number.isFinite(pid) ? pid : undefined;
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function controllerHealthy(): Promise<boolean> {
  try {
    const r = await fetch(`${controllerUrl}/health`, { signal: AbortSignal.timeout(3000) });
    return r.status === 200;
  } catch {
    return false;
  }
}

async function startController(): Promise<void> {
  if (alive(readPid()) && (await controllerHealthy())) {
    log("lab controller already running");
    return;
  }
  const out = openSync(paths.controllerLog, "a");
  const child = spawn(process.execPath, ["--import", "tsx", join("services", "lab-controller", "src", "main.ts")], {
    cwd: root,
    detached: true,
    stdio: ["ignore", out, out],
    windowsHide: true,
  });
  child.unref();
  for (let i = 0; i < 60; i++) {
    if (await controllerHealthy()) {
      log(`lab controller started (pid ${child.pid}, log bench-data/lab/controller.log)`);
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("lab controller did not become healthy within 30s (see bench-data/lab/controller.log)");
}

function stopController(): void {
  const pid = readPid();
  if (alive(pid)) {
    process.kill(pid as number);
    log(`lab controller stopped (pid ${pid})`);
  }
  rmSync(paths.controllerPid, { force: true });
}

function printChecks(results: CheckResult[]): void {
  const w = Math.max(...results.map((r) => r.name.length));
  for (const r of results) console.log(`${r.ok ? "✔" : "…"}  ${r.name.padEnd(w)}  ${r.detail}`);
}

const commands: Record<string, () => void | Promise<void>> = {
  fetch: () => void fetchDemo(paths, log),
  gen: prepare,
  discover: async () => {
    prepare();
    await discover(root, log);
  },
  config: () => {
    prepare();
    process.stdout.write(mustSucceed(composeSync(paths, ["config"]), "docker compose config").stdout);
  },
  pull: async () => {
    prepare();
    mustSucceed(await composeAsync(paths, ["pull", "--ignore-pull-failures"], true), "docker compose pull");
    mustSucceed(await composeAsync(paths, ["build", "ns-docker-exporter"], true), "docker compose build");
    mustSucceed(await execAsync("docker", ["pull", HELPER_IMAGE], { inherit: true }), `docker pull ${HELPER_IMAGE}`);
  },
  up: async () => {
    prepare();
    // Our exporter is the one image built locally; rebuilding is a cached no-op unless it changed.
    mustSucceed(await composeAsync(paths, ["build", "ns-docker-exporter"]), "docker compose build ns-docker-exporter");
    log("starting the lab (the first start pulls ~6 GB of images) …");
    mustSucceed(await composeAsync(paths, ["up", "-d", "--remove-orphans"], true), "docker compose up");
    await startController();
    log("waiting for the lab to become healthy (up to 10 min) …");
    let last = "";
    const { ok, results } = await waitForLab(paths, {
      urls: labUrlsFromEnv(),
      onProgress: (r) => {
        const pending = r.filter((c) => !c.ok).map((c) => c.name).join(", ");
        if (pending && pending !== last) log(`  waiting on: ${pending}`);
        last = pending;
      },
    });
    printChecks(results);
    if (!ok) throw new Error("lab is not healthy (see the checks above)");
    console.log("\nlab healthy: store http://127.0.0.1:8080 · prometheus :9090 · jaeger :16686/jaeger/ui · alertmanager :9093");
  },
  down: async () => {
    stopController();
    mustSucceed(await composeAsync(paths, ["down", "--volumes", "--remove-orphans"], true), "docker compose down");
  },
  status: async () => {
    const containers = await listLabContainers(createDocker());
    const w = Math.max(10, ...containers.map((c) => c.service.length));
    console.log(`${"SERVICE".padEnd(w)}  ${"ROLE".padEnd(8)}  STATE`);
    for (const c of containers) console.log(`${c.service.padEnd(w)}  ${c.role.padEnd(8)}  ${c.state}`);
    const pid = readPid();
    console.log(`\ncontroller: ${alive(pid) && (await controllerHealthy()) ? `running (pid ${pid})` : "not running"}`);
    if (containers.length > 0) {
      const { results } = await waitForLab(paths, { urls: labUrlsFromEnv(), timeoutMs: 0 });
      console.log("");
      printChecks(results);
    }
  },
  "controller:restart": async () => {
    stopController();
    await new Promise((r) => setTimeout(r, 1000));
    await startController();
  },
  controller: async () => {
    stopController();
    await import("../services/lab-controller/src/main.ts");
  },
};

const sub = process.argv[2] ?? "";
const cmd = commands[sub];
if (!cmd) {
  console.error(`usage: tsx scripts/lab.ts <${Object.keys(commands).join("|")}>`);
  process.exit(64);
}
try {
  await cmd();
} catch (e) {
  console.error(`lab:${sub}: ${(e as Error).message}`);
  process.exitCode = 1;
}
