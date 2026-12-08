/** Alertmanager webhook payload, version 4. */
import { z } from "zod";

const Labels = z.record(z.string(), z.string());

export const AmAlert = z.object({
  status: z.enum(["firing", "resolved"]),
  labels: Labels.refine((l) => typeof l.alertname === "string" && l.alertname.length > 0, "labels.alertname is required"),
  annotations: Labels.default({}),
  startsAt: z.iso.datetime({ offset: true }),
  /** "0001-01-01T00:00:00Z" while firing */
  endsAt: z.iso.datetime({ offset: true }).optional(),
  generatorURL: z.string().optional(),
  fingerprint: z.string().min(1),
});
export type AmAlert = z.infer<typeof AmAlert>;

export const AmWebhookPayload = z.object({
  version: z.literal("4"),
  groupKey: z.string(),
  truncatedAlerts: z.number().int().nonnegative().default(0),
  status: z.enum(["firing", "resolved"]),
  receiver: z.string(),
  groupLabels: Labels.default({}),
  commonLabels: Labels.default({}),
  commonAnnotations: Labels.default({}),
  externalURL: z.string().default(""),
  alerts: z.array(AmAlert).min(1).max(500),
});
export type AmWebhookPayload = z.infer<typeof AmWebhookPayload>;

/** Alertmanager's zero time means "no end yet". */
export function endsAtOrNull(endsAt: string | undefined): Date | null {
  if (!endsAt || endsAt.startsWith("0001-01-01")) return null;
  return new Date(endsAt);
}

export type Severity = "page" | "warn";

/** Only an explicit `page` pages; anything else is context. */
export function severityOf(labels: Record<string, string>): Severity {
  return labels.severity === "page" ? "page" : "warn";
}
