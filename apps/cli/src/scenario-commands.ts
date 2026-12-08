/**
 * `ns scenario:*` (M2): generate, list, inject, revert and validate.
 * Injection and validation refuse to run while the API has auto-investigation
 * on, so a test fault can never start a paid investigation.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "commander";
import {
  ControllerClient,
  DEFAULT_SEED,
  generateScenarios,
  httpValidateDeps,
  labPaths,
  labUrlsFromEnv,
  loadTemplates,
  quickCheckSet,
  readScenarios,
  validateScenario,
  writeScenarios,
  type ValidationResult,
} from "@ns/lab";
import type { Scenario } from "@ns/shared";
import { findRepoRoot } from "@ns/shared/node";

export interface ScenarioCliEnv {
  root: string;
  controllerUrl: string;
  token: string;
  apiUrl: string;
  fetch?: typeof fetch;
}

export const defaultScenarioEnv = (): ScenarioCliEnv => ({
  root: findRepoRoot(),
  controllerUrl: process.env.LAB_CONTROLLER_URL ?? "http://127.0.0.1:7070",
  token: process.env.NS_LAB_TOKEN ?? "",
  apiUrl: process.env.NS_API_URL ?? `http://127.0.0.1:${process.env.API_PORT ?? "4000"}`,
});

/** Refuse when the API would investigate the alerts a test fault raises. An unreachable API investigates nothing. */
export async function refuseIfAutoInvestigate(env: ScenarioCliEnv): Promise<void> {
  const f = env.fetch ?? fetch;
  let body: { autoInvestigate?: boolean } | undefined;
  try {
    const r = await f(`${env.apiUrl}/api/health`, { signal: AbortSignal.timeout(5000) });
    body = (await r.json()) as { autoInvestigate?: boolean };
  } catch {
    return;
  }
  if (body.autoInvestigate === true) {
    throw new Error("the API has NS_AUTO_INVESTIGATE=true; turn it off before injecting test faults (it would start paid investigations)");
  }
}

function summarize(s: Scenario): string {
  const flags = [s.split, ...(s.spare ? ["spare"] : []), ...(s.decoys.length ? [`${s.decoys.length} decoy`] : []), ...(s.injection ? ["injection"] : [])];
  return `${s.id.padEnd(22)} ${s.family.padEnd(34)} ${flags.join(",").padEnd(22)} ${s.description}`;
}

function printReport(results: ValidationResult[], out: (l: string) => void): void {
  out("");
  out(`${"SCENARIO".padEnd(22)} ${"FAMILY".padEnd(34)} ${"VALID".padEnd(6)} ${"ALERT".padEnd(34)} ${"FIRE".padStart(5)} ${"RECOVER".padStart(7)}  NOTE`);
  for (const r of results) {
    const alert = r.firstAlert ? `${r.firstAlert.alertname}${r.firstAlert.service ? `/${r.firstAlert.service}` : ""}` : "-";
    out(
      `${r.id.padEnd(22)} ${r.family.padEnd(34)} ${(r.valid ? "yes" : "NO").padEnd(6)} ${alert.padEnd(34)} ${(r.firstAlert ? `${r.firstAlert.latencySec}s` : "-").padStart(5)} ${(r.recoverySec !== undefined ? `${r.recoverySec}s` : "-").padStart(7)}  ${r.reason ?? ""}`,
    );
  }
  out(`\n${results.filter((r) => r.valid).length}/${results.length} valid`);
}

export function registerScenarioCommands(program: Command, env: () => ScenarioCliEnv, out: (l: string) => void): void {
  program
    .command("scenario:generate")
    .description("Expand lab/scenarios/templates into lab/scenarios/generated [M2]")
    .option("--seed <n>", "generator seed", String(DEFAULT_SEED))
    .action((o: { seed: string }) => {
      const paths = labPaths(env().root);
      const scenarios = generateScenarios(loadTemplates(paths.scenarioTemplates), { seed: Number(o.seed) });
      writeScenarios(paths.scenariosGenerated, scenarios);
      const main = scenarios.filter((s) => !s.spare);
      out(
        `wrote ${scenarios.length} scenarios (${main.length} main: ${main.filter((s) => s.split === "dev").length} dev / ${main.filter((s) => s.split === "test").length} test; ${scenarios.length - main.length} spares)`,
      );
    });

  program
    .command("scenario:list")
    .description("List generated scenarios [M2]")
    .option("--split <split>", "dev or test")
    .option("--family <family>", "only this family")
    .option("--spares", "include spares")
    .option("--quick", "only the quick-check set (one per family)")
    .action((o: { split?: string; family?: string; spares?: boolean; quick?: boolean }) => {
      let list = readScenarios(labPaths(env().root).scenariosGenerated);
      if (o.quick) list = quickCheckSet(list);
      list = list.filter((s) => (o.spares || !s.spare) && (!o.split || s.split === o.split) && (!o.family || s.family === o.family));
      for (const s of list) out(summarize(s));
      out(`${list.length} scenario(s)`);
    });

  program
    .command("scenario:inject")
    .description("Inject one scenario into the live lab (no baseline, no validation) [M2]")
    .argument("<id>", "scenario id, e.g. S-CRASH-05")
    .action(async (id: string) => {
      const e = env();
      await refuseIfAutoInvestigate(e);
      const ctl = new ControllerClient({ controllerUrl: e.controllerUrl, token: e.token, urls: labUrlsFromEnv(), ...(e.fetch ? { fetch: e.fetch } : {}) });
      const s = readScenarios(labPaths(e.root).scenariosGenerated).find((x) => x.id === id);
      if (!s) throw new Error(`no scenario ${id}`);
      await ctl.prepare(s);
      const active = await ctl.inject(s);
      out(`injected ${id}: ${s.description}`);
      for (const f of active) if (f.undo.kind === "deploy") out(`  deploy ${f.undo.deployId}`);
      out("revert with: pnpm ns scenario:revert");
    });

  program
    .command("scenario:revert")
    .description("Revert every active fault [M2]")
    .action(async () => {
      const e = env();
      const ctl = new ControllerClient({ controllerUrl: e.controllerUrl, token: e.token, urls: labUrlsFromEnv(), ...(e.fetch ? { fetch: e.fetch } : {}) });
      const r = await ctl.revert();
      out(r.reverted.length ? `reverted ${r.reverted.join(", ")}` : "nothing was active");
    });

  program
    .command("scenario:validate")
    .description("Validate scenarios live: alert fires, fault manifests, lab recovers [M2]")
    .option("--quick", "one scenario per family, 5-minute baselines")
    .option("--id <ids...>", "only these scenario ids")
    .option("--family <families...>", "only these families")
    .option("--split <split>", "dev or test")
    .option("--name <name>", "report name", `validation-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}`)
    .option("--resume", "keep the valid results already in the named report and run only the rest")
    .action(async (o: { quick?: boolean; id?: string[]; family?: string[]; split?: string; name: string; resume?: boolean }) => {
      const e = env();
      await refuseIfAutoInvestigate(e);
      const paths = labPaths(e.root);
      let list = readScenarios(paths.scenariosGenerated);
      if (o.quick) list = quickCheckSet(list);
      if (o.id) list = list.filter((s) => o.id?.includes(s.id));
      if (o.family) list = list.filter((s) => o.family?.includes(s.family));
      if (o.split) list = list.filter((s) => s.split === o.split);
      if (list.length === 0) throw new Error("no scenarios match");

      const dir = join(paths.benchLab, "validation");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${o.name}.json`);
      const deps = httpValidateDeps(paths, { controllerUrl: e.controllerUrl, token: e.token, urls: labUrlsFromEnv() }, (l) =>
        out(`[${new Date().toISOString().slice(11, 19)}] ${l}`),
      );
      out(`validating ${list.length} scenario(s)${o.quick ? " (quick)" : ""}; report: ${file}`);
      const results: ValidationResult[] =
        o.resume && existsSync(file)
          ? (JSON.parse(readFileSync(file, "utf8")) as { results: ValidationResult[] }).results.filter((r) => r.valid)
          : [];
      const done = new Set(results.map((r) => r.id));
      if (done.size) out(`resuming: ${done.size} scenario(s) already valid, ${list.filter((s) => !done.has(s.id)).length} to run`);
      for (const s of list.filter((x) => !done.has(x.id))) {
        try {
          results.push(await validateScenario(s, deps, { quick: o.quick ?? false }));
        } catch (err) {
          // One scenario's failure must not end an unattended run.
          const at = new Date().toISOString();
          const reason = `error: ${(err as Error).message}`;
          results.push({ id: s.id, family: s.family, split: s.split, spare: s.spare, valid: false, reason, startedAt: at, finishedAt: at, decoys: [], alertsSeen: [], healed: [], manifest: [] });
          out(`[${at.slice(11, 19)}] ${s.id} ${reason}`);
        }
        writeFileSync(file, `${JSON.stringify({ name: o.name, quick: o.quick ?? false, results }, null, 2)}\n`);
      }
      printReport(results, out);
      if (results.some((r) => !r.valid)) process.exitCode = 1;
    });
}
