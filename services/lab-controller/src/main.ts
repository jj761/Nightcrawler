/**
 * Lab controller entry point: `pnpm lab:controller` (foreground) or spawned
 * detached by `pnpm lab:up`. Binds 127.0.0.1:7070 only.
 */
import { writeFileSync } from "node:fs";
import {
  DeployRegistry,
  FaultInjector,
  TARGET_SERVICES,
  buildCodeImage,
  containerStatus,
  composeAsync,
  createDocker,
  dockerLabOps,
  findServiceContainer,
  labUrlsFromEnv,
  readScenarios,
  setUsers,
  startPoisoner,
  labPaths,
  listLabContainers,
  mustSucceed,
  readEventLog,
  runtimeConfig,
  serviceBaseConfig,
  startEventRecorder,
} from "@ns/lab";
import { findRepoRoot, loadDotEnv } from "@ns/shared/node";
import { createControllerApp } from "./app.ts";

const root = findRepoRoot();
loadDotEnv(root);
const paths = labPaths(root);
const token = process.env.NS_LAB_TOKEN ?? "";
if (!token || token === "change-me") {
  console.error("NS_LAB_TOKEN is not set in .env (or is still change-me)");
  process.exit(1);
}
const url = new URL(process.env.LAB_CONTROLLER_URL ?? "http://127.0.0.1:7070");

const docker = createDocker();
const stopEvents = startEventRecorder(docker, paths.dockerEventsLog);

const buildCode = async (service: string, patch: string) =>
  buildCodeImage(paths, service, patch, (await serviceBaseConfig(paths, service)).image);

const registry = new DeployRegistry({
  overridesFile: paths.deployOverrides,
  logFile: paths.deploysLog,
  services: TARGET_SERVICES,
  baseConfig: (service) => serviceBaseConfig(paths, service),
  buildCode,
  apply: async (service) => {
    mustSucceed(await composeAsync(paths, ["up", "-d", "--no-deps", "--wait", "--wait-timeout", "120", service]), `compose up ${service}`);
  },
});

const labOps = dockerLabOps(paths, docker, registry, buildCode);
const faults = new FaultInjector(
  paths.activeFaults,
  labOps,
  {
    poison: (injection) =>
      startPoisoner({
        storeUrl: labUrlsFromEnv().store,
        injection,
        onError: (e) => console.error(`poisoner: ${e.message}`),
      }),
  },
);
const leftover = faults.active();
if (leftover.length > 0) {
  console.error(`active faults from an earlier run: ${leftover.map((f) => f.scenarioId).join(", ")} (POST /faults/revert to clean up)`);
}

const app = createControllerApp({
  token,
  targets: TARGET_SERVICES,
  registry,
  events: () => readEventLog(paths.dockerEventsLog),
  config: (service, version) => runtimeConfig(docker, service, version),
  containers: async () => {
    const log = readEventLog(paths.dockerEventsLog);
    const starts = (service: string, since: number) =>
      log.filter((e) => e.service === service && e.role !== "chaos" && e.action === "start" && Date.parse(e.at) >= since - 1000).length;
    const views = await Promise.all(TARGET_SERVICES.map((s) => containerStatus(docker, s, starts)));
    return views.filter((v): v is NonNullable<typeof v> => v !== undefined);
  },
  restart: async (service) => {
    const c = await findServiceContainer(docker, service);
    if (!c) throw new Error(`${service} has no container`);
    const container = docker.getContainer(c.id);
    if (c.state === "paused") await container.unpause();
    await container.restart({ t: 10 });
  },
  faults,
  scenario: (id) => readScenarios(paths.scenariosGenerated).find((s) => s.id === id),
  setLoad: (users, fresh) => setUsers(labOps, users, { fresh: fresh ?? false }),
  health: async () => {
    try {
      await docker.ping();
      const all = await listLabContainers(docker);
      return { docker: "ok", containers: { total: all.length, running: all.filter((c) => c.state === "running").length } };
    } catch {
      return { docker: "down", containers: { total: 0, running: 0 } };
    }
  },
});

const server = app.listen(Number(url.port || 7070), "127.0.0.1", () => {
  writeFileSync(paths.controllerPid, String(process.pid));
  console.log(`lab controller on http://127.0.0.1:${url.port || 7070} (pid ${process.pid})`);
});

const shutdown = () => {
  stopEvents();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
