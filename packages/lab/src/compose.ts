/**
 * Builds `docker compose` invocations for the lab: the pinned demo's own file
 * and env-file layers (read from its Makefile, never hard-coded) plus our
 * overrides on top.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { execAsync, execSync, mustSucceed, type ExecResult } from "./exec.ts";
import type { BaseServiceConfig } from "./deploys.ts";
import type { LabPaths } from "./paths.ts";

export const LAB_PROJECT_NAME = "nightshift-lab";

/** Parse `NAME=value` / `NAME ?= value` assignments from a Makefile. */
export function parseMakeVars(makefile: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const raw of makefile.split(/\r?\n/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*(\?=|:=|=)\s*(.*)$/.exec(raw);
    if (!m) continue;
    const [, name, op, value] = m;
    if (!name || value === undefined) continue;
    if (op === "?=" && vars.has(name)) continue;
    vars.set(name, value.replace(/\s+#.*$/, "").trim());
  }
  return vars;
}

/** Expand `$(VAR)` references recursively. Unknown variables expand to "". */
export function expandMakeVar(vars: Map<string, string>, name: string, depth = 0): string {
  if (depth > 20) throw new Error(`Makefile variable recursion too deep at ${name}`);
  const value = vars.get(name) ?? "";
  return value.replace(/\$\(([A-Za-z_][A-Za-z0-9_]*)\)/g, (_m, inner: string) =>
    expandMakeVar(vars, inner, depth + 1),
  );
}

export interface DemoComposeLayers {
  /** e.g. ["--env-file", ".env", "--env-file", ".env.override"] (relative to the demo dir) */
  envArgs: string[];
  /** e.g. ["-f", "compose.yaml", "-f", "compose.full.yaml", …] (relative to the demo dir) */
  fileArgs: string[];
}

/** Read the `start` target's env files and compose files from the demo's Makefile. */
export function readDemoLayers(demoDir: string): DemoComposeLayers {
  const vars = parseMakeVars(readFileSync(join(demoDir, "Makefile"), "utf8"));
  const envArgs = expandMakeVar(vars, "DOCKER_COMPOSE_ENV").split(/\s+/).filter(Boolean);
  const fileArgs = expandMakeVar(vars, "DOCKER_COMPOSE_FILES").split(/\s+/).filter(Boolean);
  if (!fileArgs.includes("compose.yaml")) {
    throw new Error(`Could not read DOCKER_COMPOSE_FILES from ${demoDir}/Makefile (got: ${fileArgs.join(" ")})`);
  }
  return { envArgs, fileArgs };
}

/** Forward-slash absolute path, safe inside compose files on Windows and Linux. */
export function composePath(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Environment passed to every compose invocation (used for `${NS_*}` interpolation in our overrides). */
export function composeEnv(paths: LabPaths, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...base,
    NS_ROOT: composePath(paths.root),
    NS_LAB_DIR: composePath(join(paths.root, "lab")),
    NS_BENCH_LAB_DIR: composePath(paths.benchLab),
  };
}

/** The full argument prefix: `compose -p … --project-directory … --env-file … -f …`. */
export function composeBaseArgs(
  paths: LabPaths,
  layers: DemoComposeLayers = readDemoLayers(paths.demoDir),
  opts: { deployOverrides?: boolean } = {},
): string[] {
  const resolveDemo = (args: string[]) =>
    args.map((a, i) => (i > 0 && (args[i - 1] === "-f" || args[i - 1] === "--env-file") ? composePath(join(paths.demoDir, a)) : a));
  return [
    "compose",
    "-p",
    LAB_PROJECT_NAME,
    "--project-directory",
    composePath(paths.demoDir),
    ...resolveDemo(layers.envArgs),
    "--env-file",
    composePath(join(paths.composeDir, "nightshift.env")),
    ...resolveDemo(layers.fileArgs),
    "-f",
    composePath(paths.staticOverride),
    "-f",
    composePath(paths.labelsOverride),
    ...(opts.deployOverrides === false ? [] : ["-f", composePath(paths.deployOverrides)]),
  ];
}

export function composeSync(paths: LabPaths, args: string[]): ExecResult {
  return execSync("docker", [...composeBaseArgs(paths), ...args], { cwd: paths.demoDir, env: composeEnv(paths) });
}

export function composeAsync(paths: LabPaths, args: string[], inherit = false): Promise<ExecResult> {
  return execAsync("docker", [...composeBaseArgs(paths), ...args], {
    cwd: paths.demoDir,
    env: composeEnv(paths),
    inherit,
  });
}

/** Service names of the demo alone (without our overrides), from `docker compose config --services`. */
export function listDemoServices(paths: LabPaths): string[] {
  const layers = readDemoLayers(paths.demoDir);
  const r = mustSucceed(
    execSync("docker", ["compose", "--project-directory", ".", ...layers.envArgs, ...layers.fileArgs, "config", "--services"], {
      cwd: paths.demoDir,
    }),
    "docker compose config --services",
  );
  return r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
}

interface ComposeJsonService {
  image?: string;
  environment?: Record<string, string | null>;
  deploy?: { resources?: { limits?: { cpus?: number | string; memory?: number | string } } };
}

/** A service's config from the demo plus our static overrides, without deploy overrides. */
export async function serviceBaseConfig(paths: LabPaths, service: string): Promise<BaseServiceConfig> {
  const args = [...composeBaseArgs(paths, undefined, { deployOverrides: false }), "config", "--format", "json", service];
  const r = mustSucceed(
    await execAsync("docker", args, { cwd: paths.demoDir, env: composeEnv(paths) }),
    `docker compose config ${service}`,
  );
  const doc = JSON.parse(r.stdout) as { services?: Record<string, ComposeJsonService> };
  const svc = doc.services?.[service];
  if (!svc) throw new Error(`service ${service} not in compose config`);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(svc.environment ?? {})) env[k] = v ?? "";
  const lim = svc.deploy?.resources?.limits ?? {};
  const limits: BaseServiceConfig["limits"] = {};
  if (lim.cpus !== undefined) limits.cpus = String(lim.cpus);
  if (lim.memory !== undefined) limits.memory = String(lim.memory);
  return { image: svc.image ?? "", environment: env, limits };
}
