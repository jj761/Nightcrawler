/**
 * What the agent must never see (PLAN §6.6). One source of truth for the lab
 * (deploy diffs, configs, events) and the tools scrubber.
 */
import { FLAG_KEYS } from "./flags.generated.ts";

/**
 * Services whose telemetry never reaches the agent: the flag system, the load
 * generator (it stands for real users, D-011) and Nightshift's own services.
 * Other platform services (collector, Prometheus, ...) stay visible as they
 * would to any on-call engineer, but they are never valid answers.
 */
export const HIDDEN_SERVICES: ReadonlySet<string> = new Set([
  "flagd",
  "flagd-ui",
  "load-generator",
  "ns-docker-exporter",
  "alertmanager",
  "opamp-server",
]);

/** Env vars never shown. Secrets match whole name segments, so VALKEY_ADDR stays visible. */
export function isHiddenEnvKey(key: string): boolean {
  return /^(FLAGD_|OTEL_)/.test(key) || /(^|_)(KEY|SECRET|TOKEN|PASSWORD|PASSWD)S?(_|$)/i.test(key);
}

/** Attribute and label name prefixes from the flag system. */
export const FLAG_ATTRIBUTE_PREFIXES = ["feature_flag.", "feature_flag_", "flagd.", "flagd_", "openfeature.", "openfeature_"] as const;

export function isFlagAttribute(name: string): boolean {
  const n = name.toLowerCase();
  return FLAG_ATTRIBUTE_PREFIXES.some((p) => n.startsWith(p));
}

/** Metric names from the flag system or from Nightshift's own exporter internals. */
export function isHiddenMetricName(name: string): boolean {
  const n = name.toLowerCase();
  return isFlagAttribute(n) || n.startsWith("ns_exporter_") || mentionsFlagKey(n);
}

const FLAG_KEY_RE = new RegExp(FLAG_KEYS.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i");

/** True when the text mentions any flag key of the pinned demo, case-insensitive. */
export function mentionsFlagKey(text: string): boolean {
  return FLAG_KEY_RE.test(text);
}

/** Proxy routes of the flag system, the load generator UI and other non-shop tooling. */
export const HIDDEN_PATH_PREFIXES = ["/loadgen", "/flagservice", "/feature", "/otlp-http", "/opamp"] as const;

export function mentionsHiddenPath(text: string): boolean {
  return HIDDEN_PATH_PREFIXES.some((p) => text.includes(p));
}

/** Text that marks Nightshift's fault tooling (helper images, role labels). */
export function mentionsLabTooling(text: string): boolean {
  return /nightshift\.role|nicolaka\/netshoot|nightshift-lab\//i.test(text);
}

/**
 * Free text naming the flag system or the user simulator: flagd and OpenFeature
 * (e.g. a frontend client span `flagd.evaluation.v1.Service/ResolveAll`),
 * Locust and the load generator, and Nightshift's own exporter and OpAMP.
 */
export function mentionsHiddenComponent(text: string): boolean {
  return /(^|[^a-z0-9])(flagd|openfeature|locust|load-?generator|ns-docker-exporter|opamp)([^a-z0-9]|$)/i.test(text);
}

/**
 * Lines the demo services log only because a fault flag is on, naming the
 * mechanism: ad's "High CPU-Load problempattern enabled", "FeatureFlag '…' is
 * activated/enabled", the Kafka "overload simulation", ad's "Triggering a
 * manual garbage collection". Symptoms (errors, slowness) stay visible.
 */
export function mentionsFaultMarker(text: string): boolean {
  return /problem\s*-?pattern|feature\s*-?flag|overload(ing)?\s+(simulation|queue)|manual\s+garbage\s+collection/i.test(text);
}
