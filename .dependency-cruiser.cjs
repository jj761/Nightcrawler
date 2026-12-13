/**
 * Enforces the package dependency direction (D-017; D-014 for @ns/db):
 *   shared ← everything; db → shared; llm → shared;
 *   prepass → shared, llm; tools → shared, llm, prepass (D-054); memory, policy → shared, llm, db;
 *   lab → shared; agents → not bench/lab; bench → not apps; packages → never apps/services;
 *   services/docker-exporter → nothing; services/lab-controller → lab, shared.
 */
const pkg = (name) => `^packages/${name}/`;
const onlyMayUse = (name, allowed) => ({
  name: `${name}-deps`,
  comment: `@ns/${name} may only depend on: ${allowed.join(", ") || "(nothing)"}`,
  severity: "error",
  from: { path: pkg(name) },
  to: { path: `^packages/(?!(${[name, ...allowed].join("|")})/)` },
});

module.exports = {
  forbidden: [
    {
      name: "no-unresolvable",
      comment: "Imports must resolve; an undeclared workspace dependency shows up here.",
      severity: "error",
      from: {},
      to: { couldNotResolve: true },
    },
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    onlyMayUse("shared", []),
    onlyMayUse("db", ["shared"]),
    onlyMayUse("llm", ["shared"]),
    onlyMayUse("tools", ["shared", "llm", "prepass"]),
    onlyMayUse("prepass", ["shared", "llm"]),
    onlyMayUse("memory", ["shared", "llm", "db"]),
    onlyMayUse("policy", ["shared", "llm", "db"]),
    onlyMayUse("lab", ["shared"]),
    {
      name: "agents-not-bench-or-lab",
      severity: "error",
      from: { path: pkg("agents") },
      to: { path: "^packages/(bench|lab)/" },
    },
    {
      name: "ground-truth-only-for-scorer",
      comment: "ground_truth.json is read only by the scorer and the leakage audit (PLAN §7.1).",
      severity: "error",
      from: { pathNot: "^packages/bench/(src/scorer/|src/bundle/audit\\.ts$|test/)" },
      to: { path: "^packages/bench/src/scorer/ground-truth\\.ts$" },
    },
    {
      name: "packages-not-apps",
      comment: "Libraries never import apps or services.",
      severity: "error",
      from: { path: "^packages/" },
      to: { path: "^(apps|services)/" },
    },
    {
      name: "docker-exporter-self-contained",
      comment: "services/docker-exporter is built into its own image from its folder alone.",
      severity: "error",
      from: { path: "^services/docker-exporter/" },
      to: { path: "^(packages|apps|services/(?!docker-exporter/))" },
    },
    {
      name: "lab-controller-deps",
      comment: "services/lab-controller only wraps @ns/lab (+ shared).",
      severity: "error",
      from: { path: "^services/lab-controller/" },
      to: { path: "^(apps/|services/(?!lab-controller/)|packages/(?!(lab|shared)/))" },
    },
    {
      name: "no-orphans-in-src",
      severity: "warn",
      from: { orphan: true, path: "^packages/[^/]+/src/", pathNot: "index[.]ts$|node[.]ts$" },
      to: {},
    },
  ],
  options: {
    // Cruise from the root so missing top-level folders are not an error.
    includeOnly: "^(packages|apps|services|scripts)/",
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(node_modules|dist|otel-demo|bench-data)" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.base.json" },
    combinedDependencies: true,
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "default"],
      extensions: [".ts", ".tsx", ".js"],
    },
    reporterOptions: { text: { highlightFocused: true } },
  },
};
