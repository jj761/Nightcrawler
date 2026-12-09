/** Helpers shared by the tool definitions: time parsing, clamping, component names. */
import { z } from "zod";
import { COMPONENTS, normalizeComponent } from "@ns/shared";
import { ToolError, type ToolContext } from "../tool.ts";
import { iso } from "../format.ts";

export { iso };

const MIN = 60_000;

export const TimeText = z
  .string()
  .min(1)
  .max(40)
  .describe('ISO-8601 time (e.g. "2026-12-09T14:05:00Z") or relative to now ("now", "now-30m", "now-2h")');

export const WindowMin = (def: number, max = 360) =>
  z.number().int().min(1).max(max).optional().describe(`Window length in minutes (default ${def}, max ${max})`);

export const ComponentName = z.string().min(1).max(60).describe(`A component: ${COMPONENTS.filter((c) => c !== "traffic").join(", ")}`);

/** Parse an absolute or relative time. */
export function parseTime(text: string, now: number): number {
  const t = text.trim().toLowerCase();
  if (t === "now") return now;
  const rel = /^now\s*([-+])\s*(\d+)\s*(s|m|h|d)$/.exec(t);
  if (rel) {
    const n = Number(rel[2]);
    const unit = { s: 1000, m: MIN, h: 60 * MIN, d: 24 * 60 * MIN }[rel[3] as "s" | "m" | "h" | "d"];
    return rel[1] === "-" ? now - n * unit : now + n * unit;
  }
  const abs = Date.parse(text);
  if (Number.isNaN(abs)) throw new ToolError(`cannot read the time "${text}"; use ISO-8601 or now-<n>m`);
  return abs;
}

/** Resolve [start, end], clamped to [visibleFrom, now]; every clamp is noted. */
export function resolveRange(ctx: ToolContext, start: string, end: string | undefined, notes: string[]): [number, number] {
  const now = ctx.backends.clock.now();
  const visibleFrom = ctx.backends.visibleFrom();
  let s = parseTime(start, now);
  let e = end === undefined ? now : parseTime(end, now);
  if (e > now) {
    notes.push(`end moved to now (${new Date(now).toISOString()}); there is no data from the future`);
    e = now;
  }
  if (s < visibleFrom) {
    notes.push(`start moved to ${new Date(visibleFrom).toISOString()}, the earliest visible data`);
    s = visibleFrom;
  }
  if (s >= e) throw new ToolError("start must be before end");
  return [s, e];
}

/** [now − minutes, now], clamped. */
export function lastMinutes(ctx: ToolContext, minutes: number, notes: string[]): [number, number] {
  const now = ctx.backends.clock.now();
  return resolveRange(ctx, new Date(now - minutes * MIN).toISOString(), undefined, notes);
}

/** A canonical component name, or a ToolError listing the valid ones. */
export function component(name: string): string {
  const c = normalizeComponent(name);
  if (!c || c === "traffic") throw new ToolError(`unknown component "${name}"; valid: ${COMPONENTS.filter((x) => x !== "traffic").join(", ")}`);
  return c;
}

export function optionalComponent(name: string | undefined): string | undefined {
  return name === undefined ? undefined : component(name);
}

