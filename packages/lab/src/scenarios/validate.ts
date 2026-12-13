/**
 * Validation runner. For one scenario, live:
 *   1. wait until the lab is healthy, every flag is off, nothing is injected and no page alert fires
 *      (warn alerts are background noise an on-call engineer also sees). A target that has been down
 *      for 3 minutes with no fault active is restarted once (D-043: under host memory pressure the
 *      demo's tight limits OOM-kill services and Docker sometimes fails to restart them);
 *   2. set the scenario's load, prebuild code images, run the baseline (decoys land inside it);
 *   3. inject; apply any in-between decoy; poll Alertmanager for an expected alert;
 *   4. check the manifestation signals against the baseline;
 *   5. revert, restore load, and check recovery (alerts resolved, golden signals back);
 *   6. cool down.
 * A scenario is valid when an expected alert fired in time, it manifested, and the lab recovered.
 */
import type { Decoy, DeployChange, Scenario } from "@ns/shared";
import type { DeployRecord } from "../deploys.ts";
import type { ActiveFault } from "../faults/injector.ts";
import { GOLDEN, checkPasses, goldenRecovered, signalQuery, type Golden } from "./signals.ts";

export interface FiringAlert {
  alertname: string;
  severity: string;
  service?: string;
  startsAt: string;
}

export interface ValidateDeps {
  now(): Date;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  /** Lab healthy and all flags off (labHealth). */
  labReady(): Promise<{ ok: boolean; detail: string }>;
  firingAlerts(): Promise<FiringAlert[]>;
  /** First sample of an instant query, or undefined when empty. */
  query(promql: string): Promise<number | undefined>;
  controller: {
    active(): Promise<ActiveFault[]>;
    prepare(s: Scenario): Promise<void>;
    inject(s: Scenario): Promise<ActiveFault[]>;
    revert(): Promise<void>;
    deploy(change: DeployChange): Promise<DeployRecord>;
    /** Roll back a deploy (used to undo this scenario's decoys). */
    rollback(deployId: string): Promise<void>;
    /** `fresh` restarts the load generator first (D-047). */
    setLoad(users: number, fresh?: boolean): Promise<void>;
    /** Restart a target (the remediation action), used only to heal a lab with no fault active. */
    restart(service: string): Promise<void>;
  };
}

export interface ValidateOptions {
  /** Quick check: 5-minute baseline and a 1-minute look after the alert. */
  quick?: boolean;
  baseLoadUsers?: number;
  /** Longest wait for a quiet lab before giving up on this scenario. */
  quietTimeoutMin?: number;
  recoveryTimeoutMin?: number;
  /** Recording (M4): called at the scenario's key moments. A hook that throws fails the scenario. */
  hooks?: ScenarioHooks;
}

export interface ScenarioHooks {
  /** The lab is quiet at the scenario's load and the baseline starts: the visible window opens. */
  onBaselineStart?(at: Date): Promise<void> | void;
  /** The first expected alert fired (Alertmanager's startsAt). */
  onAlert?(firedAt: Date): Promise<void> | void;
  /** Observation is over; the fault is still active and is reverted right after this returns. */
  onObserved?(at: Date): Promise<void> | void;
}

export interface ManifestResult {
  signal: string;
  component: string;
  op: string;
  value: number;
  baseline?: number;
  observed?: number;
  pass: boolean;
}

export interface ValidationResult {
  id: string;
  family: string;
  split: string;
  spare: boolean;
  valid: boolean;
  reason?: string;
  startedAt: string;
  injectedAt?: string;
  deployId?: string;
  decoys: Array<{ minutesBefore: number; service: string; deployId?: string; error?: string; undone?: boolean }>;
  firstAlert?: { alertname: string; service?: string; latencySec: number; firedAt?: string };
  alertsSeen: string[];
  /** Targets restarted while waiting for a quiet lab (down with no fault active). */
  healed: string[];
  manifest: ManifestResult[];
  recovered?: boolean;
  recoverySec?: number;
  revertedAt?: string;
  revertError?: string;
  finishedAt?: string;
}

const MIN = 60_000;

function alertKey(a: FiringAlert): string {
  return a.service ? `${a.alertname}/${a.service}` : a.alertname;
}

async function readGolden(deps: ValidateDeps): Promise<Golden> {
  const [rate, errors, p95] = await Promise.all([deps.query(GOLDEN.rate), deps.query(GOLDEN.errors), deps.query(GOLDEN.p95)]);
  return { rate, errors, p95 };
}

async function waitQuiet(deps: ValidateDeps, timeoutMin: number, healed: string[]): Promise<string | undefined> {
  const until = deps.now().getTime() + timeoutMin * MIN;
  let last = "";
  for (;;) {
    let ready: { ok: boolean; detail: string };
    let all: FiringAlert[];
    let active: ActiveFault[];
    try {
      [ready, all, active] = await Promise.all([deps.labReady(), deps.firingAlerts(), deps.controller.active()]);
    } catch (e) {
      // A slow lab can time out a probe; that is "not quiet yet", not a reason to stop.
      [ready, all, active] = [{ ok: false, detail: `probe failed: ${(e as Error).message}` }, [], []];
    }
    const alerts = all.filter((a) => a.severity === "page");
    if (active.length === 0) {
      // Down targets (D-043) and stuck queue consumers (D-048: a consumer that lost the broker
      // can sit in a rejoin loop forever) are restarted once.
      const healAfter: Record<string, number> = { ContainerDown: 3 * MIN, QueueConsumerLagging: 5 * MIN };
      const stale = alerts.filter((a) => {
        const after = healAfter[a.alertname];
        return after !== undefined && a.service && !healed.includes(a.service) && deps.now().getTime() - Date.parse(a.startsAt) >= after;
      });
      for (const a of stale) {
        const svc = a.service as string;
        healed.push(svc);
        const what = a.alertname === "ContainerDown" ? "been down" : "lagged on its queue";
        deps.log(`  ${svc} has ${what} for ${Math.round((deps.now().getTime() - Date.parse(a.startsAt)) / MIN)} min with no fault active; restarting it`);
        await deps.controller.restart(svc).catch((e: unknown) => deps.log(`  restart of ${svc} failed: ${(e as Error).message}`));
      }
    }
    const problems = [
      ...(ready.ok ? [] : [`lab not ready: ${ready.detail}`]),
      ...(alerts.length ? [`alerts firing: ${alerts.map(alertKey).join(", ")}`] : []),
      ...(active.length ? [`faults still active: ${active.map((f) => f.scenarioId).join(", ")}`] : []),
    ];
    if (problems.length === 0) return undefined;
    const msg = problems.join("; ");
    if (msg !== last) deps.log(`  waiting for a quiet lab: ${msg}`);
    last = msg;
    if (deps.now().getTime() > until) return msg;
    await deps.sleep(20_000);
  }
}

async function applyDecoy(deps: ValidateDeps, d: Decoy): Promise<ValidationResult["decoys"][number]> {
  try {
    const rec = await deps.controller.deploy(d.deploy);
    deps.log(`  decoy deploy ${rec.id} to ${d.deploy.service}`);
    return { minutesBefore: d.minutesBefore, service: d.deploy.service, deployId: rec.id };
  } catch (e) {
    deps.log(`  decoy to ${d.deploy.service} skipped: ${(e as Error).message}`);
    return { minutesBefore: d.minutesBefore, service: d.deploy.service, error: (e as Error).message };
  }
}

/**
 * Roll back this scenario's decoys, newest first, so they never pile up across scenarios. A decoy
 * is computed against the base config; left in place, the next "raise" could lower a limit (D-047).
 */
async function undoDecoys(deps: ValidateDeps, decoys: ValidationResult["decoys"]): Promise<void> {
  for (const d of [...decoys].reverse()) {
    if (!d.deployId || d.undone) continue;
    try {
      await deps.controller.rollback(d.deployId);
      d.undone = true;
    } catch (e) {
      deps.log(`  decoy ${d.deployId} rollback failed: ${(e as Error).message}`);
    }
  }
}

/** Sleep until `at`, applying any decoys whose time comes first. */
async function sleepUntil(deps: ValidateDeps, at: number, pending: Array<{ at: number; decoy: Decoy }>, done: ValidationResult["decoys"]) {
  for (;;) {
    const now = deps.now().getTime();
    const next = pending[0];
    if (next && next.at <= now) {
      pending.shift();
      done.push(await applyDecoy(deps, next.decoy));
      continue;
    }
    const until = Math.min(at, next?.at ?? Infinity);
    if (until <= now) return;
    await deps.sleep(until - now);
  }
}

export async function validateScenario(s: Scenario, deps: ValidateDeps, opts: ValidateOptions = {}): Promise<ValidationResult> {
  const base = opts.baseLoadUsers ?? 5;
  const res: ValidationResult = {
    id: s.id,
    family: s.family,
    split: s.split,
    spare: s.spare,
    valid: false,
    startedAt: deps.now().toISOString(),
    decoys: [],
    alertsSeen: [],
    healed: [],
    manifest: [],
  };
  const fail = (reason: string) => {
    res.reason = reason;
    res.finishedAt = deps.now().toISOString();
    return res;
  };

  deps.log(`${s.id} (${s.family}): ${s.description}`);
  // A fresh load generator per scenario: its browser users leak Chromium processes (D-047).
  await deps.controller.setLoad(base, true);
  const noisy = await waitQuiet(deps, opts.quietTimeoutMin ?? 20, res.healed);
  if (noisy) return fail(`lab never got quiet: ${noisy}`);

  let injected = false;
  let busy = false; // running at the scenario's load rather than the base load
  try {
    if (s.timing.loadUsers !== base) {
      busy = true;
      await deps.controller.setLoad(s.timing.loadUsers);
    }
    await deps.controller.prepare(s);

    const baselineMin = opts.quick ? Math.min(5, s.timing.baselineMin) : s.timing.baselineMin;
    const start = deps.now().getTime();
    await opts.hooks?.onBaselineStart?.(new Date(start));
    const injectAt = start + baselineMin * MIN;
    const before = s.decoys
      .filter((d) => d.minutesBefore > 0)
      .map((d) => ({ at: Math.max(start, injectAt - d.minutesBefore * MIN), decoy: d }))
      .sort((a, b) => a.at - b.at);
    deps.log(`  baseline ${baselineMin} min (load ${s.timing.loadUsers} users, ${before.length} decoy(s))`);
    await sleepUntil(deps, injectAt, before, res.decoys);

    const baseline = await Promise.all(s.manifest.map((m) => deps.query(signalQuery(m.signal, m.component))));
    const golden = await readGolden(deps);

    const injectedAt = deps.now();
    const active = await deps.controller.inject(s);
    injected = true;
    res.injectedAt = injectedAt.toISOString();
    const undo = active[0]?.undo;
    if (undo?.kind === "deploy") res.deployId = undo.deployId;
    deps.log(`  injected at ${res.injectedAt}${res.deployId ? ` (deploy ${res.deployId})` : ""}`);

    const after = s.decoys
      .filter((d) => d.minutesBefore <= 0)
      .map((d) => ({ at: injectedAt.getTime() + Math.max(0.5, -d.minutesBefore) * MIN, decoy: d }));
    const deadline = injectedAt.getTime() + s.expect.withinSec * 1000;
    const expected = new Set<string>(s.expect.alerts);
    const seen = new Set<string>();
    for (;;) {
      const firing = (await deps.firingAlerts()).filter((a) => Date.parse(a.startsAt) >= injectedAt.getTime() - 60_000);
      for (const a of firing) seen.add(alertKey(a));
      const hit = firing.filter((a) => expected.has(a.alertname)).sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))[0];
      if (hit) {
        res.firstAlert = {
          alertname: hit.alertname,
          ...(hit.service ? { service: hit.service } : {}),
          latencySec: Math.round((deps.now().getTime() - injectedAt.getTime()) / 1000),
          firedAt: hit.startsAt,
        };
        deps.log(`  alert ${alertKey(hit)} after ${res.firstAlert.latencySec}s`);
        await opts.hooks?.onAlert?.(new Date(hit.startsAt));
        break;
      }
      if (deps.now().getTime() >= deadline) break;
      await sleepUntil(deps, Math.min(deadline, deps.now().getTime() + 15_000), after, res.decoys);
    }

    const observeSec = opts.quick ? Math.min(60, s.timing.observeAfterAlertSec) : s.timing.observeAfterAlertSec;
    if (res.firstAlert) await deps.sleep(observeSec * 1000);
    const observed = await Promise.all(s.manifest.map((m) => deps.query(signalQuery(m.signal, m.component))));
    res.manifest = s.manifest.map((m, i) => ({
      ...m,
      ...(baseline[i] !== undefined ? { baseline: baseline[i] } : {}),
      ...(observed[i] !== undefined ? { observed: observed[i] } : {}),
      pass: checkPasses(m, observed[i], baseline[i]),
    }));
    for (const a of await deps.firingAlerts()) if (Date.parse(a.startsAt) >= injectedAt.getTime() - 60_000) seen.add(alertKey(a));
    res.alertsSeen = [...seen].sort();

    if (res.firstAlert) await opts.hooks?.onObserved?.(deps.now());
    await deps.controller.revert();
    injected = false;
    // Recovery is judged at the scenario's own load, the load its golden baseline was read at (D-044).
    const revertedAt = deps.now().getTime();
    res.revertedAt = new Date(revertedAt).toISOString();
    deps.log("  reverted; waiting for recovery");

    const recoverBy = revertedAt + (opts.recoveryTimeoutMin ?? 8) * MIN;
    for (;;) {
      const paging = (await deps.firingAlerts()).filter((a) => a.severity === "page");
      if (paging.length === 0 && goldenRecovered(golden, await readGolden(deps))) {
        res.recovered = true;
        res.recoverySec = Math.round((deps.now().getTime() - revertedAt) / 1000);
        break;
      }
      if (deps.now().getTime() > recoverBy) {
        res.recovered = false;
        break;
      }
      await deps.sleep(20_000);
    }

    const manifested = res.manifest.every((m) => m.pass);
    res.valid = Boolean(res.firstAlert) && manifested && res.recovered === true;
    if (!res.firstAlert) res.reason = `no expected alert within ${s.expect.withinSec}s (saw: ${res.alertsSeen.join(", ") || "none"})`;
    else if (!manifested) res.reason = "fault did not manifest in the expected signal";
    else if (!res.recovered) res.reason = "lab did not recover within the timeout";
    deps.log(`  ${res.valid ? "VALID" : `INVALID: ${res.reason}`}`);
    await undoDecoys(deps, res.decoys);
    if (busy) {
      busy = false;
      await deps.controller.setLoad(base);
    }

    const cooldown = opts.quick ? Math.min(3, s.timing.cooldownMin) : s.timing.cooldownMin;
    await deps.sleep(cooldown * MIN);
  } catch (e) {
    res.reason = `error: ${(e as Error).message}`;
    deps.log(`  ERROR: ${(e as Error).message}`);
  } finally {
    if (injected) {
      try {
        await deps.controller.revert();
      } catch (e) {
        res.revertError = (e as Error).message;
      }
    }
    await undoDecoys(deps, res.decoys);
    if (busy) await deps.controller.setLoad(base).catch(() => undefined);
  }
  res.finishedAt = deps.now().toISOString();
  return res;
}

/** Quick check: one scenario per family, preferring a dev one, never a spare. */
export function quickCheckSet(scenarios: Scenario[]): Scenario[] {
  const byFamily = new Map<string, Scenario>();
  for (const s of scenarios) {
    if (s.spare) continue;
    const cur = byFamily.get(s.family);
    if (!cur || (cur.split !== "dev" && s.split === "dev")) byFamily.set(s.family, s);
  }
  return [...byFamily.values()].sort((a, b) => a.id.localeCompare(b.id));
}
