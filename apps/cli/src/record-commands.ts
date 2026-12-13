/** `ns record`, `ns bundle:verify`, `ns bundle:audit`, `ns bundle:rescrub`, `ns bundle:mini`, `ns bundle:list` (M4). */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "commander";
import {
  auditBundle,
  cutBundle,
  exerciseMini,
  readBundleData,
  recordingMetrics,
  replayBackends,
  writeBundle,
  writeCanned,
  campaignSnapshotDir,
  idsInAnyCampaign,
  initState,
  listBundles,
  promSnapshot,
  readManifest,
  readState,
  replayMetrics,
  rescrubBundle,
  replayWindow,
  runCampaign,
  selectScenarios,
  startReplayProm,
  verifyBundle,
  type CampaignPaths,
} from "@ns/bench";
import { httpValidateDeps, labPaths, labUrlsFromEnv, readScenarios } from "@ns/lab";
import { liveBackends, loadStaticEdges, scrubBackends } from "@ns/tools";
import { refuseIfAutoInvestigate, type ScenarioCliEnv } from "./scenario-commands.ts";

function benchPaths(root: string): CampaignPaths {
  return { campaignsRoot: join(root, "bench-data", "campaigns"), bundlesRoot: join(root, "bench-data", "bundles") };
}

function dirSize(dir: string): number {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? dirSize(join(dir, e.name)) : statSync(join(dir, e.name)).size;
  return n;
}

const ts = () => new Date().toISOString().slice(11, 19);

export function registerRecordCommands(program: Command, env: () => ScenarioCliEnv, out: (l: string) => void): void {
  program
    .command("record")
    .description("Record a campaign of scenarios into bundles; resumes an existing campaign [M4]")
    .requiredOption("--campaign <name>", "campaign name, e.g. dev-a")
    .option("--split <split>", "dev or test", "dev")
    .option("--ids <ids...>", "only these scenario ids (default: every non-spare scenario of the split)")
    .option("--shard <k/n>", "only shard k of n of the split, e.g. 1/2")
    .option("--no-snapshot", "skip the end-of-campaign Prometheus snapshot")
    .option("--snapshot-only", "only take the campaign's Prometheus snapshot")
    .action(async (o: { campaign: string; split: string; ids?: string[]; shard?: string; snapshot: boolean; snapshotOnly?: boolean }) => {
      const e = env();
      const paths = labPaths(e.root);
      const bp = benchPaths(e.root);
      const urls = labUrlsFromEnv();
      if (o.split !== "dev" && o.split !== "test") throw new Error("--split must be dev or test");
      if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(o.campaign)) throw new Error("--campaign: lowercase letters, digits and dashes");
      if (o.snapshotOnly) {
        await promSnapshot(urls.prometheus, campaignSnapshotDir(join(e.root, "bench-data"), o.campaign));
        out(`snapshot written to ${campaignSnapshotDir(join(e.root, "bench-data"), o.campaign)}`);
        return;
      }
      await refuseIfAutoInvestigate(e);
      const all = readScenarios(paths.scenariosGenerated);
      let state = readState(bp, o.campaign);
      if (state) {
        if (o.ids || o.shard) out("resuming: --ids/--shard ignored, the saved queue is used");
      } else {
        let list = selectScenarios(all, o.split, o.shard ? parseShard(o.shard) : undefined);
        if (o.ids) list = all.filter((s) => o.ids?.includes(s.id));
        const used = idsInAnyCampaign(bp);
        const clash = list.filter((s) => used.has(s.id)).map((s) => s.id);
        if (clash.length) throw new Error(`already in another campaign: ${clash.join(", ")}`);
        if (!list.length) throw new Error("no scenarios match");
        state = initState(o.campaign, o.split, list.map((s) => s.id), new Date());
      }
      const pending = state.queue.filter((id) => !state.results[id]).length;
      out(`campaign ${o.campaign}: ${state.queue.length} queued, ${pending} to record`);
      const log = (l: string) => out(`[${ts()}] ${l}`);
      const lock = JSON.parse(readFileSync(paths.lockFile, "utf8")) as { tag: string; sha: string };
      const knowledge = join(e.root, "knowledge", "services.yaml");
      const backends = scrubBackends(
        liveBackends({
          prometheus: urls.prometheus,
          jaeger: urls.jaeger,
          opensearch: urls.opensearch,
          alertmanager: urls.alertmanager,
          controller: e.controllerUrl,
          controllerToken: e.token,
        }),
      );
      const final = await runCampaign(
        state,
        all,
        bp,
        {
          validate: httpValidateDeps(paths, { controllerUrl: e.controllerUrl, token: e.token, urls }, log),
          backends,
          staticEdges: existsSync(knowledge) ? loadStaticEdges(knowledge) : [],
          demo: { tag: lock.tag, sha: lock.sha },
          log,
          snapshot: (dir) => promSnapshot(urls.prometheus, dir),
        },
        { snapshot: o.snapshot },
      );
      const rec = Object.values(final.results).filter((r) => r.status === "recorded").length;
      out(`campaign ${o.campaign}: ${rec} recorded, ${Object.keys(final.results).length - rec} invalid`);
      for (const [id, r] of Object.entries(final.results)) if (r.status === "invalid") out(`  ${id}: ${r.reason ?? ""}`);
    });

  program
    .command("bundle:list")
    .description("List recorded bundles with sizes [M4]")
    .action(() => {
      const bp = benchPaths(env().root);
      for (const dir of listBundles(bp.bundlesRoot)) {
        const m = readManifest(dir);
        out(`${m.bundleId}  ${(dirSize(dir) / 1e6).toFixed(1)} MB  traces ${m.counts.traces ?? 0}  logs ${m.counts.logs ?? 0}  alert ${m.firstAlert.alertname}`);
      }
    });

  program
    .command("bundle:rescrub")
    .description("Re-apply the current scrub rules to stored bundles and refresh their checksums [M4]")
    .argument("[bundles...]", "bundle ids (default: all)")
    .action((ids: string[]) => {
      const bp = benchPaths(env().root);
      const dirs = ids.length ? ids.map((i) => join(bp.bundlesRoot, i)) : listBundles(bp.bundlesRoot);
      for (const d of dirs) {
        const changed = rescrubBundle(d);
        out(`${changed.length ? "rescrubbed" : "unchanged "} ${readManifest(d).bundleId}${changed.length ? `: ${changed.join(", ")}` : ""}`);
      }
    });

  program
    .command("bundle:verify")
    .description("Check bundle schema, checksums, time order, trace coverage and the campaign snapshot [M4]")
    .argument("[bundles...]", "bundle ids (default: all)")
    .option("--max-trace-gap <min>", "allowed minutes without traces", "0")
    .action((ids: string[], o: { maxTraceGap: string }) => {
      const bp = benchPaths(env().root);
      const dirs = ids.length ? ids.map((i) => join(bp.bundlesRoot, i)) : listBundles(bp.bundlesRoot);
      let bad = 0;
      for (const d of dirs) {
        const r = verifyBundle(d, bp.campaignsRoot, { maxTraceGapMinutes: Number(o.maxTraceGap) });
        if (!r.ok) bad++;
        out(`${r.ok ? "ok  " : "FAIL"} ${r.bundle}${r.problems.length ? `: ${r.problems.join("; ")}` : ""}`);
      }
      out(`${dirs.length - bad}/${dirs.length} bundles ok`);
      if (bad || !dirs.length) process.exitCode = 1;
    });

  program
    .command("bundle:audit")
    .description("Scan bundle files and sampled replayed tool outputs for ground-truth leakage [M4]")
    .argument("[bundles...]", "bundle ids (default: all)")
    .option("--samples <n>", "tool calls per bundle", "200")
    .option("--with-metrics", "start a replay Prometheus per campaign so metric tools run too")
    .action(async (ids: string[], o: { samples: string; withMetrics?: boolean }) => {
      const root = env().root;
      const bp = benchPaths(root);
      const all = readScenarios(labPaths(root).scenariosGenerated);
      const families = [...new Set(all.map((s) => s.family))];
      const dirs = ids.length ? ids.map((i) => join(bp.bundlesRoot, i)) : listBundles(bp.bundlesRoot);
      const servers = new Map<string, Awaited<ReturnType<typeof startReplayProm>>>();
      let leaky = 0;
      try {
        for (const d of dirs) {
          const m = readManifest(d);
          let metrics;
          if (o.withMetrics) {
            let srv = servers.get(m.campaign);
            if (!srv) {
              srv = await startReplayProm({
                snapshotDir: join(bp.campaignsRoot, m.campaign, m.prom.snapshotDir),
                workDir: join(root, "bench-data", "replay", `audit-${servers.size}`),
                index: servers.size,
              });
              servers.set(m.campaign, srv);
            }
            metrics = replayMetrics(srv.url, replayWindow(m));
          }
          const r = await auditBundle(d, { families, samples: Number(o.samples), ...(metrics ? { metrics } : {}) });
          if (r.hits.length) leaky++;
          out(`${r.hits.length ? "LEAK" : "ok  "} ${r.bundle}  (${r.toolCalls} tool calls, ${r.toolErrors} errors)`);
          for (const h of r.hits.slice(0, 10)) out(`    ${h.rule} in ${h.where.slice(0, 120)}: …${h.excerpt}…`);
        }
      } finally {
        for (const s of servers.values()) await s.stop();
      }
      out(`${dirs.length - leaky}/${dirs.length} bundles clean`);
      if (leaky || !dirs.length) process.exitCode = 1;
    });
  program
    .command("bundle:mini")
    .description("Cut a recorded bundle into the real-derived test fixture, with canned PromQL responses (C15) [M4]")
    .requiredOption("--from <bundle>", "source bundle id")
    .option("--services <list>", "services to keep", "ad,frontend,product-catalog")
    .option("--minutes <n>", "minutes before investigationNow to keep", "12")
    .option("--out <dir>", "output directory", "fixtures/bundles/real-mini")
    .action(async (o: { from: string; services: string; minutes: string; out: string }) => {
      const root = env().root;
      const bp = benchPaths(root);
      const src = join(bp.bundlesRoot, o.from);
      const m = readManifest(src);
      const services = o.services.split(",").map((x) => x.trim()).filter(Boolean);
      const cut = cutBundle(readBundleData(src), m, services, Number(o.minutes));
      const outDir = join(root, o.out);
      // The fixture keeps its scenario's answer so scorer tests can use it later; it is a dev scenario.
      const gt = JSON.parse(readFileSync(join(src, "ground_truth.json"), "utf8")) as unknown;
      const { checksums: _c, counts: _n, ...rest } = m;
      const manifest = writeBundle(outDir, { ...rest, bundleId: "real-mini", campaign: "fixture", times: cut.times }, cut.data, gt);
      const srv = await startReplayProm({
        snapshotDir: join(bp.campaignsRoot, m.campaign, m.prom.snapshotDir),
        workDir: join(root, "bench-data", "replay", "mini"),
        index: 8,
      });
      try {
        const w = replayWindow(manifest);
        const rec = recordingMetrics(replayMetrics(srv.url, w), new Set(services));
        const b = replayBackends(cut.data, w, rec);
        const ids = {
          component: services[0] ?? "frontend",
          ...(cut.data.traces[0] ? { traceId: cut.data.traces[0].traceId } : {}),
          ...(cut.data.deploys[0] ? { deployId: cut.data.deploys[0].id } : {}),
        };
        const run = await exerciseMini(b, ids);
        writeCanned(outDir, rec.entries());
        const failed = Object.entries(run.results).filter(([, r]) => r.isError).map(([n]) => n);
        out(`wrote ${o.out}: ${manifest.counts.traces} traces, ${manifest.counts.logs} logs, ${rec.entries().length} canned queries`);
        out(`prepass top: ${run.prepassTop.join(", ")}; tool errors: ${failed.length ? failed.join(", ") : "none"}`);
      } finally {
        await srv.stop();
      }
    });
}

function parseShard(s: string): { k: number; n: number } {
  const m = /^(\d+)\/(\d+)$/.exec(s);
  const k = Number(m?.[1]);
  const n = Number(m?.[2]);
  if (!m || k < 1 || k > n) throw new Error("--shard must look like 1/2");
  return { k, n };
}
