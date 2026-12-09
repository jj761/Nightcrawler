/**
 * Tool framework (PLAN §8.1). A tool is defined once: name, a description for
 * the model, a zod input schema (sent as strict JSON Schema), the roles that
 * may use it, and a read-only `execute`. `runTool` validates the input,
 * enforces roles, records the call in the ledger and renders the result
 * within the output budget. Errors come back as `is_error`, never thrown.
 */
import { z } from "zod";
import type { AlertRecord, Backends } from "@ns/shared";
import { renderResult } from "./format.ts";
import type { Ledger } from "./ledger.ts";

export const ROLES = ["lead", "critic", "metrics", "traces", "logs", "changes", "infra"] as const;
export type Role = (typeof ROLES)[number];
export const SPECIALISTS = ["metrics", "traces", "logs", "changes", "infra"] as const satisfies readonly Role[];
export const ANY_ROLE: readonly Role[] = ROLES;

/** Evidence families: report grounding needs ≥2 distinct families (PLAN §9.6). */
export type ToolFamily = "context" | "metrics" | "traces" | "logs" | "changes" | "infra" | "knowledge";

export interface IncidentContext {
  incidentId: string;
  alerts: AlertRecord[];
}

export interface Runbooks {
  get(component: string): string | undefined;
}

export interface MemoryHit {
  incidentId: string;
  summary: string;
  rootCause: string;
  fix: string;
  similarity: number;
}

export interface MemorySearch {
  search(query: string, k: number): Promise<MemoryHit[]>;
}

/** Blast-radius ranking computed by the pre-pass; tools only display it. */
export interface BlastRadius {
  markdown: string;
  rows: Array<Record<string, unknown>>;
}

export interface ToolContext {
  /** Already scrubbed (see scrubBackends). */
  backends: Backends;
  ledger: Ledger;
  role: Role;
  incident?: IncidentContext;
  blastRadius?: BlastRadius;
  runbooks?: Runbooks;
  memory?: MemorySearch;
  /** Datastore edges from knowledge/services.yaml (spans don't show every dependency). */
  staticEdges?: ReadonlyArray<{ from: string; to: string }>;
  /** Called once per tool execution (budgets, events). */
  onCall?: (tool: string, evidenceId: string) => void;
}

export class ToolError extends Error {}

export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  input: S;
  roles: readonly Role[];
  family: ToolFamily;
  execute(input: z.infer<S>, ctx: ToolContext, notes: string[]): Promise<Record<string, unknown>>;
}

export function defineTool<S extends z.ZodType>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

// Keywords outside the strict tool-schema subset; the zod schema still enforces them after parsing.
const UNSUPPORTED = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "pattern", "maxItems", "format", "$schema"]);

function strictify(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictify);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (UNSUPPORTED.has(k)) continue;
    if (k === "minItems" && typeof v === "number" && v > 1) continue;
    // Keys under `properties` are input field names, not keywords: keep them all.
    out[k] =
      k === "properties" && v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([name, sub]) => [name, strictify(sub)]))
        : strictify(v);
  }
  if (out.type === "object") out.additionalProperties = false;
  return out;
}

/** JSON Schema for the API (`strict: true`): objects closed, only supported keywords. */
export function inputJsonSchema(tool: ToolDef): Record<string, unknown> {
  return strictify(z.toJSONSchema(tool.input, { io: "input", unrepresentable: "any" })) as Record<string, unknown>;
}

export interface ToolResult {
  evidenceId: string;
  content: string;
  isError: boolean;
}

function short(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/\s+/g, " ").slice(0, 300);
}

/** Run one tool call. `evidenceId` comes from `ctx.ledger.reserve`. */
export async function runTool(tool: ToolDef, rawInput: unknown, ctx: ToolContext, evidenceId: string): Promise<ToolResult> {
  const started = Date.now();
  const notes: string[] = [];
  let content: string;
  let isError = false;
  if (!tool.roles.includes(ctx.role)) {
    isError = true;
    content = renderResult(evidenceId, { error: `tool ${tool.name} is not available to the ${ctx.role} role` });
  } else {
    const parsed = tool.input.safeParse(rawInput ?? {});
    if (!parsed.success) {
      isError = true;
      const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
      content = renderResult(evidenceId, { error: `INVALID_INPUT: ${issues}` });
    } else {
      try {
        content = renderResult(evidenceId, await tool.execute(parsed.data, ctx, notes), notes);
      } catch (e) {
        isError = true;
        content = renderResult(evidenceId, { error: e instanceof ToolError ? e.message : `backend error: ${short(e)}` });
      }
    }
  }
  ctx.onCall?.(tool.name, evidenceId);
  await ctx.ledger.record({
    id: evidenceId,
    role: ctx.role,
    tool: tool.name,
    input: rawInput,
    result: content,
    isError,
    at: new Date(started).toISOString(),
    durationMs: Date.now() - started,
  });
  return { evidenceId, content, isError };
}

/**
 * Run a batch of tool calls concurrently (at most `limit` at a time). Ids are
 * reserved in call order first, so numbering never depends on timing.
 */
export async function runTools(
  calls: Array<{ tool: ToolDef; input: unknown }>,
  ctx: ToolContext,
  limit = 6,
): Promise<ToolResult[]> {
  const ids = ctx.ledger.reserve(calls.length);
  const results = new Array<ToolResult>(calls.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < calls.length; i = next++) {
      const c = calls[i] as { tool: ToolDef; input: unknown };
      results[i] = await runTool(c.tool, c.input, ctx, ids[i] as string);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, calls.length) }, worker));
  return results;
}
