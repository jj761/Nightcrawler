/**
 * Recording campaigns (PLAN §7.1): scenarios run one after another in a
 * running lab, each validated inline by the M2 runner. A bundle is written
 * only for a valid run; an invalid one queues a spare of the same family and
 * split. State lives in bench-data/campaigns/<name>/state.json so an aborted
 * campaign resumes at the next unrecorded scenario.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Backends, Scenario } from "@ns/shared";
import { validateScenario, type ValidateDeps, type ValidationResult } from "@ns/lab";
import { computeTopology, type Edge } from "@ns/prepass";
import { writeBundle } from "../bundle/io.ts";
import { BUNDLE_SCHEMA_VERSION, bundleId } from "../bundle/manifest.ts";
import { AlertTimeline, exportLogs, TraceCollector } from "./collect.ts";

const MIN = 60_000;

export interface CampaignEntry {
  status: "recorded" | "invalid";
  reason?: string;
  bundle?: string;
  spareFor?: string;
  at: string;
}

export interface CampaignState {
  name: string;
  split: "dev" | "test";
  createdAt: string;
  /** Scenario ids in run order; spares are appended when queued. */
  queue: string[];
  spareFor: Record<string, string>;
  results: Record<string, CampaignEntry>;
  snapshot?: { dir: string; at: string };
}

export interface CampaignPaths {
  campaignsRoot: string;
  bundlesRoot: string;
}

export interface RecorderDeps {
  validate: ValidateDeps;
  /** Scrubbed live backends. */
  backends: Backends;
  staticEdges: ReadonlyArray<{ from: string; to: string }>;
  demo: { tag: string; sha: string };
  log(line: string): void;
  /** Take the end-of-campaign Prometheus snapshot into `dir`. */
  snapshot(dir: string): Promise<void>;
  /** How often to poll alerts and pull traces while a scenario runs. */
  alertPollMs?: number;
  tracePullMs?: number;
}

export function campaignDir(p: CampaignPaths, name: string): string {
  return join(p.campaignsRoot, name);
}

function statePath(p: CampaignPaths, name: string): string {
  return join(campaignDir(p, name), "state.json");
}

export function readState(p: CampaignPaths, name: string): CampaignState | undefined {
  const f = statePath(p, name);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as CampaignState) : undefined;
}

export function writeState(p: CampaignPaths, s: CampaignState): void {
  const dir = campaignDir(p, s.name);
  mkdirSync(dir, { recursive: true });
  const f = statePath(p, s.name);
  writeFileSync(`${f}.tmp`, `${JSON.stringify(s, null, 2)}\n`);
  renameSync(`${f}.tmp`, f);
}

/** Every scenario id any campaign has queued (so a spare is never used twice). */
export function idsInAnyCampaign(p: CampaignPaths): Set<string> {
  const used = new Set<string>();
  if (!existsSync(p.campaignsRoot)) return used;
  for (const d of readdirSync(p.campaignsRoot)) {
    const f = join(p.campaignsRoot, d, "state.json");
    if (existsSync(f)) for (const id of (JSON.parse(readFileSync(f, "utf8")) as CampaignState).queue) used.add(id);
  }
  return used;
}

/** Non-spare scenarios of a split, sorted, optionally one shard k of n. */
export function selectScenarios(all: Scenario[], split: "dev" | "test", shard?: { k: number; n: number }): Scenario[] {
  const list = all.filter((s) => s.split === split && !s.spare).sort((a, b) => a.id.localeCompare(b.id));
  return shard ? list.filter((_, i) => i % shard.n === shard.k - 1) : list;
}

export function pickSpare(all: Scenario[], failed: Scenario, used: Set<string>): Scenario | undefined {
  return all
    .filter((s) => s.spare && s.family === failed.family && s.split === failed.split && !used.has(s.id))
    .sort((a, b) => a.id.localeCompare(b.id))[0];
}

export function initState(name: string, split: "dev" | "test", ids: string[], now: Date): CampaignState {
  return { name, split, createdAt: now.toISOString(), queue: [...ids], spareFor: {}, results: {} };
}

/** Next queued id without a result. */
export function nextPending(s: CampaignState): string | undefined {
  return s.queue.find((id) => !s.results[id]);
}

interface Capture {
  visibleFrom?: number;
  alertFiredAt?: number;
  investigationNow?: number;
  observedAt?: number;
  atNow?: Promise<{ containers: Awaited<ReturnType<Backends["containers"]["list"]>>; configs: NonNullable<Awaited<ReturnType<Backends["configs"]["get"]>>>[]; topology: Edge[] }>;
}

/**
 * Retry a capture step a few times. A frozen container can make a single
 * lab call time out (seen once on a hang scenario), which used to lose the
 * whole bundle. The error names the step that kept failing.
 */
export async function withRetry<T>(what: string, f: () => Promise<T>, sleep: (ms: number) => Promise<void>, tries = 4, gapMs = 10_000): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await f();
    } catch (e) {
      last = e;
      if (i < tries - 1) await sleep(gapMs);
    }
  }
  throw new Error(`${what}: ${last instanceof Error ? last.message : String(last)}`);
}

/** Record one scenario. Returns the validation result and the bundle dir when one was written. */
export async function recordScenario(
  s: Scenario,
  campaign: string,
  p: CampaignPaths,
  deps: RecorderDeps,
): Promise<{ result: ValidationResult; bundle?: string }> {
  const b = deps.backends;
  const now = () => deps.validate.now().getTime();
  const cap: Capture = {};
  const timeline = new AlertTimeline();
  let traces: TraceCollector | undefined;
  let stop = false;
  let poller: Promise<void> | undefined;

  const poll = async () => {
    let lastPull = now();
    while (!stop) {
      try {
        timeline.observe(await b.alerts.list(now() - 24 * 3_600_000, now()), now());
        if (traces && now() - lastPull >= (deps.tracePullMs ?? 2 * MIN)) {
          lastPull = now();
          await traces.pull(lastPull - 30_000);
        }
      } catch (e) {
        deps.log(`  recorder poll: ${(e as Error).message}`);
      }
      const until = now() + (deps.alertPollMs ?? 15_000);
      while (!stop && now() < until) await deps.validate.sleep(Math.min(1000, until - now()));
    }
  };

  const result = await validateScenario(s, deps.validate, {
    hooks: {
      onBaselineStart(at) {
        cap.visibleFrom = at.getTime();
        traces = new TraceCollector(b, cap.visibleFrom);
        poller = poll();
      },
      onAlert(firedAt) {
        cap.alertFiredAt = firedAt.getTime();
        const inv = cap.alertFiredAt + 60_000;
        cap.investigationNow = inv;
        cap.atNow = (async () => {
          const wait = inv - now();
          if (wait > 0) await deps.validate.sleep(wait);
          const retry = <T>(what: string, f: () => Promise<T>) => withRetry(what, f, (ms) => deps.validate.sleep(ms));
          const containers = await retry("containers", () => b.containers.list());
          const configs = (await Promise.all(containers.map((c) => b.configs.get(c.service).catch(() => undefined)))).filter(
            (c): c is NonNullable<typeof c> => c !== undefined,
          );
          const topology = await retry("topology", () => computeTopology(b.metrics, inv, 15, deps.staticEdges));
          return { containers, configs, topology };
        })();
        // Never leave an unhandled rejection while the runner observes; the error resurfaces when awaited.
        cap.atNow.catch(() => undefined);
      },
      async onObserved(at) {
        cap.observedAt = at.getTime();
        stop = true;
        await poller;
        timeline.observe(await b.alerts.list(cap.observedAt - 24 * 3_600_000, cap.observedAt), cap.observedAt);
        await traces?.pull(cap.observedAt);
      },
    },
  });
  stop = true;
  await poller;

  if (!result.valid) return { result };
  const { visibleFrom, alertFiredAt, investigationNow, observedAt, atNow } = cap;
  if (visibleFrom === undefined || alertFiredAt === undefined || investigationNow === undefined || observedAt === undefined || !atNow || !traces || !result.injectedAt || !result.firstAlert) {
    return { result: { ...result, valid: false, reason: "recorder: missing capture times" } };
  }

  deps.log("  exporting bundle");
  const end = observedAt;
  const [logs, events, deploys, snap] = await Promise.all([
    withRetry("logs", () => exportLogs(b, visibleFrom, end), (ms) => deps.validate.sleep(ms)),
    withRetry("events", () => b.events.list(visibleFrom, end), (ms) => deps.validate.sleep(ms)),
    withRetry("deploys", () => b.deploys.list(visibleFrom, end), (ms) => deps.validate.sleep(ms)),
    atNow,
  ]);
  if (logs.truncated) deps.log(`  logs capped at ${logs.logs.length}`);
  const sampled = traces.sample({ seed: s.seed });
  const id = bundleId(s.id, campaign);
  const dir = join(p.bundlesRoot, id);
  const manifest = writeBundle(
    dir,
    {
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      bundleId: id,
      scenarioId: s.id,
      split: s.split,
      campaign,
      demo: deps.demo,
      recordedAt: new Date(now()).toISOString(),
      times: {
        visibleFrom: new Date(visibleFrom).toISOString(),
        injectedAt: result.injectedAt,
        alertFiredAt: new Date(alertFiredAt).toISOString(),
        investigationNow: new Date(investigationNow).toISOString(),
        ...(result.revertedAt ? { revertedAt: result.revertedAt } : {}),
      },
      firstAlert: { alertname: result.firstAlert.alertname, ...(result.firstAlert.service ? { service: result.firstAlert.service } : {}) },
      prom: { snapshotDir: "prom" },
    },
    {
      alerts: timeline.records(visibleFrom),
      traces: sampled,
      logs: logs.logs,
      events,
      deploys,
      configs: snap.configs,
      containers: snap.containers,
      topology: snap.topology,
    },
    s.groundTruth,
  );
  deps.log(`  bundle ${id}: ${manifest.counts.traces} traces, ${manifest.counts.logs} logs, ${manifest.counts.alerts} alerts`);
  return { result, bundle: dir };
}

/**
 * Run (or resume) a campaign. Each scenario's outcome is saved before the
 * next one starts. Ends with the Prometheus snapshot unless `snapshot` is false.
 */
export async function runCampaign(
  state: CampaignState,
  all: Scenario[],
  p: CampaignPaths,
  deps: RecorderDeps,
  opts: { snapshot?: boolean } = {},
): Promise<CampaignState> {
  const byId = new Map(all.map((s) => [s.id, s]));
  writeState(p, state);
  // A crash can leave a fault active; start clean.
  await deps.validate.controller.revert().catch((e: unknown) => deps.log(`initial revert: ${(e as Error).message}`));
  for (let id = nextPending(state); id; id = nextPending(state)) {
    const s = byId.get(id);
    const at = () => deps.validate.now().toISOString();
    if (!s) {
      state.results[id] = { status: "invalid", reason: "unknown scenario id", at: at() };
      writeState(p, state);
      continue;
    }
    let entry: CampaignEntry;
    try {
      const { result, bundle } = await recordScenario(s, state.name, p, deps);
      entry = bundle
        ? { status: "recorded", bundle, at: at() }
        : { status: "invalid", reason: result.reason ?? "invalid", at: at() };
    } catch (e) {
      entry = { status: "invalid", reason: `error: ${(e as Error).message}`, at: at() };
      deps.log(`${id} ERROR ${(e as Error).message}`);
    }
    const spareFor = state.spareFor[id];
    if (spareFor) entry.spareFor = spareFor;
    state.results[id] = entry;
    if (entry.status === "invalid") {
      const used = idsInAnyCampaign(p);
      for (const q of state.queue) used.add(q);
      const spare = pickSpare(all, s, used);
      if (spare) {
        state.queue.push(spare.id);
        state.spareFor[spare.id] = id;
        deps.log(`  queued spare ${spare.id} for ${id}`);
      } else deps.log(`  no spare left for ${s.family}/${s.split}`);
    }
    writeState(p, state);
  }
  if (opts.snapshot !== false) {
    const dir = join(campaignDir(p, state.name), "prom");
    deps.log(`snapshotting Prometheus into ${dir}`);
    await deps.snapshot(dir);
    state.snapshot = { dir: "prom", at: deps.validate.now().toISOString() };
    writeState(p, state);
  }
  return state;
}
