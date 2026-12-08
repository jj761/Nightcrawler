import { join } from "node:path";

/** Well-known lab paths, all relative to the repo root. */
export function labPaths(root: string) {
  const benchLab = join(root, "bench-data", "lab");
  return {
    root,
    lockFile: join(root, "lab", "demo.lock.json"),
    demoDir: join(root, "lab", "otel-demo"),
    composeDir: join(root, "lab", "compose"),
    staticOverride: join(root, "lab", "compose", "nightshift.lab.yaml"),
    labelsOverride: join(root, "lab", "compose", "nightshift.labels.generated.yaml"),
    promDir: join(root, "lab", "prometheus"),
    promGenerated: join(root, "lab", "prometheus", "prometheus.generated.yml"),
    promRulesDir: join(root, "lab", "prometheus", "rules"),
    alertmanagerConfig: join(root, "lab", "alertmanager", "alertmanager.yml"),
    benchLab,
    deployOverrides: join(benchLab, "overrides.yaml"),
    deploysLog: join(benchLab, "deploys.jsonl"),
    dockerEventsLog: join(benchLab, "docker-events.jsonl"),
    activeFaults: join(benchLab, "active.json"),
    controllerPid: join(benchLab, "controller.pid"),
    controllerLog: join(benchLab, "controller.log"),
    labFacts: join(root, "docs", "LAB_FACTS.md"),
    scenarioTemplates: join(root, "lab", "scenarios", "templates"),
    scenariosGenerated: join(root, "lab", "scenarios", "generated"),
  };
}
export type LabPaths = ReturnType<typeof labPaths>;
