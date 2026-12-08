import { z } from "zod";
import { Effort, type Role } from "./taxonomy.ts";

export const ModelPrice = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite5m: z.number().nonnegative(),
  cacheWrite1h: z.number().nonnegative(),
});
export type ModelPrice = z.infer<typeof ModelPrice>;

export const PricingConfig = z.object({
  currency: z.literal("USD"),
  unit: z.literal("per_million_tokens"),
  source: z.string().url(),
  verifiedAt: z.string().nullable(),
  note: z.string().optional(),
  models: z.record(z.string(), ModelPrice),
});
export type PricingConfig = z.infer<typeof PricingConfig>;

export const RoleModel = z.object({ model: z.string().min(1), effort: Effort });
export type RoleModel = z.infer<typeof RoleModel>;

export const ModelsConfig = z.object({
  roles: z.object({
    lead: RoleModel,
    specialist: RoleModel,
    critic: RoleModel,
    judge: RoleModel,
  }),
});
export type ModelsConfig = z.infer<typeof ModelsConfig>;

export const BudgetsConfig = z.object({
  investigation: z.object({
    wallTimeSec: z.number().int().positive(),
    maxToolCalls: z.number().int().positive(),
    maxToolCallsPerSpecialistTask: z.number().int().positive(),
    maxCriticToolCalls: z.number().int().positive(),
    maxRounds: z.number().int().positive(),
    extraRoundsAfterChallenge: z.number().int().nonnegative(),
    maxCostUsd: z.number().positive(),
    warnAtFraction: z.number().gt(0).lt(1),
    maxSubmitNudges: z.number().int().nonnegative(),
  }),
  bench: z.object({
    maxCostUsd: z.number().positive(),
    stopOverrunFraction: z.number().nonnegative(),
    defaultCostPerInvestigationUsd: z.number().positive(),
    minRunsForMeasuredCost: z.number().int().positive(),
  }),
  tools: z.object({
    outputMaxChars: z.number().int().positive(),
    maxSeriesPoints: z.number().int().positive(),
    maxSeries: z.number().int().positive(),
    logLineMaxChars: z.number().int().positive(),
    maxParallelToolCalls: z.number().int().positive(),
  }),
});
export type BudgetsConfig = z.infer<typeof BudgetsConfig>;

export interface NightshiftConfig {
  pricing: PricingConfig;
  models: ModelsConfig;
  budgets: BudgetsConfig;
}

/** Map an LLM role to the models.json slot it uses. */
export function modelSlotForRole(role: Role): keyof ModelsConfig["roles"] {
  if (role === "lead" || role === "critic" || role === "judge") return role;
  return "specialist";
}

type Env = Readonly<Record<string, string | undefined>>;

function envNumber(env: Env, key: string): number | undefined {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${key} must be a number, got "${raw}"`);
  return n;
}

/** Apply the NS_* environment overrides from .env.example on top of the JSON config. */
export function applyEnvOverrides(config: NightshiftConfig, env: Env): NightshiftConfig {
  const roles = structuredClone(config.models.roles);
  const slots = [
    ["lead", "LEAD"],
    ["specialist", "SPECIALIST"],
    ["critic", "CRITIC"],
    ["judge", "JUDGE"],
  ] as const;
  for (const [slot, suffix] of slots) {
    const model = env[`NS_MODEL_${suffix}`];
    if (model) roles[slot].model = model;
    const effort = env[`NS_EFFORT_${suffix}`];
    if (effort) roles[slot].effort = Effort.parse(effort);
  }
  const budgets = structuredClone(config.budgets);
  const perInv = envNumber(env, "NS_MAX_COST_PER_INVESTIGATION_USD");
  if (perInv !== undefined) budgets.investigation.maxCostUsd = perInv;
  const bench = envNumber(env, "NS_BENCH_MAX_COST_USD");
  if (bench !== undefined) budgets.bench.maxCostUsd = bench;

  return {
    pricing: config.pricing,
    models: ModelsConfig.parse({ roles }),
    budgets: BudgetsConfig.parse(budgets),
  };
}
