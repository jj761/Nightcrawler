import { createDb, pingDb } from "@ns/db";
import { loadDotEnv } from "@ns/shared/node";
import { pgAlertStore } from "./alerts/store.ts";
import { createApp } from "./app.ts";
import { loadApiEnv } from "./env.ts";
import { probeLab } from "./lab-probe.ts";

loadDotEnv();
const env = loadApiEnv();
const dbHandle = createDb(env.DATABASE_URL);

const app = createApp({
  health: {
    pingDb: () => pingDb(dbHandle),
    pingLab: () => probeLab(env.LAB_CONTROLLER_URL, env.NS_LAB_TOKEN),
    autoInvestigate: env.NS_AUTO_INVESTIGATE,
    autonomy: env.NS_AUTONOMY,
  },
  alerts: {
    store: pgAlertStore(dbHandle.db),
    webhookToken: env.NS_WEBHOOK_TOKEN,
    config: env.NS_LIVE_CONFIG,
    autoInvestigate: env.NS_AUTO_INVESTIGATE,
    onIncidentOpened: (id) => console.warn(`incident ${id} opened; investigations arrive in M6, nothing started`),
  },
});

const server = app.listen(env.API_PORT, env.API_HOST, () => {
  console.log(`nightshift api listening on http://${env.API_HOST}:${env.API_PORT}`);
  if (env.NS_WEBHOOK_TOKEN === "change-me") console.warn("NS_WEBHOOK_TOKEN is still change-me; set a real token in .env");
  if (env.NS_AUTO_INVESTIGATE)
    console.warn("NS_AUTO_INVESTIGATE=true: alerts will start paid investigations");
});

function shutdown(signal: string): void {
  console.log(`${signal}: shutting down`);
  server.close(() => {
    void dbHandle.close().then(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
