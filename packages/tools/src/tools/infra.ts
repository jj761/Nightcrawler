/** Infrastructure tools: container status and Docker events. */
import { z } from "zod";
import { defineTool } from "../tool.ts";
import { iso, optionalComponent, resolveRange, TimeText } from "./common.ts";

export const containerStatus = defineTool({
  name: "container_status",
  description: "Container state of every component (or one): state, health, restarts, uptime, resource limits and the last exit code.",
  input: z.object({ component: z.string().min(1).max(60).optional() }),
  roles: ["infra", "critic"],
  family: "infra",
  async execute(input, ctx) {
    const now = ctx.backends.clock.now();
    const c = optionalComponent(input.component);
    const list = (await ctx.backends.containers.list()).filter((x) => !c || x.service === c);
    return {
      now: iso(now),
      containers: list.map((x) => ({
        component: x.service,
        state: x.state,
        ...(x.health ? { health: x.health } : {}),
        restarts: x.restarts,
        ...(x.state === "running" && x.startedAt ? { uptime_min: Math.max(0, Math.round((now - x.startedAt) / 60_000)) } : {}),
        ...(x.state !== "running" && x.finishedAt ? { stopped_at: iso(x.finishedAt) } : {}),
        ...(x.lastExitCode !== undefined && x.state !== "running" ? { last_exit_code: x.lastExitCode } : {}),
        ...(x.oomKilled ? { oom_killed: true } : {}),
        limits: {
          ...(x.limits.cpus !== undefined ? { cpus: x.limits.cpus } : {}),
          ...(x.limits.memoryBytes !== undefined ? { memory_mib: Math.round(x.limits.memoryBytes / 1048576) } : {}),
        },
      })),
    };
  },
});

export const dockerEvents = defineTool({
  name: "docker_events",
  description: "Container lifecycle events in a time range (die with exit code, start, restart, oom, health status), optionally for one component.",
  input: z.object({ start: TimeText, end: TimeText.optional(), component: z.string().min(1).max(60).optional() }),
  roles: ["infra"],
  family: "infra",
  async execute(input, ctx, notes) {
    const [s, e] = resolveRange(ctx, input.start, input.end, notes);
    const events = await ctx.backends.events.list(s, e, optionalComponent(input.component));
    if (events.length > 60) notes.push(`showing the latest 60 of ${events.length} events`);
    return {
      start: iso(s),
      end: iso(e),
      count: events.length,
      events: events.slice(-60).map((ev) => ({ time: iso(ev.t), component: ev.service, action: ev.action, ...(ev.exitCode !== undefined ? { exit_code: ev.exitCode } : {}) })),
    };
  },
});
