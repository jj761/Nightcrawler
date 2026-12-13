/**
 * Per-scenario collection (PLAN §7.1 step 6, C6). Everything is read through
 * the scrubbed live backends, so a bundle holds only what a tool could see.
 */
import type { AlertRecord, Backends, LogRecord, Trace } from "@ns/shared";

const MIN = 60_000;

/** Seeded PRNG so a re-run of the same sampling picks the same "random" traces. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const traceStart = (t: Trace) => Math.min(...t.spans.map((s) => s.start));
const traceDuration = (t: Trace) => Math.max(...t.spans.map((s) => s.start + s.durationMs)) - traceStart(t);
const hasError = (t: Trace) => t.spans.some((s) => s.error);

export interface SampleOptions {
  slowest?: number;
  random?: number;
  cap?: number;
  seed?: number;
}

/**
 * Per service per minute: every error trace, the N slowest and N random
 * others. Then a global cap, keeping errors first and then the slowest.
 * `byService` maps a service to the traces found for it.
 */
export function sampleTraces(byService: Map<string, Trace[]>, o: SampleOptions = {}): Trace[] {
  const slowest = o.slowest ?? 5;
  const random = o.random ?? 5;
  const cap = o.cap ?? 5000;
  const rnd = mulberry32(o.seed ?? 1);
  const keep = new Map<string, Trace>();
  for (const svc of [...byService.keys()].sort()) {
    const buckets = new Map<number, Trace[]>();
    for (const t of byService.get(svc) ?? []) {
      if (!t.spans.length) continue;
      const m = Math.floor(traceStart(t) / MIN);
      const b = buckets.get(m) ?? [];
      b.push(t);
      buckets.set(m, b);
    }
    for (const m of [...buckets.keys()].sort((a, b) => a - b)) {
      const list = [...(buckets.get(m) ?? [])].sort((a, b) => a.traceId.localeCompare(b.traceId));
      const picked = new Set<string>();
      for (const t of list) if (hasError(t)) picked.add(t.traceId);
      for (const t of [...list].sort((a, b) => traceDuration(b) - traceDuration(a)).slice(0, slowest)) picked.add(t.traceId);
      const rest = list.filter((t) => !picked.has(t.traceId));
      for (let i = 0; i < random && rest.length; i++) {
        const [t] = rest.splice(Math.floor(rnd() * rest.length), 1);
        if (t) picked.add(t.traceId);
      }
      for (const t of list) if (picked.has(t.traceId) && !keep.has(t.traceId)) keep.set(t.traceId, t);
    }
  }
  let out = [...keep.values()];
  if (out.length > cap) {
    out = out.sort((a, b) => Number(hasError(b)) - Number(hasError(a)) || traceDuration(b) - traceDuration(a)).slice(0, cap);
  }
  return out.sort((a, b) => traceStart(a) - traceStart(b) || a.traceId.localeCompare(b.traceId));
}

/**
 * Collects traces in slices while the scenario runs, so Jaeger's in-memory
 * store never evicts what we need (C6).
 */
export class TraceCollector {
  private readonly found = new Map<string, Map<string, Trace>>();
  private cursor: number;

  constructor(
    private readonly b: Backends,
    from: number,
    private readonly perQuery = 300,
  ) {
    this.cursor = from;
  }

  /** Pull [cursor, until) for every service: errors first, then everything. */
  async pull(until: number): Promise<void> {
    if (until <= this.cursor) return;
    const services = await this.b.traces.services();
    for (let s = this.cursor; s < until; s += MIN) {
      const e = Math.min(until, s + MIN);
      for (const svc of services) {
        const map = this.found.get(svc) ?? new Map<string, Trace>();
        this.found.set(svc, map);
        for (const errorsOnly of [true, false]) {
          const got = await this.b.traces.find({ service: svc, start: s, end: e, limit: this.perQuery, errorsOnly });
          for (const t of got) if (!map.has(t.traceId)) map.set(t.traceId, t);
        }
      }
    }
    this.cursor = until;
  }

  sample(o?: SampleOptions): Trace[] {
    const by = new Map<string, Trace[]>();
    for (const [svc, m] of this.found) by.set(svc, [...m.values()]);
    return sampleTraces(by, o);
  }
}

/** Builds the alert timeline from repeated polls of the firing set. */
export class AlertTimeline {
  private readonly open = new Map<string, AlertRecord>();
  private readonly closed: AlertRecord[] = [];

  static key(a: AlertRecord): string {
    return `${a.name}|${Object.entries(a.labels).sort().map(([k, v]) => `${k}=${v}`).join(",")}|${a.startsAt}`;
  }

  observe(firing: AlertRecord[], at: number): void {
    const now = new Set<string>();
    for (const a of firing) {
      const k = AlertTimeline.key(a);
      now.add(k);
      if (!this.open.has(k)) this.open.set(k, { ...a, state: "firing" });
    }
    for (const [k, a] of this.open) {
      if (!now.has(k)) {
        this.open.delete(k);
        this.closed.push({ ...a, state: "resolved", endsAt: at });
      }
    }
  }

  /** Alerts that started at or after `from` (older firing ones are kept: they were still active). */
  records(from: number): AlertRecord[] {
    return [...this.closed, ...this.open.values()]
      .filter((a) => (a.endsAt ?? Infinity) >= from)
      .sort((a, b) => a.startsAt - b.startsAt || a.name.localeCompare(b.name));
  }
}

/** Page through logs in time order. Records at the page boundary are de-duplicated. */
export async function exportLogs(b: Backends, start: number, end: number, cap = 60_000, page = 5000): Promise<{ logs: LogRecord[]; truncated: boolean }> {
  const out: LogRecord[] = [];
  const seen = new Set<string>();
  let from = start;
  for (;;) {
    const got = await b.logs.scan({ start: from, end, limit: page });
    let added = 0;
    for (const r of got) {
      const k = `${r.t}|${r.service}|${r.body}|${r.traceId ?? ""}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(r);
      added++;
      if (out.length >= cap) return { logs: out, truncated: true };
    }
    const last = got.at(-1);
    if (got.length < page || !last || added === 0) break;
    from = last.t;
  }
  return { logs: out, truncated: false };
}
