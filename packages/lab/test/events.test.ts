import { describe, expect, it } from "vitest";
import { filterEvents, normalizeEvent, type DockerEventRecord } from "../src/events.ts";

const ev = (over: Partial<DockerEventRecord>): DockerEventRecord => ({
  at: "2026-12-07T10:00:00.000Z",
  timeNano: "1796637600000000000",
  containerId: "abc",
  service: "cart",
  role: "target",
  action: "die",
  ...over,
});

describe("normalizeEvent", () => {
  it("keeps lab project containers and chaos helpers, drops everything else", () => {
    const raw = (attrs: Record<string, string>, action = "die") => ({
      Type: "container",
      Action: action,
      timeNano: "1796637600123456789",
      Actor: { ID: "abc", Attributes: attrs },
    });
    const r = normalizeEvent(
      raw({ "com.docker.compose.project": "nightshift-lab", "com.docker.compose.service": "cart", "nightshift.role": "target", exitCode: "137" }),
    );
    expect(r).toMatchObject({ service: "cart", role: "target", action: "die", exitCode: 137 });
    expect(r?.at).toMatch(/^2026-12-07T/);
    expect(normalizeEvent(raw({ "nightshift.role": "chaos", name: "netem-1" }))?.role).toBe("chaos");
    expect(normalizeEvent(raw({ "com.docker.compose.project": "nightshift-infra" }))).toBeUndefined();
    expect(normalizeEvent({ Type: "network", Action: "connect" })).toBeUndefined();
    expect(
      normalizeEvent(raw({ "com.docker.compose.project": "nightshift-lab" }, "health_status: healthy"))?.action,
    ).toBe("health_status");
    expect(normalizeEvent(raw({ "com.docker.compose.project": "nightshift-lab" }, "exec_start: sh -c probe"))).toBeUndefined();
  });
});

describe("filterEvents", () => {
  const records = [
    ev({ action: "pause" }),
    ev({ action: "unpause" }),
    ev({ action: "kill" }),
    ev({ action: "stop" }),
    ev({ action: "update" }),
    ev({ action: "exec_start" }),
    ev({ action: "attach" }),
    ev({ action: "die", exitCode: 137 }),
    ev({ action: "start", at: "2026-12-07T10:01:00.000Z" }),
    ev({ action: "oom" }),
    ev({ action: "restart" }),
    ev({ action: "health_status" }),
    ev({ action: "start", role: "chaos", service: "netshoot" }),
    ev({ action: "die", role: "infra", service: "ns-docker-exporter" }),
    ev({ action: "start", service: "ad" }),
  ];

  it("hides pause/unpause/kill/stop/update/exec/attach and chaos/infra containers", () => {
    const out = filterEvents(records, {});
    expect(out.map((e) => e.action).sort()).toEqual(["die", "health_status", "oom", "restart", "start", "start"]);
    expect(out.some((e) => e.service === "netshoot" || e.service === "ns-docker-exporter")).toBe(false);
    expect(JSON.stringify(out)).not.toMatch(/containerId|role|timeNano/);
  });

  it("keeps exit codes on die and filters by service and time", () => {
    expect(filterEvents(records, { service: "cart" }).find((e) => e.action === "die")?.exitCode).toBe(137);
    expect(filterEvents(records, { service: "ad" })).toHaveLength(1);
    const late = filterEvents(records, { from: new Date("2026-12-07T10:00:30Z") });
    expect(late).toEqual([{ at: "2026-12-07T10:01:00.000Z", service: "cart", action: "start" }]);
  });
});
