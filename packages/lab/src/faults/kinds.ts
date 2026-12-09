/**
 * One handler per fault kind: `inject` does the change and returns what
 * `revert` needs to undo it exactly. Every revert is idempotent (safe to run
 * twice, or after the agent already fixed things).
 */
import type { BaseFault } from "@ns/shared";
import { ENGINEERS, pick } from "../deploys.ts";
import { inNetworkHttp, type LabOps, type RestartPolicy } from "./ops.ts";

export type Undo =
  | { kind: "flag"; flag: string; original: string /* base64 */; originalVariant: string; probe: Record<string, string> }
  | { kind: "container.crash"; service: string; restartPolicy: RestartPolicy }
  | { kind: "container.hang"; service: string }
  | { kind: "network"; service: string; dev: string }
  | { kind: "deploy"; service: string; deployId: string }
  | { kind: "traffic"; previousUsers: number };

// ---------- flags ----------

interface FlagDef {
  defaultVariant: string;
  variants: Record<string, unknown>;
  targeting?: { if?: unknown[] };
}
interface FlagDoc {
  flags: Record<string, FlagDef>;
}

/** Context that makes a targeting rule's "match" branch apply, e.g. {product_id: "OLJCESPC7Z"}. */
export function targetingProbe(def: FlagDef): Record<string, string> {
  const cond = def.targeting?.if?.[0] as { "=="?: [{ var?: string }, unknown] } | undefined;
  const eq = cond?.["=="];
  const name = eq?.[0]?.var;
  return name && typeof eq?.[1] === "string" ? { [name]: eq[1] } : {};
}

/**
 * Set a flag's variant in the flagd JSON. A flag with a targeting rule
 * (`if: [cond, match, else]`) gets its match branch set, as flagd-ui does;
 * otherwise its defaultVariant.
 */
export function setFlagVariant(text: string, flag: string, variant: string): string {
  const doc = JSON.parse(text) as FlagDoc;
  const def = doc.flags[flag];
  if (!def) throw new Error(`unknown flag ${flag}`);
  if (!(variant in def.variants)) throw new Error(`flag ${flag} has no variant "${variant}" (has ${Object.keys(def.variants).join(", ")})`);
  const branches = def.targeting?.if;
  if (Array.isArray(branches) && branches.length === 3) branches[1] = variant;
  else def.defaultVariant = variant;
  return `${JSON.stringify(doc, null, 2)}\n`;
}

async function ofrepVariant(ops: LabOps, flag: string, probe: Record<string, string>): Promise<string | undefined> {
  const r = await inNetworkHttp(ops, `http://flagd:8016/ofrep/v1/evaluate/flags/${flag}`, {
    method: "POST",
    json: { context: { targetingKey: "probe", ...probe } },
  });
  if (r.status !== 200) return undefined;
  return (JSON.parse(r.body) as { variant?: string }).variant;
}

/** Poll OFREP until flagd serves `variant` (D-038: ~2.5 s after the write). */
async function waitForVariant(ops: LabOps, flag: string, variant: string, probe: Record<string, string>, timeoutMs = 45_000) {
  const start = Date.now();
  let last: string | undefined;
  while (Date.now() - start < timeoutMs) {
    last = await ofrepVariant(ops, flag, probe);
    if (last === variant) return;
    await ops.sleep(1500);
  }
  throw new Error(`flagd still serves ${flag}=${last ?? "?"} (wanted ${variant})`);
}

// ---------- handlers ----------

export async function injectFault(ops: LabOps, fault: BaseFault): Promise<Undo> {
  switch (fault.kind) {
    case "flag": {
      const { flag, variant } = fault.params;
      const original = ops.readFlagFile();
      const def = (JSON.parse(original.toString("utf8")) as FlagDoc).flags[flag];
      if (!def) throw new Error(`unknown flag ${flag}`);
      const probe = targetingProbe(def);
      const originalVariant = (def.targeting?.if?.[1] as string | undefined) ?? def.defaultVariant;
      ops.writeFlagFile(Buffer.from(setFlagVariant(original.toString("utf8"), flag, variant)));
      const undo: Undo = { kind: "flag", flag, original: original.toString("base64"), originalVariant, probe };
      try {
        await waitForVariant(ops, flag, variant, probe);
      } catch (e) {
        await revertFault(ops, undo);
        throw e;
      }
      return undo;
    }
    case "container": {
      const { service, action } = fault.params;
      const info = await ops.inspect(service);
      if (action === "hang") {
        if (info.state !== "paused") await ops.pause(service);
        return { kind: "container.hang", service };
      }
      // Crash: stop Docker from restarting it, then SIGKILL (exit 137, like an OOM kill or a segfault).
      await ops.setRestartPolicy(service, { Name: "no" });
      if (info.state === "running" || info.state === "paused") await ops.kill(service);
      return { kind: "container.crash", service, restartPolicy: info.restartPolicy };
    }
    case "network": {
      const p = fault.params;
      const dev = await netDevice(ops, p.service);
      const netem =
        p.mode === "latency"
          ? ["delay", `${p.delayMs}ms`, `${Math.round((p.delayMs * p.jitterPct) / 100)}ms`]
          : ["loss", `${p.lossPct}%`];
      const r = await ops.helper({
        network: `container:${p.service}`,
        netAdmin: true,
        cmd: ["tc", "qdisc", "replace", "dev", dev, "root", "netem", ...netem],
      });
      if (r.code !== 0) throw new Error(`tc failed on ${p.service}: ${r.stderr.trim()}`);
      return { kind: "network", service: p.service, dev };
    }
    case "deploy": {
      const p = fault.params;
      const rec =
        p.change === "config"
          ? await ops.deploy({ kind: "config", service: p.service, env: p.env, message: p.message })
          : p.change === "resources"
            ? await ops.deploy({ kind: "resources", service: p.service, limits: p.limits, message: p.message })
            : await ops.deploy({ kind: "code", service: p.service, patch: p.patch, message: p.message });
      return { kind: "deploy", service: p.service, deployId: rec.id };
    }
    case "traffic": {
      const previousUsers = await locustUsers(ops);
      await swarm(ops, fault.params.users, fault.params.spawnRate);
      return { kind: "traffic", previousUsers };
    }
  }
}

/** Work that can happen ahead of injection, during the previous cooldown (D-012): building code images. */
export async function prepareFault(ops: LabOps, fault: BaseFault): Promise<void> {
  if (fault.kind === "deploy" && fault.params.change === "code") await ops.prepareCode(fault.params.service, fault.params.patch);
}

export async function revertFault(ops: LabOps, undo: Undo): Promise<void> {
  switch (undo.kind) {
    case "flag": {
      ops.writeFlagFile(Buffer.from(undo.original, "base64"));
      await waitForVariant(ops, undo.flag, undo.originalVariant, undo.probe);
      return;
    }
    case "container.hang": {
      const info = await ops.inspect(undo.service);
      if (info.state === "paused") await ops.unpause(undo.service);
      return;
    }
    case "container.crash": {
      await ops.setRestartPolicy(undo.service, undo.restartPolicy);
      const info = await ops.inspect(undo.service);
      if (info.state === "paused") await ops.unpause(undo.service);
      else if (info.state !== "running") await ops.start(undo.service);
      return;
    }
    case "network": {
      // `del` fails when there is no qdisc (already removed, or the container was recreated): fine.
      await ops.helper({ network: `container:${undo.service}`, netAdmin: true, cmd: ["sh", "-c", `tc qdisc del dev ${undo.dev} root || true`] });
      return;
    }
    case "deploy": {
      const history = ops.deploys(undo.service);
      if (history.some((d) => d.rollbackOf === undo.deployId)) return; // already rolled back
      const latest = history.at(-1);
      if (latest?.id !== undo.deployId) {
        throw new Error(`cannot revert ${undo.deployId}: ${undo.service} has a later deploy ${latest?.id ?? "?"}`);
      }
      await ops.rollback(undo.deployId, pick(ENGINEERS, `${undo.deployId}|revert`));
      return;
    }
    case "traffic": {
      // Fresh: the surge's browser users leave Chromium processes behind that keep the lab slow (D-050).
      await setUsers(ops, undo.previousUsers, { fresh: true });
      return;
    }
  }
}

/** The target's first non-loopback interface (eth0 on Docker Desktop). */
async function netDevice(ops: LabOps, service: string): Promise<string> {
  const r = await ops.helper({ network: `container:${service}`, cmd: ["ip", "-o", "link", "show"] });
  if (r.code !== 0) throw new Error(`ip link failed in ${service}: ${r.stderr.trim()}`);
  const dev = parseNetDevice(r.stdout);
  if (!dev) throw new Error(`no network interface found in ${service}`);
  return dev;
}

export function parseNetDevice(ipLinkOutput: string): string | undefined {
  for (const line of ipLinkOutput.split("\n")) {
    const m = /^\d+:\s+([^:@\s]+)/.exec(line);
    if (m?.[1] && m[1] !== "lo") return m[1];
  }
  return undefined;
}

// ---------- Locust (load-generator, reached inside the lab network: D-011) ----------

const LOCUST = "http://load-generator:8089";

export async function locustUsers(ops: LabOps): Promise<number> {
  const r = await inNetworkHttp(ops, `${LOCUST}/stats/requests`);
  if (r.status !== 200) throw new Error(`locust stats: HTTP ${r.status}`);
  return (JSON.parse(r.body) as { user_count: number }).user_count;
}

export async function swarm(ops: LabOps, users: number, spawnRate: number): Promise<void> {
  const r = await inNetworkHttp(ops, `${LOCUST}/swarm`, {
    method: "POST",
    form: { user_count: String(users), spawn_rate: String(spawnRate) },
  });
  if (r.status !== 200) throw new Error(`locust swarm: HTTP ${r.status} ${r.body.slice(0, 200)}`);
}

const LOAD_GENERATOR = "load-generator";

/**
 * Swarm to `users` and confirm Locust got there. After a big surge Locust can stall mid-ramp
 * (browser users exhaust its memory) and ignore the swarm, leaving the lab overloaded; then the
 * load generator is restarted and swarmed again (D-044).
 *
 * `fresh` restarts it first: its browser users leak headless Chromium instances that outlive a
 * drop in the user count, and after a few surges they starve the lab of CPU (D-047).
 */
export async function setUsers(ops: LabOps, users: number, opts: { fresh?: boolean } = {}): Promise<void> {
  const at = () => locustUsers(ops).catch(() => -1);
  if (!opts.fresh) {
    await swarm(ops, users, Math.max(5, users)).catch(() => undefined);
    for (let i = 0; i < 12; i++) {
      if ((await at()) === users) return;
      await ops.sleep(5_000);
    }
  }
  await ops.kill(LOAD_GENERATOR);
  await ops.start(LOAD_GENERATOR);
  for (let i = 0; i < 24 && (await at()) < 0; i++) await ops.sleep(5_000);
  await swarm(ops, users, Math.max(5, users));
  for (let i = 0; i < 12; i++) {
    if ((await at()) === users) return;
    await ops.sleep(5_000);
  }
  throw new Error(`locust did not reach ${users} users after a restart`);
}
