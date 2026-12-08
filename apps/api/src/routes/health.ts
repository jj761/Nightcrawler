import { Router } from "express";

export type ProbeResult = "ok" | "down" | "unconfigured";

export interface HealthDeps {
  pingDb(): Promise<boolean>;
  pingLab(): Promise<ProbeResult>;
  autoInvestigate: boolean;
  autonomy: string;
}

export function healthRouter(deps: HealthDeps): Router {
  const router = Router();
  router.get("/health", async (_req, res) => {
    const [dbOk, lab] = await Promise.all([deps.pingDb(), deps.pingLab()]);
    const db: ProbeResult = dbOk ? "ok" : "down";
    res.status(dbOk ? 200 : 503).json({
      status: dbOk ? (lab === "ok" ? "ok" : "degraded") : "down",
      db,
      lab,
      autoInvestigate: deps.autoInvestigate,
      autonomy: deps.autonomy,
    });
  });
  return router;
}
