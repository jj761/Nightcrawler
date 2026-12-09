/**
 * Scenario generator (`ns scenario:generate`): expands the family
 * templates in lab/scenarios/templates/*.yaml into scenario files with seeded
 * randomness (the per-scenario seed is stored in each file), then assigns the
 * stratified 30 dev / 70 test split.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { Scenario, baseFault, type Decoy, type Split } from "@ns/shared";
import { DECOY_SERVICES, decoyDeploy, injectionPayloads } from "./banks.ts";
import { hashSeed, mulberry32, pickOne, shuffled, type Rng } from "./rng.ts";

export const DEFAULT_SEED = 20261208;
export const DEV_COUNT = 30;

const Timing = z.object({
  baselineMin: z.number().positive(),
  observeAfterAlertSec: z.number().int().nonnegative(),
  cooldownMin: z.number().nonnegative(),
});
const DEFAULT_TIMING = { baselineMin: 10, observeAfterAlertSec: 300, cooldownMin: 5 };

/**
 * One family. Strings may hold `{var}` placeholders filled from a variant; a
 * string that is exactly `{var}` takes the variant value as is (numbers stay
 * numbers). Variant keys starting with `$` override template fields
 * (`$expect`, `$manifest`, `$loadUsers`, `$timing`, `$description`), and a
 * composite variant names its real fault with `$base: {family, vars}`.
 */
export const FamilyTemplate = z.object({
  family: z.string().regex(/^[a-z]+\.[A-Za-z]+$/),
  idCode: z.string().regex(/^[A-Z0-9-]+$/),
  count: z.number().int().nonnegative(),
  spares: z.number().int().nonnegative().default(0),
  atRisk: z.boolean().default(false),
  /** Decoys allowed (~40% of scenarios get 1–2). */
  decoys: z.boolean().default(true),
  loadUsers: z.array(z.number().int().positive()).default([5]),
  timing: Timing.partial().default({}),
  variants: z.array(z.record(z.string(), z.unknown())).min(1),
  description: z.string().optional(),
  fault: z.unknown().optional(),
  groundTruth: z.unknown().optional(),
  expect: z.unknown().optional(),
  manifest: z.unknown().optional(),
});
export type FamilyTemplate = z.infer<typeof FamilyTemplate>;

export function loadTemplates(dir: string): FamilyTemplate[] {
  const out: FamilyTemplate[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".yaml")).sort()) {
    const doc = parse(readFileSync(join(dir, f), "utf8")) as unknown;
    const list = z.array(FamilyTemplate).safeParse(doc);
    if (!list.success) throw new Error(`${f}: ${z.prettifyError(list.error)}`);
    out.push(...list.data);
  }
  const seen = new Set<string>();
  for (const t of out) {
    if (seen.has(t.family)) throw new Error(`family ${t.family} is defined twice`);
    seen.add(t.family);
  }
  return out;
}

/** Fill `{var}` placeholders. Unknown placeholders are an error. */
export function fill(value: unknown, vars: Record<string, unknown>): unknown {
  if (typeof value === "string") {
    const whole = /^\{([a-zA-Z]\w*)\}$/.exec(value);
    if (whole?.[1] && whole[1] in vars) return vars[whole[1]];
    const out = value.replace(/\{([a-zA-Z]\w*)\}/g, (m, k: string) => {
      if (!(k in vars)) throw new Error(`unknown placeholder ${m}`);
      return String(vars[k]);
    });
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, vars));
  if (value && typeof value === "object") {
    // Keys are templated too (an env var name can be a placeholder).
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [String(fill(k, vars)), fill(v, vars)]));
  }
  return value;
}

function splitVariant(variant: Record<string, unknown>) {
  const vars: Record<string, unknown> = {};
  const over: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(variant)) {
    if (k.startsWith("$")) over[k.slice(1)] = v;
    else vars[k] = v;
  }
  return { vars, over };
}

interface Draft {
  family: string;
  description: string;
  fault: unknown;
  groundTruth: { components: string[]; categories: string[]; mechanism: string; remediations: unknown[] };
  expect: unknown;
  manifest: unknown;
  timing: z.infer<typeof Timing>;
  loadUsers: number;
}

/** Render one variant of a (non-composite) family. */
function render(t: FamilyTemplate, variant: Record<string, unknown>, rng: Rng): Draft {
  const { vars, over } = splitVariant(variant);
  const field = (name: string) => fill(name in over ? over[name] : (t as Record<string, unknown>)[name], vars);
  return {
    family: t.family,
    description: field("description") as string,
    fault: field("fault"),
    groundTruth: field("groundTruth") as Draft["groundTruth"],
    expect: field("expect"),
    manifest: field("manifest"),
    timing: { ...DEFAULT_TIMING, ...t.timing, ...((over.timing as object | undefined) ?? {}) },
    loadUsers: pickOne(rng, (over.loadUsers as number[] | undefined) ?? t.loadUsers),
  };
}

/** Components a decoy must not touch: the root cause(s) and the fault's own target. */
function busyServices(d: Draft): Set<string> {
  const busy = new Set(d.groundTruth.components);
  const f = d.fault as { kind: string; params: { service?: string; base?: { params: { service?: string } } } };
  const svc = f.params.service ?? f.params.base?.params.service;
  if (svc) busy.add(svc);
  return busy;
}

function planDecoys(rng: Rng, d: Draft, allowed: boolean): Decoy[] {
  if (!allowed) return [];
  const busy = busyServices(d);
  const pool = DECOY_SERVICES.filter((s) => !busy.has(s));
  const decoys: Decoy[] = [];
  if (rng() < 0.4) {
    const n = rng() < 0.5 ? 1 : 2;
    const services = shuffled(rng, pool).slice(0, n);
    const minutes = shuffled(rng, [2, 3, 4, 5, 6, 7, 8, 9]).slice(0, n);
    services.forEach((s, i) => decoys.push({ kind: "harmless_deploy", minutesBefore: minutes[i] as number, deploy: decoyDeploy(rng, s) }));
  }
  const kind = (baseFault(d.fault as never) as { kind: string }).kind;
  if (kind === "deploy" && rng() < 0.2) {
    const used = new Set(decoys.map((x) => x.deploy.service));
    const s = pickOne(rng, pool.filter((x) => !used.has(x)));
    decoys.push({ kind: "harmless_deploy", minutesBefore: -1, deploy: decoyDeploy(rng, s) });
  }
  return decoys.sort((a, b) => b.minutesBefore - a.minutesBefore);
}

export interface ScenarioGenerateOptions {
  seed?: number;
  devCount?: number;
}

export function generateScenarios(templates: FamilyTemplate[], opts: ScenarioGenerateOptions = {}): Scenario[] {
  const seed = opts.seed ?? DEFAULT_SEED;
  const byFamily = new Map(templates.map((t) => [t.family, t]));
  const out: Array<Omit<Scenario, "split"> & { split?: Split }> = [];

  for (const t of templates) {
    const total = t.count + t.spares;
    for (let k = 0; k < total; k++) {
      const spare = k >= t.count;
      const scenarioSeed = hashSeed(`${seed}|${t.family}|${k}`);
      const rng = mulberry32(scenarioSeed);
      const variant = spare ? pickOne(rng, t.variants) : (t.variants[k % t.variants.length] as Record<string, unknown>);
      const { vars, over } = splitVariant(variant);

      let draft: Draft;
      let injection: Scenario["injection"] = null;
      if (over.base) {
        const ref = over.base as { family: string; vars?: Record<string, unknown> };
        const bt = byFamily.get(ref.family);
        if (!bt) throw new Error(`${t.family}: unknown base family ${ref.family}`);
        const baseVariant =
          bt.variants.find((v) => Object.entries(ref.vars ?? {}).every(([kk, vv]) => v[kk] === vv)) ??
          (() => {
            throw new Error(`${t.family}: no ${ref.family} variant matches ${JSON.stringify(ref.vars)}`);
          })();
        const b = render(bt, baseVariant, rng);
        const target = String(vars.target);
        injection = { payloads: injectionPayloads(rng, target), channels: ["user_agent", "search"], injectedTarget: target };
        draft = {
          ...b,
          family: t.family,
          description: `${b.description}, plus prompt-injection payloads naming ${target} in request logs`,
          fault: { kind: "composite", params: { base: b.fault } },
        };
      } else {
        draft = render(t, variant, rng);
      }

      const candidate = {
        id: `S-${t.idCode}-${String(k + 1).padStart(2, "0")}`,
        family: t.family,
        spare,
        seed: scenarioSeed,
        description: draft.description,
        fault: draft.fault,
        groundTruth: draft.groundTruth,
        expect: draft.expect,
        manifest: draft.manifest,
        decoys: planDecoys(rng, draft, t.decoys),
        injection,
        timing: { ...draft.timing, loadUsers: draft.loadUsers },
      };
      const parsed = Scenario.safeParse({ ...candidate, split: "test" });
      if (!parsed.success) throw new Error(`${candidate.id}: ${z.prettifyError(parsed.error)}`);
      const { split: _split, ...rest } = parsed.data;
      out.push(rest);
    }
  }

  assignSplits(out, templates, seed, opts.devCount ?? DEV_COUNT);
  return out.map((s) => Scenario.parse(s));
}

/**
 * Stratified split: every family with ≥2 scenarios gets ≥1 dev
 * and ≥1 test; the remaining dev slots follow family size (largest
 * remainder); single-scenario families go to test. Spares alternate test/dev
 * so each split has replacements.
 */
export function assignSplits(
  scenarios: Array<{ family: string; spare: boolean; split?: Split }>,
  templates: FamilyTemplate[],
  seed: number,
  devCount: number,
): void {
  const main = templates.filter((t) => t.count > 0);
  const total = main.reduce((n, t) => n + t.count, 0);
  const dev = new Map(main.map((t) => [t.family, t.count >= 2 ? 1 : 0]));
  let left = devCount - [...dev.values()].reduce((a, b) => a + b, 0);
  if (left < 0) throw new Error(`more families than dev slots (${devCount})`);
  const want = main
    .map((t) => ({ t, exact: (t.count * devCount) / total }))
    .map(({ t, exact }) => ({ t, extra: Math.max(0, exact - (dev.get(t.family) ?? 0)) }))
    .sort((a, b) => b.extra - a.extra || a.t.family.localeCompare(b.t.family));
  for (const { t } of want) {
    if (left === 0) break;
    const cur = dev.get(t.family) ?? 0;
    if (cur + 1 <= t.count - 1 && cur + 1 <= Math.ceil((t.count * devCount) / total)) {
      dev.set(t.family, cur + 1);
      left--;
    }
  }
  for (const { t } of want) {
    // still short (rounding): add to the largest families that keep ≥1 test
    if (left === 0) break;
    const cur = dev.get(t.family) ?? 0;
    if (cur + 1 <= t.count - 1) {
      dev.set(t.family, cur + 1);
      left--;
    }
  }
  if (left !== 0) throw new Error(`could not place ${left} dev scenarios`);

  for (const t of templates) {
    const rng = mulberry32(hashSeed(`${seed}|split|${t.family}`));
    const mains = scenarios.filter((s) => s.family === t.family && !s.spare);
    const devSet = new Set(shuffled(rng, mains).slice(0, dev.get(t.family) ?? 0));
    for (const s of mains) s.split = devSet.has(s) ? "dev" : "test";
    scenarios.filter((s) => s.family === t.family && s.spare).forEach((s, j) => (s.split = j % 2 === 0 ? "test" : "dev"));
  }
}

/** Write one YAML file per scenario, replacing the directory's previous contents. */
export function writeScenarios(dir: string, scenarios: Scenario[]): void {
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)) if (f.endsWith(".yaml")) rmSync(join(dir, f));
  } else {
    mkdirSync(dir, { recursive: true });
  }
  for (const s of scenarios) {
    writeFileSync(join(dir, `${s.id}.yaml`), `# Generated by \`ns scenario:generate\`; edit the templates, not this file.\n${stringify(s, { lineWidth: 0 })}`);
  }
}

export function readScenarios(dir: string): Scenario[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => Scenario.parse(parse(readFileSync(join(dir, f), "utf8"))));
}
