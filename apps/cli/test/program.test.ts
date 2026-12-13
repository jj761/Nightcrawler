import { describe, expect, it } from "vitest";
import { parseEnvPair } from "../src/lab-commands.ts";
import { COMMANDS, buildProgram } from "../src/program.ts";

describe("ns cli", () => {
  it("registers every planned command", () => {
    const names = buildProgram().commands.map((c) => c.name());
    expect(names).toEqual([
      "deploy",
      "rollback",
      "deploys",
      "scenario:generate",
      "scenario:list",
      "scenario:inject",
      "scenario:revert",
      "scenario:validate",
      "investigate",
      "record",
      "bundle:list",
      "bundle:rescrub",
      "bundle:verify",
      "bundle:audit",
      "bundle:mini",
      ...COMMANDS.map((c) => c.name),
    ]);
    expect(names).toContain("investigate");
    expect(names).toContain("bundle:audit");
  });

  it("stubs say which milestone implements them", async () => {
    const lines: string[] = [];
    await buildProgram((l) => lines.push(l)).parseAsync([
      "node",
      "ns",
      "bench",
      "run",
    ]);
    expect(lines).toEqual(["ns bench: not implemented yet (M5)"]);
    process.exitCode = 0;
  });

  it("deploy sends a config deploy to the lab controller and prints the diff", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = ((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: "D-01",
            service: "currency",
            version: "1.4.7",
            previousVersionRef: "1.4.6",
            at: "2026-12-08T00:00:00Z",
            author: "Priya Raman",
            message: "Update X for currency",
            kind: "config",
            diff: "+X=1\n",
          }),
          { status: 201 },
        ),
      );
    }) as unknown as typeof fetch;
    const lines: string[] = [];
    await buildProgram(
      (l) => lines.push(l),
      () => ({ url: "http://ctl", token: "tok", fetch: fakeFetch }),
    ).parseAsync(["node", "ns", "deploy", "--service", "currency", "--env", "X=1", "Y="]);
    expect(calls[0]?.url).toBe("http://ctl/deploys");
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({ kind: "config", service: "currency", env: { X: "1", Y: null } });
    expect((calls[0]?.init.headers as Record<string, string>)["x-ns-lab-token"]).toBe("tok");
    expect(lines[0]).toContain("currency 1.4.6 → 1.4.7");
    expect(lines.join("\n")).toContain("+X=1");
  });

  it("parses KEY=VALUE pairs", () => {
    expect(parseEnvPair("A=b=c")).toEqual(["A", "b=c"]);
    expect(parseEnvPair("A=")).toEqual(["A", null]);
    expect(() => parseEnvPair("=x")).toThrow();
  });

  it("investigate --prepass-only runs the pre-pass over a fixture bundle", async () => {
    const lines: string[] = [];
    const env = () => ({ root: process.cwd(), prometheus: "", jaeger: "", opensearch: "", alertmanager: "", controller: "", controllerToken: "" });
    await buildProgram((l) => lines.push(l), undefined, undefined, env).parseAsync(["node", "ns", "investigate", "--fixture", "fixtures/bundles/mini", "--prepass-only"]);
    const text = lines.join("\n");
    expect(text).toContain("| 1 | ad |");
    expect(text).not.toMatch(/flagd|adHighCpu|load-generator/);
  });

  it("investigate refuses to run agents before M5", async () => {
    await expect(buildProgram(() => undefined).parseAsync(["node", "ns", "investigate", "--live"])).rejects.toThrow(/prepass-only/);
  });
});
