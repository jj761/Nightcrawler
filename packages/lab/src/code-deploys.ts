/**
 * Code deploys (D-012): a patch from lab/patches is applied to the
 * pinned demo source, and the changed files are layered onto the service's
 * released image (`FROM <demo image>` + `COPY`). The image is tagged
 * `astronomy-shop/<service>:<sha>` and built ahead of time, so the deploy
 * itself is only an image swap.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { applyPatch, parsePatch } from "diff";
import { execAsync, mustSucceed } from "./exec.ts";
import type { LabPaths } from "./paths.ts";

/** Services whose image can take a code patch, and where their sources live in the image. */
export const CODE_SERVICES: Readonly<Record<string, { src: string; imageDir: string }>> = {
  payment: { src: "src/payment/", imageDir: "/usr/src/app/" },
  quote: { src: "src/quote/", imageDir: "/var/www/" },
};

export function patchesDir(paths: LabPaths): string {
  return join(paths.root, "lab", "patches");
}

export function listPatches(paths: LabPaths): string[] {
  const dir = patchesDir(paths);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".patch"))
    .map((f) => f.slice(0, -".patch".length))
    .sort();
}

export function readPatch(paths: LabPaths, name: string): string {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`bad patch name ${name}`);
  const file = join(patchesDir(paths), `${name}.patch`);
  if (!existsSync(file)) throw new Error(`no patch ${name}`);
  return readFileSync(file, "utf8").replace(/\r\n/g, "\n");
}

const stripPrefix = (p: string | undefined) => (p ?? "").replace(/^[ab]\//, "");

/** The service a patch belongs to (every file must be under one service's source dir). */
export function patchService(patchText: string): string {
  const files = parsePatch(patchText).map((p) => stripPrefix(p.newFileName));
  for (const [service, { src }] of Object.entries(CODE_SERVICES)) {
    if (files.length > 0 && files.every((f) => f.startsWith(src))) return service;
  }
  throw new Error(`patch touches files outside one service: ${files.join(", ")}`);
}

export function codeImageTag(service: string, patchText: string): string {
  return `astronomy-shop/${service}:${createHash("sha1").update(patchText).digest("hex").slice(0, 10)}`;
}

/** Apply a patch to the pinned sources (line endings normalized to LF). */
export function applyCodePatch(demoDir: string, patchText: string): Array<{ rel: string; content: string }> {
  return parsePatch(patchText).map((p) => {
    const rel = stripPrefix(p.oldFileName);
    const source = readFileSync(join(demoDir, rel), "utf8").replace(/\r\n/g, "\n");
    const out = applyPatch(source, p);
    if (out === false) throw new Error(`patch does not apply to ${rel}`);
    return { rel, content: out };
  });
}

export function overlayDockerfile(baseImage: string, service: string, rels: string[]): string {
  const target = CODE_SERVICES[service];
  if (!target) throw new Error(`${service} takes no code patches`);
  const copies = rels.map((rel) => `COPY ${rel} ${target.imageDir}${rel.slice(target.src.length)}`);
  return [`FROM ${baseImage}`, ...copies, ""].join("\n");
}

/** The diff as the service's own repo would show it (paths relative to the service). */
export function repoDiff(patchText: string, service: string): string {
  const src = CODE_SERVICES[service]?.src ?? "";
  return patchText.replaceAll(`a/${src}`, "a/").replaceAll(`b/${src}`, "b/").trimEnd();
}

async function imageExists(tag: string): Promise<boolean> {
  return (await execAsync("docker", ["image", "inspect", "--format", "{{.Id}}", tag])).code === 0;
}

/** Build (or reuse) the image for a patch. Returns the tag and the diff for the deploy record. */
export async function buildCodeImage(
  paths: LabPaths,
  service: string,
  patch: string,
  baseImage: string,
): Promise<{ image: string; diff: string }> {
  const text = readPatch(paths, patch);
  if (patchService(text) !== service) throw new Error(`patch ${patch} is not for ${service}`);
  const image = codeImageTag(service, text);
  if (!(await imageExists(image))) {
    const dir = join(paths.benchLab, "src-overlay", patch);
    rmSync(dir, { recursive: true, force: true });
    const files = applyCodePatch(paths.demoDir, text);
    for (const f of files) {
      mkdirSync(dirname(join(dir, f.rel)), { recursive: true });
      writeFileSync(join(dir, f.rel), f.content);
    }
    writeFileSync(join(dir, "Dockerfile"), overlayDockerfile(baseImage, service, files.map((f) => f.rel)));
    mustSucceed(await execAsync("docker", ["build", "-q", "-t", image, dir]), `docker build ${image}`);
  }
  return { image, diff: repoDiff(text, service) };
}
