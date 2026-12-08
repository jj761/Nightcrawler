import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { composeBaseArgs, expandMakeVar, parseMakeVars } from "../src/compose.ts";
import { labelsOverrideYaml, mergedPromConfig, roleOf } from "../src/generate.ts";
import { labPaths } from "../src/paths.ts";

const MAKEFILE = `
# comment
DOCKER_COMPOSE_CMD ?= docker compose
DOCKER_COMPOSE_ENV=--env-file .env --env-file .env.override
DOCKER_COMPOSE_BASE_FILE = -f compose.yaml
DOCKER_COMPOSE_FILES = $(DOCKER_COMPOSE_BASE_FILE) -f compose.full.yaml -f compose.observability.yaml # trailing
`;

describe("Makefile parsing", () => {
  it("reads assignments and expands $(VAR) references", () => {
    const vars = parseMakeVars(MAKEFILE);
    expect(vars.get("DOCKER_COMPOSE_CMD")).toBe("docker compose");
    expect(expandMakeVar(vars, "DOCKER_COMPOSE_ENV")).toBe("--env-file .env --env-file .env.override");
    expect(expandMakeVar(vars, "DOCKER_COMPOSE_FILES")).toBe(
      "-f compose.yaml -f compose.full.yaml -f compose.observability.yaml",
    );
    expect(expandMakeVar(vars, "MISSING")).toBe("");
  });

  it("rejects runaway recursion", () => {
    const vars = parseMakeVars("A = $(B)\nB = $(A)\n");
    expect(() => expandMakeVar(vars, "A")).toThrow(/recursion/);
  });
});

describe("composeBaseArgs", () => {
  it("layers the demo files first and our overrides last, with absolute paths", () => {
    const paths = labPaths("C:\\repo");
    const args = composeBaseArgs(paths, {
      envArgs: ["--env-file", ".env"],
      fileArgs: ["-f", "compose.yaml", "-f", "compose.full.yaml"],
    });
    expect(args.slice(0, 5)).toEqual(["compose", "-p", "nightshift-lab", "--project-directory", "C:/repo/lab/otel-demo"]);
    const files = args.filter((_, i) => args[i - 1] === "-f");
    expect(files).toEqual([
      "C:/repo/lab/otel-demo/compose.yaml",
      "C:/repo/lab/otel-demo/compose.full.yaml",
      "C:/repo/lab/compose/nightshift.lab.yaml",
      "C:/repo/lab/compose/nightshift.labels.generated.yaml",
      "C:/repo/bench-data/lab/overrides.yaml",
    ]);
    const envFiles = args.filter((_, i) => args[i - 1] === "--env-file");
    expect(envFiles).toEqual(["C:/repo/lab/otel-demo/.env", "C:/repo/lab/compose/nightshift.env"]);
  });
});

describe("role labels", () => {
  it("classifies demo services and adds ours", () => {
    const doc = parse(labelsOverrideYaml(["cart", "flagd", "load-generator"])) as {
      services: Record<string, { labels: Record<string, string> }>;
    };
    expect(doc.services.cart?.labels["nightshift.role"]).toBe("target");
    expect(doc.services.flagd?.labels["nightshift.role"]).toBe("platform");
    expect(doc.services["load-generator"]?.labels["nightshift.role"]).toBe("platform");
    expect(doc.services["ns-docker-exporter"]?.labels["nightshift.role"]).toBe("infra");
    expect(doc.services.alertmanager?.labels["nightshift.role"]).toBe("infra");
  });

  it("fails on an unclassified service so a new pin can't drift silently", () => {
    expect(() => labelsOverrideYaml(["cart", "brand-new-service"])).toThrow(/brand-new-service/);
    expect(roleOf("brand-new-service")).toBeUndefined();
  });
});

describe("mergedPromConfig", () => {
  it("keeps the demo's settings and adds rules, alerting and the exporter job", () => {
    const demo = "global:\n  scrape_interval: 60s\notlp:\n  keep_identifying_resource_attributes: true\n";
    const cfg = parse(mergedPromConfig(demo)) as Record<string, unknown> & {
      global: Record<string, string>;
      scrape_configs: Array<{ job_name: string; static_configs: Array<{ targets: string[] }> }>;
    };
    expect(cfg.global.scrape_interval).toBe("60s");
    expect(cfg.global.evaluation_interval).toBe("15s");
    expect(cfg.otlp).toEqual({ keep_identifying_resource_attributes: true });
    expect(cfg.rule_files).toEqual(["/etc/prometheus/rules/*.yml"]);
    expect(cfg.scrape_configs.map((j) => j.job_name)).toEqual(["ns-docker-exporter"]);
    expect(cfg.scrape_configs[0]?.static_configs[0]?.targets).toEqual(["ns-docker-exporter:9417"]);
  });

  it("is idempotent when re-merged", () => {
    const once = mergedPromConfig("global: {}\n");
    expect(mergedPromConfig(once)).toBe(once);
  });
});
