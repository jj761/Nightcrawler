/**
 * `ns deploy`, `ns rollback`, `ns deploys`: thin clients of the lab controller
 * (LAB_CONTROLLER_URL, header x-ns-lab-token = NS_LAB_TOKEN).
 */
import type { Command } from "commander";

export interface LabClientEnv {
  url: string;
  token: string;
  fetch?: typeof fetch;
}

interface DeployView {
  id: string;
  service: string;
  version: string;
  previousVersionRef: string;
  at: string;
  author: string;
  message: string;
  kind: string;
  diff: string;
  rollbackOf?: string;
}

async function call(env: LabClientEnv, method: string, path: string, body?: unknown): Promise<unknown> {
  const f = env.fetch ?? fetch;
  const res = await f(`${env.url}${path}`, {
    method,
    headers: { "x-ns-lab-token": env.token, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await res.json().catch(() => ({}))) as { error?: { code: string; message: string } };
  if (!res.ok) throw new Error(json.error ? `${json.error.code}: ${json.error.message}` : `HTTP ${res.status}`);
  return json;
}

/** `KEY=VALUE` → [KEY, VALUE]; `KEY=` unsets (back to the base value). */
export function parseEnvPair(pair: string): [string, string | null] {
  const i = pair.indexOf("=");
  if (i <= 0) throw new Error(`--env expects KEY=VALUE, got "${pair}"`);
  const value = pair.slice(i + 1);
  return [pair.slice(0, i), value === "" ? null : value];
}

function printDeploy(d: DeployView, out: (l: string) => void): void {
  out(`${d.id}  ${d.service} ${d.previousVersionRef} → ${d.version}  (${d.kind}${d.rollbackOf ? `, reverts ${d.rollbackOf}` : ""})`);
  out(`  ${d.at}  ${d.author}: ${d.message}`);
  out(d.diff.trimEnd().replace(/^/gm, "  "));
}

export function registerLabCommands(program: Command, env: () => LabClientEnv, out: (l: string) => void): void {
  program
    .command("deploy")
    .description("Deploy a config or resource change to a lab service through the deploy registry [M1]")
    .requiredOption("--service <name>", "compose service, e.g. currency")
    .option("--env <KEY=VALUE...>", "environment changes (KEY= unsets)")
    .option("--cpus <n>", "CPU limit, e.g. 0.5 (empty string unsets)")
    .option("--memory <size>", "memory limit, e.g. 64M (empty string unsets)")
    .option("--message <text>", "commit-style message (default: generated)")
    .option("--author <name>", "author (default: one of the team)")
    .action(async (o: { service: string; env?: string[]; cpus?: string; memory?: string; message?: string; author?: string }) => {
      const common = { service: o.service, ...(o.message ? { message: o.message } : {}), ...(o.author ? { author: o.author } : {}) };
      let body: Record<string, unknown>;
      if (o.env?.length) {
        if (o.cpus !== undefined || o.memory !== undefined) throw new Error("use either --env or --cpus/--memory, not both");
        body = { kind: "config", ...common, env: Object.fromEntries(o.env.map(parseEnvPair)) };
      } else if (o.cpus !== undefined || o.memory !== undefined) {
        const limits: Record<string, string | null> = {};
        if (o.cpus !== undefined) limits.cpus = o.cpus === "" ? null : o.cpus;
        if (o.memory !== undefined) limits.memory = o.memory === "" ? null : o.memory;
        body = { kind: "resources", ...common, limits };
      } else {
        throw new Error("nothing to deploy: pass --env KEY=VALUE or --cpus/--memory");
      }
      printDeploy((await call(env(), "POST", "/deploys", body)) as DeployView, out);
    });

  program
    .command("rollback")
    .description("Roll back a lab deploy (only a service's latest) [M1]")
    .argument("<deployId>", "e.g. D-01J…")
    .option("--actor <name>", "who is rolling back", "release-bot")
    .action(async (deployId: string, o: { actor: string }) => {
      printDeploy((await call(env(), "POST", "/actions/rollback", { deployId, actor: o.actor })) as DeployView, out);
    });

  program
    .command("deploys")
    .description("List lab deploys [M1]")
    .option("--service <name>", "only this service")
    .option("--since <iso>", "only deploys at or after this time")
    .action(async (o: { service?: string; since?: string }) => {
      const q = new URLSearchParams();
      if (o.service) q.set("service", o.service);
      if (o.since) q.set("from", o.since);
      const { deploys } = (await call(env(), "GET", `/deploys?${q.toString()}`)) as { deploys: DeployView[] };
      if (deploys.length === 0) out("no deploys");
      for (const d of deploys) {
        out(`${d.id}  ${d.at}  ${d.service.padEnd(16)} ${d.previousVersionRef} → ${d.version}  ${d.author}: ${d.message}`);
      }
    });
}
