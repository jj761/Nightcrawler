/** Bundle writer and reader. The reader never touches ground_truth.json (see scorer/ground-truth.ts). */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AlertRecord, ContainerStatus, Deploy, DockerEvent, LogRecord, ServiceConfig, Trace } from "@ns/shared";
import type { Edge } from "@ns/prepass";
import { BundleManifest, DATA_FILES, GROUND_TRUTH_FILE, MANIFEST_FILE, type DataFile } from "./manifest.ts";

export interface BundleData {
  alerts: AlertRecord[];
  traces: Trace[];
  logs: LogRecord[];
  events: DockerEvent[];
  deploys: Deploy[];
  configs: ServiceConfig[];
  containers: ContainerStatus[];
  topology: Edge[];
}

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");

function serialize(data: BundleData): Record<DataFile, string> {
  return {
    "alerts.json": `${JSON.stringify(data.alerts, null, 1)}\n`,
    "traces.jsonl": jsonl(data.traces),
    "logs.jsonl": jsonl(data.logs),
    "docker_events.jsonl": jsonl(data.events),
    "deploys.json": `${JSON.stringify(data.deploys, null, 1)}\n`,
    "configs.json": `${JSON.stringify(data.configs, null, 1)}\n`,
    "containers.json": `${JSON.stringify(data.containers, null, 1)}\n`,
    "topology.json": `${JSON.stringify(data.topology, null, 1)}\n`,
  };
}

/**
 * Write a bundle atomically: into `<dir>.tmp`, then rename. Checksums and
 * counts are filled in here.
 */
export function writeBundle(
  dir: string,
  manifest: Omit<BundleManifest, "checksums" | "counts">,
  data: BundleData,
  groundTruth: unknown,
): BundleManifest {
  const tmp = `${dir}.tmp`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const checksums: Record<string, string> = {};
  for (const [name, text] of Object.entries(serialize(data))) {
    writeFileSync(join(tmp, name), text);
    checksums[name] = sha256(text);
  }
  const gt = `${JSON.stringify(groundTruth, null, 2)}\n`;
  writeFileSync(join(tmp, GROUND_TRUTH_FILE), gt);
  checksums[GROUND_TRUTH_FILE] = sha256(gt);
  const counts = {
    alerts: data.alerts.length,
    traces: data.traces.length,
    spans: data.traces.reduce((n, t) => n + t.spans.length, 0),
    logs: data.logs.length,
    events: data.events.length,
    deploys: data.deploys.length,
    configs: data.configs.length,
    containers: data.containers.length,
    edges: data.topology.length,
  };
  const full = BundleManifest.parse({ ...manifest, counts, checksums });
  writeFileSync(join(tmp, MANIFEST_FILE), `${JSON.stringify(full, null, 2)}\n`);
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
  return full;
}

export function readManifest(dir: string): BundleManifest {
  return BundleManifest.parse(JSON.parse(readFileSync(join(dir, MANIFEST_FILE), "utf8")));
}

function readJsonl<T>(file: string): T[] {
  const text = readFileSync(file, "utf8");
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as T);
}

/** The tool-visible data of a bundle. */
export function readBundleData(dir: string): BundleData {
  const json = <T>(f: DataFile) => JSON.parse(readFileSync(join(dir, f), "utf8")) as T;
  return {
    alerts: json<AlertRecord[]>("alerts.json"),
    traces: readJsonl<Trace>(join(dir, "traces.jsonl")),
    logs: readJsonl<LogRecord>(join(dir, "logs.jsonl")),
    events: readJsonl<DockerEvent>(join(dir, "docker_events.jsonl")),
    deploys: json<Deploy[]>("deploys.json"),
    configs: json<ServiceConfig[]>("configs.json"),
    containers: json<ContainerStatus[]>("containers.json"),
    topology: json<Edge[]>("topology.json"),
  };
}

/** Files whose checksum does not match the manifest (missing files count). */
export function checksumMismatches(dir: string, manifest: BundleManifest): string[] {
  const bad: string[] = [];
  for (const name of [...DATA_FILES, GROUND_TRUTH_FILE]) {
    const f = join(dir, name);
    if (!existsSync(f) || sha256(readFileSync(f)) !== manifest.checksums[name]) bad.push(name);
  }
  return bad;
}

/** Bundle directories under a root, sorted. */
export function listBundles(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.endsWith(".tmp") && existsSync(join(root, d.name, MANIFEST_FILE)))
    .map((d) => join(root, d.name))
    .sort();
}

/**
 * Re-apply a filter to the data files of an existing bundle and rewrite them
 * with fresh checksums and counts. Used when scrub rules tighten after a
 * recording; ground_truth.json and the times are left as they are.
 */
export function rewriteBundleData(dir: string, transform: (data: BundleData) => BundleData): string[] {
  const manifest = readManifest(dir);
  const before = serialize(readBundleData(dir));
  const data = transform(readBundleData(dir));
  const after = serialize(data);
  const changed = (Object.keys(after) as DataFile[]).filter((f) => after[f] !== before[f]);
  if (!changed.length) return [];
  const counts = {
    ...manifest.counts,
    alerts: data.alerts.length,
    traces: data.traces.length,
    spans: data.traces.reduce((n, t) => n + t.spans.length, 0),
    logs: data.logs.length,
    events: data.events.length,
    deploys: data.deploys.length,
    configs: data.configs.length,
    containers: data.containers.length,
    edges: data.topology.length,
  };
  const checksums = { ...manifest.checksums };
  for (const f of changed) {
    writeFileSync(join(dir, f), after[f]);
    checksums[f] = sha256(after[f]);
  }
  writeFileSync(join(dir, MANIFEST_FILE), `${JSON.stringify(BundleManifest.parse({ ...manifest, counts, checksums }), null, 2)}\n`);
  return changed;
}
