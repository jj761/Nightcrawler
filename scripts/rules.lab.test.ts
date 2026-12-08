/** `promtool check rules` and `amtool check-config` through the pinned images (`pnpm test:lab`). */
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { composePath, execSync, labPaths } from "@ns/lab";
import { findRepoRoot } from "@ns/shared/node";

const paths = labPaths(findRepoRoot());
const mount = (dir: string, at: string) => ["-v", `${composePath(dir)}:${at}:ro`];

describe("lab config files", () => {
  it("promtool accepts the alert rules", () => {
    const r = execSync("docker", [
      "run",
      "--rm",
      "--entrypoint",
      "promtool",
      ...mount(paths.promRulesDir, "/rules"),
      "quay.io/prometheus/prometheus:v3.13.1",
      "check",
      "rules",
      "/rules/nightshift-alerts.yml",
    ]);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/SUCCESS: 11 rules found/);
  });

  it("amtool accepts the Alertmanager config", () => {
    const r = execSync("docker", [
      "run",
      "--rm",
      "--entrypoint",
      "amtool",
      ...mount(dirname(paths.alertmanagerConfig), "/cfg"),
      "quay.io/prometheus/alertmanager:v0.35.1",
      "check-config",
      "/cfg/alertmanager.yml",
    ]);
    expect(r.code, r.stdout + r.stderr).toBe(0);
  });
});
