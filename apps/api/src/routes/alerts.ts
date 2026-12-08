/** POST /api/alerts/webhook: Alertmanager → Nightshift (D-009). */
import { timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { processWebhook, type AlertStore, type ProcessResult } from "../alerts/manager.ts";
import { AmWebhookPayload } from "../alerts/payload.ts";
import { HttpError } from "../errors.ts";

export interface AlertsDeps {
  store: AlertStore;
  webhookToken: string;
  /** Config name recorded on live incidents (e.g. "NS-full"). */
  config: string;
  autoInvestigate: boolean;
  /** Called for each new incident when auto-investigation is on (agents arrive in M6). */
  onIncidentOpened?: (incidentId: string) => void;
  now?: () => Date;
}

function bearerOk(header: string | undefined, token: string): boolean {
  const m = /^Bearer (.+)$/.exec(header ?? "");
  if (!m?.[1] || !token) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function alertsRouter(deps: AlertsDeps): Router {
  const router = Router();
  router.post("/alerts/webhook", async (req, res) => {
    if (!bearerOk(req.header("authorization"), deps.webhookToken)) {
      throw new HttpError(401, "unauthorized", "missing or wrong bearer token");
    }
    const parsed = AmWebhookPayload.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "bad_payload", z.prettifyError(parsed.error));
    const result: ProcessResult = await processWebhook(deps.store, parsed.data, {
      config: deps.config,
      now: deps.now?.() ?? new Date(),
    });
    if (deps.autoInvestigate) for (const id of result.opened) deps.onIncidentOpened?.(id);
    res.json({ ...result, autoInvestigate: deps.autoInvestigate });
  });
  return router;
}
