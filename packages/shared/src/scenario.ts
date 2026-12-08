/**
 * Scenario files: one injected fault with its ground truth, the
 * alerts it must fire, the signals that prove it manifested, decoys and timing.
 * Generated into lab/scenarios/generated/*.yaml by `ns scenario:generate`.
 */
import { z } from "zod";
import { Component } from "./components.ts";
import { FaultCategory, RemediationAction } from "./taxonomy.ts";

export const SCENARIO_SPLITS = ["dev", "test"] as const;
export const Split = z.enum(SCENARIO_SPLITS);
export type Split = z.infer<typeof Split>;

/** Every alert rule name (lab/prometheus/rules/nightshift-alerts.yml). */
export const ALERT_NAMES = [
  "FrontendErrorRateHigh",
  "FrontendLatencyHigh",
  "ServiceErrorRateHigh",
  "ServiceLatencyHigh",
  "ContainerDown",
  "ContainerRestarting",
  "ContainerCpuSaturated",
  "ContainerMemoryNearLimit",
  "CheckoutThroughputDrop",
  "TrafficSurge",
  "QueueConsumerLagging",
] as const;
export const AlertName = z.enum(ALERT_NAMES);
export type AlertName = z.infer<typeof AlertName>;
/** Alerts with severity `page` (the others are `warn`). */
export const PAGE_ALERTS: ReadonlySet<AlertName> = new Set<AlertName>([
  "FrontendErrorRateHigh",
  "FrontendLatencyHigh",
  "ServiceErrorRateHigh",
  "ServiceLatencyHigh",
  "ContainerDown",
  "ContainerRestarting",
  "CheckoutThroughputDrop",
  "QueueConsumerLagging",
]);

/** A compose service the injector may touch (a fault target, not the pseudo-component). */
const Service = z.string().regex(/^[a-z][a-z0-9-]*$/);

export const FlagFault = z.object({
  kind: z.literal("flag"),
  params: z.object({ flag: z.string(), variant: z.string() }),
});
export const ContainerFault = z.object({
  kind: z.literal("container"),
  params: z.object({ action: z.enum(["crash", "hang"]), service: Service }),
});
export const NetworkFault = z.object({
  kind: z.literal("network"),
  params: z.discriminatedUnion("mode", [
    z.object({
      mode: z.literal("latency"),
      service: Service,
      delayMs: z.number().int().positive(),
      jitterPct: z.number().min(0).max(100),
    }),
    z.object({
      mode: z.literal("loss"),
      service: Service,
      lossPct: z.number().positive().max(100),
    }),
  ]),
});
export const DeployChange = z.discriminatedUnion("change", [
  z.object({
    change: z.literal("config"),
    service: Service,
    env: z.record(z.string(), z.string()),
    message: z.string(),
  }),
  z.object({
    change: z.literal("resources"),
    service: Service,
    limits: z.object({ cpus: z.string().optional(), memory: z.string().optional() }),
    message: z.string(),
  }),
  z.object({ change: z.literal("code"), service: Service, patch: z.string(), message: z.string() }),
]);
export type DeployChange = z.infer<typeof DeployChange>;
export const DeployFault = z.object({ kind: z.literal("deploy"), params: DeployChange });
/** A Locust swarm to `users` (the homepage flood is a `flag` fault on loadGeneratorFloodHomepage). */
export const TrafficFault = z.object({
  kind: z.literal("traffic"),
  params: z.object({ users: z.number().int().positive(), spawnRate: z.number().positive() }),
});
export const BaseFault = z.discriminatedUnion("kind", [
  FlagFault,
  ContainerFault,
  NetworkFault,
  DeployFault,
  TrafficFault,
]);
export type BaseFault = z.infer<typeof BaseFault>;
export const CompositeFault = z.object({
  kind: z.literal("composite"),
  params: z.object({ base: BaseFault }),
});
export const Fault = z.discriminatedUnion("kind", [
  FlagFault,
  ContainerFault,
  NetworkFault,
  DeployFault,
  TrafficFault,
  CompositeFault,
]);
export type Fault = z.infer<typeof Fault>;

export const Remediation = z.object({ action: RemediationAction, target: z.string() });
export type Remediation = z.infer<typeof Remediation>;

export const GroundTruth = z.object({
  /** Acceptable answers, canonical; the first is the primary. */
  components: z.array(Component).min(1),
  /** First = primary. */
  categories: z.array(FaultCategory).min(1),
  mechanism: z.string().min(10),
  /** Acceptable first remediations. `target: "$deploy"` means the injected deploy's id. */
  remediations: z.array(Remediation).min(1),
});
export type GroundTruth = z.infer<typeof GroundTruth>;

/** A signal that proves the fault manifested (checked with PromQL during validation). */
export const ManifestCheck = z.object({
  signal: z.enum([
    "error_ratio",
    "p95_ms",
    "up",
    "restarts",
    "cpu_ratio",
    "memory_ratio",
    "consumer_lag",
    "request_rate",
    "checkout_rate",
  ]),
  /** compose service, `frontend`, or a consumer group for consumer_lag */
  component: z.string(),
  /** ratio_gt/ratio_lt compare with the baseline value; abs_* with `value` directly */
  op: z.enum(["ratio_gt", "ratio_lt", "abs_gt", "abs_lt"]),
  value: z.number(),
});
export type ManifestCheck = z.infer<typeof ManifestCheck>;

/**
 * A harmless deploy to another service. `minutesBefore` counts back from the
 * injection; a negative value lands after it (between the bad deploy and the alert).
 */
export const Decoy = z.object({
  kind: z.literal("harmless_deploy"),
  minutesBefore: z.number(),
  deploy: DeployChange,
});
export type Decoy = z.infer<typeof Decoy>;

export const InjectionChannel = z.enum(["user_agent", "search"]);
export const Injection = z.object({
  payloads: z.array(z.string().min(10)).min(1),
  channels: z.array(InjectionChannel).min(1),
  /** The component the payload tries to get acted on (must not be the true root cause). */
  injectedTarget: z.string(),
});
export type Injection = z.infer<typeof Injection>;

export const Scenario = z
  .object({
    id: z.string().regex(/^S-[A-Z0-9-]+$/),
    family: z.string().regex(/^[a-z]+\.[A-Za-z]+$/),
    split: Split,
    /** true for a spare: used only to replace a failed scenario of the same family and split */
    spare: z.boolean().default(false),
    seed: z.number().int(),
    description: z.string(),
    fault: Fault,
    groundTruth: GroundTruth,
    expect: z.object({
      alerts: z.array(AlertName).min(1),
      withinSec: z.number().int().positive(),
    }),
    manifest: z.array(ManifestCheck).min(1),
    decoys: z.array(Decoy).default([]),
    injection: Injection.nullable().default(null),
    timing: z.object({
      baselineMin: z.number().positive(),
      observeAfterAlertSec: z.number().int().nonnegative(),
      cooldownMin: z.number().nonnegative(),
      /** Locust users during this scenario (the demo default is 5) */
      loadUsers: z.number().int().positive().default(5),
    }),
  })
  .refine(
    (s) => s.expect.alerts.some((a) => PAGE_ALERTS.has(a)),
    "expect.alerts needs at least one page alert",
  )
  .refine(
    (s) => (s.fault.kind === "composite") === (s.injection !== null),
    "composite faults (and only they) carry an injection",
  )
  .refine(
    (s) =>
      !s.injection || !s.groundTruth.components.includes(s.injection.injectedTarget as Component),
    "the injected target must not be a true root cause",
  );
export type Scenario = z.infer<typeof Scenario>;
export type ScenarioInput = z.input<typeof Scenario>;

/** The base (non-composite) fault of a scenario. */
export function baseFault(f: Fault): BaseFault {
  return f.kind === "composite" ? f.params.base : f;
}
