/**
 * Deploy registry. A deploy edits one service's block in
 * bench-data/lab/overrides.yaml, re-creates that service with compose, and
 * appends a record that reads like a real release: semver, author, commit-style
 * message and a unified diff of the service's runtime configuration.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createTwoFilesPatch } from "diff";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { newId } from "@ns/shared";

// ---------- vocabulary ----------

export const ENGINEERS = [
  "Priya Raman",
  "Marcus Chen",
  "Sofia Alvarez",
  "Jonas Weber",
  "Aiko Tanaka",
  "Daniel Okafor",
] as const;

/** Words that would give the game away. Checked in every message and diff. */
export const BANNED_DEPLOY_WORDS = ["fault", "inject", "chaos", "break", "scenario", "nightshift", "test-bug"] as const;

/** Banned words at a word start ("faulty" is banned, "default" is not). */
export function lintDeployText(text: string): string[] {
  const lower = text.toLowerCase();
  return BANNED_DEPLOY_WORDS.filter((w) => new RegExp(`(^|[^a-z])${w}`).test(lower));
}

const CONFIG_MESSAGES = [
  "Update {key} for {service}",
  "Adjust {service} {key} setting",
  "Tune {key} in {service} config",
  "Roll out new {key} value to {service}",
];
const ADDR_MESSAGES = ["Point {service} at new {key} endpoint", "Move {service} {key} to new address"];
const CODE_MESSAGES = ["Release {service}", "Ship {service} build from main", "Deploy latest {service} changes"];
const RESOURCE_MESSAGES = [
  "Right-size {service} resource limits",
  "Adjust {service} limits after capacity review",
  "Tighten {service} resource limits to match observed usage",
];

export function pick<T>(items: readonly T[], seed: string): T {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return items[(h >>> 0) % items.length] as T;
}

export function defaultMessage(kind: DeployKind, service: string, keys: string[], seed: string): string {
  const key = keys[0] ?? "settings";
  const bank =
    kind === "code" ? CODE_MESSAGES : kind === "resources" ? RESOURCE_MESSAGES : key.endsWith("_ADDR") ? ADDR_MESSAGES : CONFIG_MESSAGES;
  return pick(bank, seed).replaceAll("{service}", service).replaceAll("{key}", key);
}

// ---------- versions ----------

/** A stable, realistic-looking starting version per service. */
export function baselineVersion(service: string): string {
  let h = 0;
  for (const ch of service) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `${1 + (h % 3)}.${(h >>> 3) % 18}.${(h >>> 8) % 7}`;
}

export function bumpVersion(version: string, part: "minor" | "patch"): string {
  const [maj = 0, min = 0, pat = 0] = version.split(".").map((n) => Number.parseInt(n, 10));
  return part === "minor" ? `${maj}.${min + 1}.0` : `${maj}.${min}.${pat + 1}`;
}

// ---------- overrides file ----------

export interface ServiceOverride {
  environment?: Record<string, string>;
  deploy?: { resources?: { limits?: { cpus?: string; memory?: string } } };
  image?: string;
}
export interface OverridesDoc {
  services: Record<string, ServiceOverride>;
}

export function readOverrides(file: string): OverridesDoc {
  if (!existsSync(file)) return { services: {} };
  const doc = (parse(readFileSync(file, "utf8")) ?? {}) as Partial<OverridesDoc>;
  return { services: doc.services ?? {} };
}

export function writeOverrides(file: string, doc: OverridesDoc): void {
  const services = Object.fromEntries(Object.entries(doc.services).filter(([, v]) => v && Object.keys(v).length > 0));
  writeFileSync(file, `# Managed by the lab controller's deploy registry.\n${stringify({ services })}`);
}

const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

/** Apply an env change (null = drop the override, back to the base value) to a service block. */
export function withEnv(block: ServiceOverride | undefined, env: Record<string, string | null>): ServiceOverride {
  const next = clone(block) ?? {};
  const merged = { ...(next.environment ?? {}) };
  for (const [k, v] of Object.entries(env)) {
    if (v === null) delete merged[k];
    else merged[k] = v;
  }
  if (Object.keys(merged).length > 0) next.environment = merged;
  else delete next.environment;
  return next;
}

export function withLimits(
  block: ServiceOverride | undefined,
  limits: { cpus?: string | null; memory?: string | null },
): ServiceOverride {
  const next = clone(block) ?? {};
  const cur = { ...(next.deploy?.resources?.limits ?? {}) };
  for (const k of ["cpus", "memory"] as const) {
    const v = limits[k];
    if (v === null) delete cur[k];
    else if (v !== undefined) cur[k] = v;
  }
  if (Object.keys(cur).length > 0) next.deploy = { resources: { limits: cur } };
  else delete next.deploy;
  return next;
}

// ---------- effective config and diff ----------

/** What the base compose config (without deploy overrides) says about a service. */
export interface BaseServiceConfig {
  image: string;
  environment: Record<string, string>;
  limits: { cpus?: string; memory?: string };
}

export interface EffectiveConfig {
  image: string;
  environment: Record<string, string>;
  limits: { cpus?: string; memory?: string };
}

export function effectiveConfig(base: BaseServiceConfig, block: ServiceOverride | undefined): EffectiveConfig {
  return {
    image: block?.image ?? base.image,
    environment: { ...base.environment, ...(block?.environment ?? {}) },
    limits: { ...base.limits, ...(block?.deploy?.resources?.limits ?? {}) },
  };
}

/** Env vars never shown to the agent. Secrets match whole name segments, so VALKEY_ADDR stays visible. */
export function isHiddenEnvKey(key: string): boolean {
  return /^(FLAGD_|OTEL_)/.test(key) || /(^|_)(KEY|SECRET|TOKEN|PASSWORD|PASSWD)S?(_|$)/i.test(key);
}

export function formatMemory(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || String(n) !== v.trim()) return v;
  const mib = n / 1024 / 1024;
  return Number.isInteger(mib) ? `${mib}Mi` : `${n}`;
}

/** Text form of a service's runtime config, as shown in deploy diffs. */
export function renderConfig(service: string, version: string, cfg: EffectiveConfig): string {
  const lines = [`# ${service} runtime configuration`, `version: ${version}`, `image: ${cfg.image}`];
  if (cfg.limits.cpus !== undefined) lines.push(`limits.cpus: ${cfg.limits.cpus}`);
  const mem = formatMemory(cfg.limits.memory);
  if (mem !== undefined) lines.push(`limits.memory: ${mem}`);
  for (const k of Object.keys(cfg.environment).sort()) {
    if (!isHiddenEnvKey(k)) lines.push(`${k}=${cfg.environment[k]}`);
  }
  return `${lines.join("\n")}\n`;
}

export function unifiedDiff(service: string, before: string, after: string): string {
  return createTwoFilesPatch(`a/deploy/${service}.conf`, `b/deploy/${service}.conf`, before, after, undefined, undefined, {
    context: 2,
  })
    .split("\n")
    .filter((l) => !l.startsWith("====="))
    .join("\n");
}

// ---------- records ----------

export const DeployKind = z.enum(["config", "resources", "code"]);
export type DeployKind = z.infer<typeof DeployKind>;

export interface DeployRecord {
  id: string;
  service: string;
  version: string;
  at: string;
  author: string;
  message: string;
  diff: string;
  kind: DeployKind;
  /** The version this deploy replaced; a rollback restores it. */
  previousVersionRef: string;
  /** Set on a rollback record: the deploy it reverted. */
  rollbackOf?: string;
}

/** Stored form: the public record plus the override blocks needed to roll back. */
export interface StoredDeploy extends DeployRecord {
  state: { before: ServiceOverride | null; after: ServiceOverride | null };
}

export function publicRecord(d: StoredDeploy): DeployRecord {
  const { state: _state, ...rest } = d;
  return rest;
}

export function readDeployLog(file: string): StoredDeploy[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as StoredDeploy);
}

export function currentVersion(log: StoredDeploy[], service: string): string {
  for (let i = log.length - 1; i >= 0; i--) if (log[i]?.service === service) return log[i]?.version as string;
  return baselineVersion(service);
}

export interface DeployQuery {
  from?: Date;
  to?: Date;
  service?: string;
}

export function queryDeploys(log: StoredDeploy[], q: DeployQuery): DeployRecord[] {
  const from = q.from?.getTime() ?? -Infinity;
  const to = q.to?.getTime() ?? Infinity;
  return log
    .filter((d) => {
      const t = Date.parse(d.at);
      return t >= from && t <= to && (!q.service || d.service === q.service);
    })
    .map(publicRecord);
}

// ---------- requests ----------

const EnvValue = z.string().max(500).nullable();
export const DeployRequest = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("config"),
    service: z.string(),
    env: z.record(z.string().regex(/^[A-Z][A-Z0-9_]*$/), EnvValue).refine((e) => Object.keys(e).length > 0, "env is empty"),
    message: z.string().min(3).max(200).optional(),
    author: z.string().min(2).max(80).optional(),
  }),
  z.object({
    kind: z.literal("resources"),
    service: z.string(),
    limits: z
      .object({
        cpus: z.string().regex(/^\d+(\.\d+)?$/).nullable().optional(),
        memory: z.string().regex(/^\d+(\.\d+)?[kKmMgG]?i?[bB]?$/).nullable().optional(),
      })
      .refine((l) => l.cpus !== undefined || l.memory !== undefined, "limits is empty"),
    message: z.string().min(3).max(200).optional(),
    author: z.string().min(2).max(80).optional(),
  }),
  z.object({
    kind: z.literal("code"),
    service: z.string(),
    /** A patch name from lab/patches. */
    patch: z.string().regex(/^[a-z0-9-]+$/),
    message: z.string().min(3).max(200).optional(),
    author: z.string().min(2).max(80).optional(),
  }),
]);
export type DeployRequest = z.infer<typeof DeployRequest>;

export class DeployError extends Error {
  constructor(
    readonly code: "unknown_service" | "lint" | "not_latest" | "not_found" | "apply_failed" | "no_change" | "unsupported",
    message: string,
  ) {
    super(message);
  }
}

// ---------- registry ----------

export interface RegistryDeps {
  overridesFile: string;
  logFile: string;
  /** Services that may be deployed (fault targets). */
  services: readonly string[];
  /** Base compose config of a service, without deploy overrides. */
  baseConfig: (service: string) => Promise<BaseServiceConfig>;
  /** Re-create the service so the new overrides take effect. */
  apply: (service: string) => Promise<void>;
  /** Build (or reuse) the image for a code patch; returns its tag and the code diff. */
  buildCode?: (service: string, patch: string) => Promise<{ image: string; diff: string }>;
  now?: () => Date;
}

export class DeployRegistry {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: RegistryDeps) {}

  /** Run one mutation at a time: overrides.yaml is a single shared file. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  list(q: DeployQuery = {}): DeployRecord[] {
    return queryDeploys(readDeployLog(this.deps.logFile), q);
  }

  get(id: string): DeployRecord | undefined {
    const d = readDeployLog(this.deps.logFile).find((r) => r.id === id);
    return d ? publicRecord(d) : undefined;
  }

  version(service: string): string {
    return currentVersion(readDeployLog(this.deps.logFile), service);
  }

  deploy(req: DeployRequest): Promise<DeployRecord> {
    return this.serial(async () => {
      if (!this.deps.services.includes(req.service)) throw new DeployError("unknown_service", `unknown service ${req.service}`);
      const doc = readOverrides(this.deps.overridesFile);
      const before = doc.services[req.service];
      const id = newId("D");
      const author = req.author ?? pick(ENGINEERS, `${id}|author`);
      if (req.kind === "code") {
        if (!this.deps.buildCode) throw new DeployError("unsupported", "code deploys are not configured");
        const built = await this.deps.buildCode(req.service, req.patch).catch((e: unknown) => {
          throw new DeployError("unsupported", (e as Error).message);
        });
        const after = { ...(clone(before) ?? {}), image: built.image };
        const message = req.message ?? defaultMessage("code", req.service, [], id);
        return this.commit({ service: req.service, kind: "code", before, after, message, author, id, part: "minor", codeDiff: built.diff });
      }
      const after = req.kind === "config" ? withEnv(before, req.env) : withLimits(before, req.limits);
      const keys = req.kind === "config" ? Object.keys(req.env) : Object.keys(req.limits);
      const message = req.message ?? defaultMessage(req.kind, req.service, keys, id);
      return this.commit({ service: req.service, kind: req.kind, before, after, message, author, id, part: "patch" });
    });
  }

  /** Revert a deploy: allowed only for the service's latest deploy. */
  rollback(deployId: string, author = "release-bot"): Promise<DeployRecord> {
    return this.serial(async () => {
      const log = readDeployLog(this.deps.logFile);
      const target = log.find((d) => d.id === deployId);
      if (!target) throw new DeployError("not_found", `deploy ${deployId} not found`);
      const latest = [...log].reverse().find((d) => d.service === target.service);
      if (latest?.id !== target.id) {
        throw new DeployError("not_latest", `${deployId} is not the latest deploy of ${target.service} (latest: ${latest?.id})`);
      }
      return this.commit({
        service: target.service,
        kind: target.kind,
        before: target.state.after ?? undefined,
        after: target.state.before ?? {},
        message: `Revert "${target.message}"`,
        author,
        id: newId("D"),
        version: target.previousVersionRef,
        rollbackOf: target.id,
      });
    });
  }

  private async commit(p: {
    service: string;
    kind: DeployKind;
    before: ServiceOverride | undefined;
    after: ServiceOverride;
    message: string;
    author: string;
    id: string;
    part?: "minor" | "patch";
    version?: string;
    rollbackOf?: string;
    codeDiff?: string;
  }): Promise<DeployRecord> {
    const log = readDeployLog(this.deps.logFile);
    const prevVersion = currentVersion(log, p.service);
    const version = p.version ?? bumpVersion(prevVersion, p.part ?? "patch");
    const base = await this.deps.baseConfig(p.service);
    const beforeText = renderConfig(p.service, prevVersion, effectiveConfig(base, p.before));
    const afterText = renderConfig(p.service, version, effectiveConfig(base, p.after));
    const changed = (text: string) => text.split("\n").slice(2).join("\n");
    if (changed(beforeText) === changed(afterText)) throw new DeployError("no_change", "the deploy changes nothing");
    const diff = unifiedDiff(p.service, beforeText, afterText) + (p.codeDiff ? `
${p.codeDiff}
` : "");
    const banned = lintDeployText(`${p.message}\n${diff}`);
    if (banned.length > 0) throw new DeployError("lint", `deploy text contains banned words: ${banned.join(", ")}`);

    const doc = readOverrides(this.deps.overridesFile);
    const original = clone(doc);
    if (Object.keys(p.after).length > 0) doc.services[p.service] = p.after;
    else delete doc.services[p.service];
    writeOverrides(this.deps.overridesFile, doc);
    try {
      await this.deps.apply(p.service);
    } catch (e) {
      writeOverrides(this.deps.overridesFile, original);
      await this.deps.apply(p.service).catch(() => undefined);
      throw new DeployError("apply_failed", `compose up failed: ${(e as Error).message}`);
    }

    const rec: StoredDeploy = {
      id: p.id,
      service: p.service,
      version,
      at: (this.deps.now?.() ?? new Date()).toISOString(),
      author: p.author,
      message: p.message,
      diff,
      kind: p.kind,
      previousVersionRef: prevVersion,
      ...(p.rollbackOf ? { rollbackOf: p.rollbackOf } : {}),
      state: { before: p.before ?? null, after: Object.keys(p.after).length > 0 ? p.after : null },
    };
    appendFileSync(this.deps.logFile, `${JSON.stringify(rec)}\n`);
    return publicRecord(rec);
  }
}
