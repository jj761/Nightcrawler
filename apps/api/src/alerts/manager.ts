/**
 * Incident manager v0 (D-029):
 * - every alert is stored once per (fingerprint, startsAt, status);
 * - a firing `page` alert attaches to the latest live incident if that incident
 *   is being worked on (investigating … verifying) or was opened in the last
 *   10 minutes; otherwise it opens one. An incident still in `opened` is idle
 *   (nothing started it, e.g. NS_AUTO_INVESTIGATE=false), so after 10 minutes
 *   it stops absorbing new alerts;
 * - `warn` alerts never open incidents; they attach under the same rule;
 * - a resolved alert goes to the incident its firing alert went to.
 */
import { endsAtOrNull, severityOf, type AmWebhookPayload, type Severity } from "./payload.ts";

export const ATTACH_WINDOW_MS = 10 * 60_000;
export const TERMINAL_STATUSES = new Set(["resolved", "escalated", "failed"]);
/** Open but nothing is working on it. */
export const IDLE_STATUSES = new Set(["opened"]);

export interface IncidentSummary {
  id: string;
  status: string;
  openedAt: Date;
}

export interface NewAlertRow {
  incidentId: string | null;
  fingerprint: string;
  name: string;
  status: "firing" | "resolved";
  labels: Record<string, string>;
  annotations: Record<string, string>;
  startsAt: Date;
  endsAt: Date | null;
  severity: Severity;
}

/** Storage the manager needs. `transaction` must serialize concurrent webhook calls. */
export interface AlertStore {
  transaction<T>(fn: (tx: AlertStoreTx) => Promise<T>): Promise<T>;
}
export interface AlertStoreTx {
  latestLiveIncident(): Promise<IncidentSummary | undefined>;
  alertExists(fingerprint: string, startsAt: Date, status: string): Promise<boolean>;
  incidentOfFiring(fingerprint: string, startsAt: Date): Promise<string | null>;
  createIncident(p: { alertName: string; config: string; now: Date }): Promise<string>;
  addAlertName(incidentId: string, name: string): Promise<void>;
  insertAlert(row: NewAlertRow): Promise<void>;
  addEvent(incidentId: string, type: string, payload: Record<string, unknown>, at: Date): Promise<void>;
}

export interface ProcessResult {
  stored: number;
  duplicates: number;
  opened: string[];
  attached: string[];
}

/** Being worked on: an investigation, a pending decision or a remediation. */
export function isActive(i: IncidentSummary): boolean {
  return !TERMINAL_STATUSES.has(i.status) && !IDLE_STATUSES.has(i.status);
}

export function canAttach(i: IncidentSummary | undefined, now: Date): i is IncidentSummary {
  return !!i && (isActive(i) || now.getTime() - i.openedAt.getTime() < ATTACH_WINDOW_MS);
}

export async function processWebhook(
  store: AlertStore,
  payload: AmWebhookPayload,
  opts: { config: string; now?: Date },
): Promise<ProcessResult> {
  const now = opts.now ?? new Date();
  return store.transaction(async (tx) => {
    const result: ProcessResult = { stored: 0, duplicates: 0, opened: [], attached: [] };
    // Process older alerts first so the first page alert of a storm opens the incident.
    const alerts = [...payload.alerts].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
    for (const a of alerts) {
      const startsAt = new Date(a.startsAt);
      if (await tx.alertExists(a.fingerprint, startsAt, a.status)) {
        result.duplicates++;
        continue;
      }
      const name = a.labels.alertname as string;
      const severity = severityOf(a.labels);
      let incidentId: string | null = null;

      if (a.status === "firing") {
        const latest = await tx.latestLiveIncident();
        if (severity === "page") {
          if (canAttach(latest, now)) {
            incidentId = latest.id;
            if (!result.attached.includes(incidentId) && !result.opened.includes(incidentId)) result.attached.push(incidentId);
          } else {
            incidentId = await tx.createIncident({ alertName: name, config: opts.config, now });
            result.opened.push(incidentId);
            await tx.addEvent(incidentId, "incident_opened", { alert: name, fingerprint: a.fingerprint }, now);
          }
        } else if (canAttach(latest, now)) {
          incidentId = latest.id;
        }
      } else {
        incidentId = await tx.incidentOfFiring(a.fingerprint, startsAt);
      }

      await tx.insertAlert({
        incidentId,
        fingerprint: a.fingerprint,
        name,
        status: a.status,
        labels: a.labels,
        annotations: a.annotations,
        startsAt,
        endsAt: endsAtOrNull(a.endsAt),
        severity,
      });
      result.stored++;
      if (incidentId) {
        if (a.status === "firing") await tx.addAlertName(incidentId, name);
        await tx.addEvent(
          incidentId,
          a.status === "firing" ? "alert_firing" : "alert_resolved",
          { alert: name, severity, fingerprint: a.fingerprint, labels: a.labels, startsAt: a.startsAt },
          now,
        );
      }
    }
    return result;
  });
}
