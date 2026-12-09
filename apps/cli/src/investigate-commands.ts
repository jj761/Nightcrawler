/**
 * `ns investigate`: for now only `--prepass-only`, the deterministic pre-pass
 * over the live lab (`--live`) or a fixture bundle (`--fixture <dir>`). The
 * agent investigation itself arrives with M5/M6; replay bundles with M4.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "commander";
import { COMPONENTS, type Backends } from "@ns/shared";
import { renderPrepass, runPrepass } from "@ns/prepass";
import { fixtureBackends, liveBackends, loadStaticEdges, scrubBackends } from "@ns/tools";

export interface InvestigateEnv {
  root: string;
  prometheus: string;
  jaeger: string;
  opensearch: string;
  alertmanager: string;
  controller: string;
  controllerToken: string;
}

interface InvestigateOptions {
  live?: boolean;
  fixture?: string;
  bundle?: string;
  prepassOnly?: boolean;
  json?: boolean;
  alertAt?: string;
}

export function registerInvestigateCommand(program: Command, env: () => InvestigateEnv, out: (line: string) => void): void {
  program
    .command("investigate")
    .description("Run one investigation; for now only the pre-pass (--prepass-only) over --live or --fixture <dir>")
    .option("--live", "read the running lab")
    .option("--fixture <dir>", "read a fixture bundle directory (e.g. fixtures/bundles/mini)")
    .option("--bundle <id>", "read a recorded bundle [M4]")
    .option("--prepass-only", "run only the deterministic pre-pass, no LLM calls")
    .option("--alert-at <iso>", "when the first page alert fired (sets the baseline window as in replay)")
    .option("--json", "print the PrepassSummary as JSON instead of markdown")
    .action(async (opts: InvestigateOptions) => {
      const e = env();
      if (opts.bundle) throw new Error("--bundle needs recorded bundles (M4)");
      if (!opts.prepassOnly) throw new Error("only --prepass-only is available until the agents land (M5/M6); it makes no LLM calls");
      if (Boolean(opts.live) === Boolean(opts.fixture)) throw new Error("pass exactly one of --live or --fixture <dir>");
      let raw: Backends;
      if (opts.live) {
        if (!e.controllerToken || e.controllerToken === "change-me") throw new Error("NS_LAB_TOKEN is not set in .env");
        raw = liveBackends(e);
      } else {
        const dir = join(e.root, opts.fixture as string);
        if (!existsSync(join(dir, "manifest.json"))) throw new Error(`no manifest.json in ${dir}`);
        raw = fixtureBackends(dir);
      }
      const alertFiredAt = opts.alertAt ? Date.parse(opts.alertAt) : undefined;
      if (alertFiredAt !== undefined && Number.isNaN(alertFiredAt)) throw new Error(`cannot read --alert-at ${opts.alertAt}`);
      const knowledge = join(e.root, "knowledge", "services.yaml");
      const started = Date.now();
      const summary = await runPrepass(scrubBackends(raw), {
        components: COMPONENTS.filter((c) => c !== "traffic"),
        staticEdges: existsSync(knowledge) ? loadStaticEdges(knowledge) : [],
        ...(alertFiredAt !== undefined ? { alertFiredAt } : {}),
      });
      if (opts.json) out(JSON.stringify(summary, null, 2));
      else {
        out(`## Pre-pass (${opts.live ? "live lab" : opts.fixture}, ${new Date(summary.now).toISOString()}, ${Date.now() - started} ms)\n`);
        out(renderPrepass(summary));
      }
    });
}
