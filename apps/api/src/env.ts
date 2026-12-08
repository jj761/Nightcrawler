import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0", ""])
  .default("false")
  .transform((v) => v === "true" || v === "1");

export const ApiEnv = z.object({
  API_HOST: z.string().min(1).default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z
    .string()
    .url()
    .default("postgres://nightshift:nightshift@localhost:5433/nightshift"),
  WEB_ORIGIN: z.string().url().default("http://localhost:5173"),
  NS_ADMIN_TOKEN: z.string().min(1).default("change-me"),
  NS_WEBHOOK_TOKEN: z.string().min(1).default("change-me"),
  NS_LAB_TOKEN: z.string().min(1).default("change-me"),
  LAB_CONTROLLER_URL: z.string().url().default("http://127.0.0.1:7070"),
  NS_AUTO_INVESTIGATE: bool,
  NS_AUTONOMY: z.enum(["suggest", "sandbox-auto"]).default("suggest"),
  /** Config name recorded on live incidents. */
  NS_LIVE_CONFIG: z.string().min(1).default("NS-full"),
});
export type ApiEnv = z.infer<typeof ApiEnv>;

/** Parse the environment or exit with a readable list of what is wrong. */
export function loadApiEnv(env: NodeJS.ProcessEnv = process.env): ApiEnv {
  const parsed = ApiEnv.safeParse(env);
  if (parsed.success) return parsed.data;
  const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
  throw new Error(`Invalid API environment (see .env.example):\n${lines.join("\n")}`);
}
