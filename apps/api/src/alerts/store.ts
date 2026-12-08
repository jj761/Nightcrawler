/** Postgres implementation of the incident manager's store. */
import { and, desc, eq, sql } from "drizzle-orm";
import { alerts, events, incidents, type Db } from "@ns/db";
import { newId } from "@ns/shared";
import type { AlertStore, AlertStoreTx } from "./manager.ts";

/** Any constant works; it only has to be the same for every webhook call. */
const INCIDENT_LOCK_KEY = 0x6e735f31; // "ns_1"

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

function txStore(tx: Tx): AlertStoreTx {
  return {
    async latestLiveIncident() {
      const [row] = await tx
        .select({ id: incidents.id, status: incidents.status, openedAt: incidents.openedAt })
        .from(incidents)
        .where(eq(incidents.mode, "live"))
        .orderBy(desc(incidents.openedAt))
        .limit(1);
      return row;
    },
    async alertExists(fingerprint, startsAt, status) {
      const rows = await tx
        .select({ id: alerts.id })
        .from(alerts)
        .where(and(eq(alerts.fingerprint, fingerprint), eq(alerts.startsAt, startsAt), eq(alerts.status, status)))
        .limit(1);
      return rows.length > 0;
    },
    async incidentOfFiring(fingerprint, startsAt) {
      const [row] = await tx
        .select({ incidentId: alerts.incidentId })
        .from(alerts)
        .where(and(eq(alerts.fingerprint, fingerprint), eq(alerts.startsAt, startsAt), eq(alerts.status, "firing")))
        .limit(1);
      return row?.incidentId ?? null;
    },
    async createIncident({ alertName, config, now }) {
      const id = newId("INC");
      await tx.insert(incidents).values({ id, mode: "live", config, status: "opened", openedAt: now, alertNames: [alertName] });
      return id;
    },
    async addAlertName(incidentId, name) {
      await tx
        .update(incidents)
        .set({ alertNames: sql`array_append(${incidents.alertNames}, ${name})` })
        .where(and(eq(incidents.id, incidentId), sql`not (${name} = any(${incidents.alertNames}))`));
    },
    async insertAlert(row) {
      await tx.insert(alerts).values(row).onConflictDoNothing();
    },
    async addEvent(incidentId, type, payload, at) {
      await tx.insert(events).values({ incidentId, type, payload, at });
    },
  };
}

export function pgAlertStore(db: Db): AlertStore {
  return {
    transaction: (fn) =>
      db.transaction(async (tx) => {
        // Serializes concurrent webhook calls (Alertmanager sends one request per
        // alert group, often in parallel), so a storm can't open two incidents.
        await tx.execute(sql`select pg_advisory_xact_lock(${INCIDENT_LOCK_KEY})`);
        return fn(txStore(tx));
      }),
  };
}
