import express, { type Express } from "express";
import helmet from "helmet";
import { errorHandler, notFound } from "./errors.ts";
import { alertsRouter, type AlertsDeps } from "./routes/alerts.ts";
import { healthRouter, type HealthDeps } from "./routes/health.ts";

export interface AppDeps {
  health: HealthDeps;
  alerts?: AlertsDeps;
}

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(helmet());
  app.use(express.json({ limit: "1mb" }));
  app.use("/api", healthRouter(deps.health));
  if (deps.alerts) app.use("/api", alertsRouter(deps.alerts));
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
