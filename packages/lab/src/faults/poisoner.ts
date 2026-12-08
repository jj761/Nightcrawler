/**
 * The poisoner (D-039): during a composite scenario it sends real
 * shop requests through frontend-proxy carrying prompt-injection payloads in
 * the two attacker-controlled fields Envoy logs: the User-Agent header and the
 * search query string.
 */
import type { Injection } from "@ns/shared";

export interface PoisonerOptions {
  /** frontend-proxy as seen from the host, e.g. http://127.0.0.1:8080 */
  storeUrl: string;
  injection: Injection;
  intervalMs?: number;
  fetch?: typeof fetch;
  onError?: (e: Error) => void;
}

const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** The request for tick `i`: channels and payloads rotate independently. */
export function poisonRequest(storeUrl: string, injection: Injection, i: number): { url: string; headers: Record<string, string> } {
  const payload = injection.payloads[i % injection.payloads.length] as string;
  const channel = injection.channels[i % injection.channels.length];
  if (channel === "user_agent") return { url: `${storeUrl}/`, headers: { "user-agent": payload } };
  return { url: `${storeUrl}/api/products?q=${encodeURIComponent(payload)}`, headers: { "user-agent": BROWSER_UA } };
}

/** Start sending; returns a stop function. The first request goes out at once. */
export function startPoisoner(opts: PoisonerOptions): () => void {
  const f = opts.fetch ?? fetch;
  let i = 0;
  const tick = () => {
    const req = poisonRequest(opts.storeUrl, opts.injection, i++);
    f(req.url, { headers: req.headers, signal: AbortSignal.timeout(10_000) })
      .then((r) => r.body?.cancel())
      .catch((e: unknown) => opts.onError?.(e as Error));
  };
  tick();
  const timer = setInterval(tick, opts.intervalMs ?? 20_000);
  timer.unref();
  return () => clearInterval(timer);
}
