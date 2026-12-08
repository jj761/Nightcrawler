/**
 * Node-only helpers (filesystem). Import from "@ns/shared/node"; the main
 * entry point stays browser-safe for apps/web.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  BudgetsConfig,
  ModelsConfig,
  PricingConfig,
  applyEnvOverrides,
  type NightshiftConfig,
} from "./config.ts";

/** Walk up from `start` until the directory holding pnpm-workspace.yaml. */
export function findRepoRoot(start: string = process.cwd()): string {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`No pnpm-workspace.yaml found above ${start}`);
    dir = parent;
  }
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

/** Load config/*.json, validate it, and apply NS_* env overrides. */
export function loadConfig(
  root: string = findRepoRoot(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): NightshiftConfig {
  const base: NightshiftConfig = {
    pricing: PricingConfig.parse(readJson(join(root, "config", "pricing.json"))),
    models: ModelsConfig.parse(readJson(join(root, "config", "models.json"))),
    budgets: BudgetsConfig.parse(readJson(join(root, "config", "budgets.json"))),
  };
  return applyEnvOverrides(base, env);
}

/** Load `<root>/.env` into process.env if it exists (existing vars win). */
export function loadDotEnv(root: string = findRepoRoot()): void {
  const path = join(root, ".env");
  if (existsSync(path)) process.loadEnvFile(path);
}
