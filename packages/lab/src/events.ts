/**
 * Docker events recorder and the read-side filter.
 * Every lab container event is appended raw to docker-events.jsonl; what the
 * agent may see is decided only when reading.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type Docker from "dockerode";
import { LAB_PROJECT_NAME } from "./compose.ts";

export interface DockerEventRecord {
  /** ISO-8601 with ms */
  at: string;
  /** Docker's timeNano, kept for exact de-duplication on backfill */
  timeNano: string;
  containerId: string;
  service: string;
  role: string;
  action: string;
  exitCode?: number;
}

/** Actions the agent may see (allowlist). `health_status: healthy` etc. collapse to `health_status`. */
export const VISIBLE_ACTIONS = new Set(["die", "start", "restart", "oom", "health_status"]);
/** Roles whose events are never shown. */
export const HIDDEN_ROLES = new Set(["chaos", "infra"]);

export function isVisibleEvent(e: DockerEventRecord): boolean {
  return !HIDDEN_ROLES.has(e.role) && VISIBLE_ACTIONS.has(e.action);
}

export interface EventQuery {
  from?: Date;
  to?: Date;
  service?: string;
}

/** Agent-safe view of an event: no container ids, no roles. */
export interface VisibleEvent {
  at: string;
  service: string;
  action: string;
  exitCode?: number;
}

export function filterEvents(records: DockerEventRecord[], q: EventQuery): VisibleEvent[] {
  const from = q.from?.getTime() ?? -Infinity;
  const to = q.to?.getTime() ?? Infinity;
  return records
    .filter((e) => isVisibleEvent(e))
    .filter((e) => {
      const t = Date.parse(e.at);
      return t >= from && t <= to && (!q.service || e.service === q.service);
    })
    .map((e) => {
      const v: VisibleEvent = { at: e.at, service: e.service, action: e.action };
      if (e.action === "die" && e.exitCode !== undefined) v.exitCode = e.exitCode;
      return v;
    });
}

interface RawDockerEvent {
  Type?: string;
  Action?: string;
  id?: string;
  timeNano?: number | string;
  time?: number;
  Actor?: { ID?: string; Attributes?: Record<string, string> };
}

/** Normalize one raw event; undefined for events that aren't about a lab container. */
export function normalizeEvent(raw: RawDockerEvent): DockerEventRecord | undefined {
  if (raw.Type !== "container" || !raw.Action) return undefined;
  const attrs = raw.Actor?.Attributes ?? {};
  const role = attrs["nightshift.role"];
  const inProject = attrs["com.docker.compose.project"] === LAB_PROJECT_NAME;
  if (!inProject && role !== "chaos") return undefined;
  const timeNano = String(raw.timeNano ?? (raw.time ?? 0) * 1e9);
  const ms = Number(BigInt(timeNano) / 1_000_000n);
  // "health_status: healthy" → "health_status"; "exec_start: sh -c …" → "exec_start"
  const action = raw.Action.split(":")[0]?.trim() ?? raw.Action;
  // Health checks emit three exec_* events every few seconds per container; they are
  // never shown (VISIBLE_ACTIONS) and grew the log to 340 MB in three days.
  if (action.startsWith("exec_")) return undefined;
  const rec: DockerEventRecord = {
    at: new Date(ms).toISOString(),
    timeNano,
    containerId: raw.Actor?.ID ?? raw.id ?? "",
    service: attrs["com.docker.compose.service"] ?? attrs.name ?? "unknown",
    role: role ?? "unknown",
    action,
  };
  if (attrs.exitCode !== undefined) rec.exitCode = Number(attrs.exitCode);
  return rec;
}

export function readEventLog(file: string): DockerEventRecord[] {
  if (!existsSync(file)) return [];
  const out: DockerEventRecord[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as DockerEventRecord);
    } catch {
      // a torn last line after a crash is skipped
    }
  }
  return out;
}

/**
 * Subscribe to the Docker event stream, starting from the last recorded event
 * (backfill), and append each new lab event to `file`. Reconnects on error.
 * Returns a stop function.
 */
export function startEventRecorder(
  docker: Docker,
  file: string,
  log: (s: string) => void = console.log,
): () => void {
  mkdirSync(dirname(file), { recursive: true });
  let stopped = false;
  let current: NodeJS.ReadableStream | undefined;
  const existing = readEventLog(file);
  let lastNano = existing.length > 0 ? BigInt(existing[existing.length - 1]?.timeNano ?? "0") : 0n;
  /** Keys of events at exactly lastNano, so a backfill from that second doesn't duplicate them. */
  const keyOf = (e: DockerEventRecord) => `${e.timeNano}|${e.containerId}|${e.action}`;
  let edge = new Set(existing.filter((e) => BigInt(e.timeNano) === lastNano).map(keyOf));

  const connect = async (): Promise<void> => {
    if (stopped) return;
    const sinceSec = lastNano > 0n ? Number(lastNano / 1_000_000_000n) : Math.floor(Date.now() / 1000);
    try {
      const stream = await docker.getEvents({ since: sinceSec, filters: { type: ["container"] } });
      current = stream;
      let buf = "";
      stream.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let rec: DockerEventRecord | undefined;
          try {
            rec = normalizeEvent(JSON.parse(line) as RawDockerEvent);
          } catch {
            continue;
          }
          if (!rec) continue;
          const nano = BigInt(rec.timeNano);
          if (nano < lastNano || (nano === lastNano && edge.has(keyOf(rec)))) continue;
          if (nano > lastNano) {
            lastNano = nano;
            edge = new Set();
          }
          edge.add(keyOf(rec));
          appendFileSync(file, `${JSON.stringify(rec)}\n`);
        }
      });
      let retried = false;
      const retry = (why: string) => {
        if (stopped || retried) return;
        retried = true;
        log(`docker events stream ${why}; reconnecting`);
        setTimeout(() => void connect(), 2000);
      };
      stream.on("end", () => retry("ended"));
      stream.on("error", (e: Error) => retry(`error: ${e.message}`));
    } catch (e) {
      log(`docker events: ${(e as Error).message}; retrying`);
      setTimeout(() => void connect(), 5000);
    }
  };
  void connect();
  return () => {
    stopped = true;
    (current as unknown as { destroy?: () => void } | undefined)?.destroy?.();
  };
}
