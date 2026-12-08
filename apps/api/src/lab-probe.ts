import type { ProbeResult } from "./routes/health.ts";

/** GET <controller>/health with a short timeout. */
export async function probeLab(url: string, token: string, timeoutMs = 1500): Promise<ProbeResult> {
  try {
    const res = await fetch(new URL("/health", url), {
      headers: { "x-ns-lab-token": token },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok ? "ok" : "down";
  } catch {
    return "down";
  }
}
