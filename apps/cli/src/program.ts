import { Command } from "commander";
import { registerLabCommands, type LabClientEnv } from "./lab-commands.ts";
import { defaultScenarioEnv, registerScenarioCommands, type ScenarioCliEnv } from "./scenario-commands.ts";
import { registerInvestigateCommand, type InvestigateEnv } from "./investigate-commands.ts";
import { findRepoRoot } from "@ns/shared/node";
import { labUrlsFromEnv } from "@ns/lab";

/** Every `ns` command, with the milestone that implements it. */
export const COMMANDS: ReadonlyArray<{ name: string; milestone: string; description: string }> = [
  { name: "record", milestone: "M4", description: "Record a campaign of scenarios into bundles" },
  {
    name: "bundle:verify",
    milestone: "M4",
    description: "Check bundle checksums and trace coverage",
  },
  {
    name: "bundle:audit",
    milestone: "M4",
    description: "Scan bundles and tool outputs for ground-truth leakage",
  },
  {
    name: "bench",
    milestone: "M5",
    description: "Benchmark runs and reports (bench run | bench report)",
  },
  {
    name: "judge:run",
    milestone: "M10",
    description: "Score explanation quality with the LLM judge",
  },
  {
    name: "judge:calibrate",
    milestone: "M10",
    description: "Compare judge scores with human labels",
  },
  { name: "memory:seed", milestone: "M7", description: "Seed incident memory from a dev run" },
  { name: "memory:clear", milestone: "M7", description: "Empty incident memory" },
  {
    name: "postmortem",
    milestone: "M9",
    description: "Render the markdown postmortem for an incident",
  },
];

const defaultLabEnv = (): LabClientEnv => ({
  url: process.env.LAB_CONTROLLER_URL ?? "http://127.0.0.1:7070",
  token: process.env.NS_LAB_TOKEN ?? "",
});

const defaultInvestigateEnv = (): InvestigateEnv => {
  const urls = labUrlsFromEnv();
  return {
    root: findRepoRoot(),
    prometheus: urls.prometheus,
    jaeger: urls.jaeger,
    opensearch: urls.opensearch,
    alertmanager: urls.alertmanager,
    controller: process.env.LAB_CONTROLLER_URL ?? "http://127.0.0.1:7070",
    controllerToken: process.env.NS_LAB_TOKEN ?? "",
  };
};

export function buildProgram(
  out: (line: string) => void = console.log,
  labEnv: () => LabClientEnv = defaultLabEnv,
  scenarioEnv: () => ScenarioCliEnv = defaultScenarioEnv,
  investigateEnv: () => InvestigateEnv = defaultInvestigateEnv,
): Command {
  const program = new Command()
    .name("ns")
    .description("Nightshift: a multi-agent AI on-call engineer")
    .showHelpAfterError();

  registerLabCommands(program, labEnv, out);
  registerScenarioCommands(program, scenarioEnv, out);
  registerInvestigateCommand(program, investigateEnv, out);

  for (const cmd of COMMANDS) {
    program
      .command(cmd.name)
      .description(`${cmd.description} [${cmd.milestone}]`)
      .allowUnknownOption()
      .allowExcessArguments()
      .action(() => {
        out(`ns ${cmd.name}: not implemented yet (${cmd.milestone})`);
        process.exitCode = 2;
      });
  }
  return program;
}
