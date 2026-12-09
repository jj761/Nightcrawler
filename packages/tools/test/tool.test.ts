import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Ledger, MemorySink, digest } from "../src/ledger.ts";
import { READ_TOOLS, toolsForRole } from "../src/tools/index.ts";
import { ROLES, ToolError, defineTool, inputJsonSchema, runTool, runTools, type ToolContext } from "../src/tool.ts";
import { fixtureBackends } from "../src/backends/fixture.ts";
import { scrubBackends } from "../src/scrub.ts";

const backends = scrubBackends(fixtureBackends("fixtures/bundles/mini"));
const ctx = (role: ToolContext["role"] = "metrics"): ToolContext => ({ backends, ledger: new Ledger("INC-T", new MemorySink()), role });

const echo = defineTool({
  name: "echo_after",
  description: "test tool",
  input: z.object({ ms: z.number().int().min(0).max(100), fail: z.boolean().optional() }),
  roles: ["metrics"],
  family: "metrics",
  async execute(input) {
    await new Promise((r) => setTimeout(r, input.ms));
    if (input.fail) throw new ToolError("asked to fail");
    return { slept: input.ms };
  },
});

describe("runTool", () => {
  it("rejects a role that may not use the tool, recording the attempt", async () => {
    const c = ctx("logs");
    const r = await runTool(echo, { ms: 0 }, c, "E1");
    expect(r.isError).toBe(true);
    expect(r.content).toContain("not available to the logs role");
    expect(c.ledger.get("E1")?.isError).toBe(true);
  });
  it("returns INVALID_INPUT for bad input", async () => {
    const r = await runTool(echo, { ms: "soon" }, ctx(), "E1");
    expect(r).toMatchObject({ isError: true });
    expect(r.content).toContain("INVALID_INPUT");
  });
  it("turns a ToolError into an is_error result", async () => {
    const r = await runTool(echo, { ms: 0, fail: true }, ctx(), "E1");
    expect(r.isError).toBe(true);
    expect(r.content).toContain("asked to fail");
  });
});

describe("runTools", () => {
  it("numbers evidence in call order regardless of finishing order", async () => {
    const c = ctx();
    const results = await runTools(
      [30, 0, 15, 5].map((ms) => ({ tool: echo, input: { ms } })),
      c,
    );
    expect(results.map((r) => r.evidenceId)).toEqual(["E1", "E2", "E3", "E4"]);
    expect(results.map((r) => (JSON.parse(r.content.split("\n")[1] as string) as { slept: number }).slept)).toEqual([30, 0, 15, 5]);
    expect(c.ledger.all().map((e) => e.id).sort()).toEqual(["E1", "E2", "E3", "E4"]);
    const next = await runTools([{ tool: echo, input: { ms: 0 } }], c);
    expect(next[0]?.evidenceId).toBe("E5");
  });
  it("stores a digest of each result", async () => {
    const c = ctx();
    const [r] = await runTools([{ tool: echo, input: { ms: 0 } }], c);
    expect(c.ledger.get("E1")?.digest).toBe(digest(r?.content ?? ""));
  });
});

describe("the read tools", () => {
  it("are 20 with unique names", () => {
    expect(READ_TOOLS).toHaveLength(20);
    expect(new Set(READ_TOOLS.map((t) => t.name)).size).toBe(20);
  });
  it("each have a strict JSON schema", () => {
    const check = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      const o = node as Record<string, unknown>;
      if (o.type === "object") {
        expect(o.additionalProperties).toBe(false);
        // strict tool use: every property listed in required is fine; optional ones are allowed to be absent
      }
      for (const k of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "maxLength", "pattern", "format"]) expect(o).not.toHaveProperty(k);
      Object.values(o).forEach(check);
    };
    for (const t of READ_TOOLS) {
      const s = inputJsonSchema(t);
      expect(s.type).toBe("object");
      check(s);
      expect(t.description.length).toBeGreaterThan(30);
    }
  });
  it("give every role something and keep specialists inside their family", () => {
    for (const r of ROLES) expect(toolsForRole(r).length).toBeGreaterThan(0);
    expect(toolsForRole("logs").map((t) => t.name)).toEqual(expect.arrayContaining(["search_logs", "log_patterns", "read_runbook"]));
    expect(toolsForRole("logs").map((t) => t.name)).not.toContain("prom_query");
  });
});
