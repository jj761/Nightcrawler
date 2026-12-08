import { describe, expect, it } from "vitest";
import { applyEnvOverrides, modelSlotForRole } from "../src/config.ts";
import { loadConfig } from "../src/node.ts";

describe("config", () => {
  it("loads and validates config/*.json", () => {
    const cfg = loadConfig(undefined, {});
    expect(cfg.models.roles.lead.model).toBe("claude-opus-5-5");
    expect(cfg.budgets.investigation.maxToolCalls).toBe(80);
    expect(cfg.pricing.models["claude-opus-5-5"]?.output).toBe(20);
  });

  it("applies NS_* env overrides", () => {
    const base = loadConfig(undefined, {});
    const cfg = applyEnvOverrides(base, {
      NS_MODEL_SPECIALIST: "claude-sonnet-5-5",
      NS_EFFORT_LEAD: "xhigh",
      NS_MAX_COST_PER_INVESTIGATION_USD: "3.5",
      NS_BENCH_MAX_COST_USD: "40",
    });
    expect(cfg.models.roles.specialist.model).toBe("claude-sonnet-5-5");
    expect(cfg.models.roles.lead.effort).toBe("xhigh");
    expect(cfg.budgets.investigation.maxCostUsd).toBe(3.5);
    expect(cfg.budgets.bench.maxCostUsd).toBe(40);
    // the base object is not mutated
    expect(base.models.roles.specialist.model).toBe("claude-opus-5-5");
  });

  it("rejects a bad effort or a non-numeric cost", () => {
    const base = loadConfig(undefined, {});
    expect(() => applyEnvOverrides(base, { NS_EFFORT_LEAD: "turbo" })).toThrow();
    expect(() => applyEnvOverrides(base, { NS_BENCH_MAX_COST_USD: "lots" })).toThrow();
  });

  it("maps every specialist role to the specialist slot", () => {
    expect(modelSlotForRole("metrics")).toBe("specialist");
    expect(modelSlotForRole("infra")).toBe("specialist");
    expect(modelSlotForRole("lead")).toBe("lead");
    expect(modelSlotForRole("judge")).toBe("judge");
  });
});
