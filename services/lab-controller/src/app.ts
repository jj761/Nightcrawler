/**
 * Lab controller HTTP API. Every route except /health needs the
 * shared secret in `x-ns-lab-token`. Errors are `{error:{code,message}}`.
 */
import { timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { Fault, Injection, type Scenario } from "@ns/shared";
import {
  DeployError,
  DeployRequest,
  filterEvents,
  type DeployRecord,
  type ActiveFault,
  type DockerEventRecord,
  type ContainerView,
  type RuntimeConfig,
} from "@ns/lab";

export interface ControllerDeps {
  token: string;
  targets: readonly string[];
  registry: {
    deploy(req: DeployRequest): Promise<DeployRecord>;
    rollback(id: string, author?: string): Promise<DeployRecord>;
    list(q: { from?: Date; to?: Date; service?: string }): DeployRecord[];
    get(id: string): DeployRecord | undefined;
    version(service: string): string;
  };
  events: () => DockerEventRecord[];
  config: (service: string, version: string) => Promise<RuntimeConfig | undefined>;
  /** Agent-safe state of every target container. */
  containers: () => Promise<ContainerView[]>;
  restart: (service: string) => Promise<void>;
  health: () => Promise<{ docker: "ok" | "down"; containers: { total: number; running: number } }>;
  faults: {
    active(): ActiveFault[];
    inject(scenarioId: string, fault: Fault, injection?: Injection | null): Promise<ActiveFault[]>;
    prepare(fault: Fault): Promise<void>;
    revertAll(): Promise<{ reverted: ActiveFault[]; failed: Array<{ fault: ActiveFault; error: string }> }>;
  };
  /** Generated scenario files, by id. */
  scenario: (id: string) => Scenario | undefined;
  /** Set the Locust user count (scenario load). */
  setLoad: (users: number, fresh?: boolean) => Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function tokenOk(given: string | undefined, expected: string): boolean {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const IsoDate = z
  .string()
  .refine((s) => !Number.isNaN(Date.parse(s)), "not a date")
  .transform((s) => new Date(s));
const RangeQuery = z.object({
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  service: z.string().optional(),
});
const RollbackBody = z.object({ deployId: z.string().regex(/^D-[0-9A-Z]{26}$/), actor: z.string().min(2).max(80).optional() });
const RestartBody = z.object({ service: z.string() });
const InjectBody = z.object({
  scenarioId: z.string().regex(/^(S-[A-Z0-9-]+|adhoc-[a-z0-9-]+)$/),
  fault: Fault,
  injection: Injection.nullable().default(null),
});

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw new HttpError(400, "bad_request", z.prettifyError(r.error));
  return r.data;
}

const DEPLOY_ERROR_STATUS: Record<DeployError["code"], number> = {
  unknown_service: 404,
  not_found: 404,
  lint: 422,
  no_change: 422,
  not_latest: 409,
  apply_failed: 502,
  unsupported: 422,
};

export function createControllerApp(deps: ControllerDeps): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "256kb" }));

  app.get("/health", async (_req, res) => {
    const h = await deps.health();
    res.status(h.docker === "ok" ? 200 : 503).json({ status: h.docker === "ok" ? "ok" : "down", ...h });
  });

  app.use((req, _res, next) => {
    if (!tokenOk(req.header("x-ns-lab-token"), deps.token)) throw new HttpError(401, "unauthorized", "missing or wrong x-ns-lab-token");
    next();
  });

  const knownTarget = (service: string) => {
    if (!deps.targets.includes(service)) throw new HttpError(404, "unknown_service", `unknown service ${service}`);
  };

  app.get("/config/:service", async (req, res) => {
    const service = req.params.service ?? "";
    knownTarget(service);
    const cfg = await deps.config(service, deps.registry.version(service));
    if (!cfg) throw new HttpError(404, "not_running", `${service} has no container`);
    res.json(cfg);
  });

  app.get("/containers", async (_req, res) => {
    res.json({ containers: await deps.containers() });
  });

  app.get("/events", (req, res) => {
    const q = parse(RangeQuery, req.query);
    res.json({ events: filterEvents(deps.events(), q) });
  });

  app.get("/deploys", (req, res) => {
    const q = parse(RangeQuery, req.query);
    res.json({ deploys: deps.registry.list(q) });
  });

  app.get("/deploys/:id", (req, res) => {
    const d = deps.registry.get(req.params.id ?? "");
    if (!d) throw new HttpError(404, "not_found", `deploy ${req.params.id} not found`);
    res.json(d);
  });

  app.post("/deploys", async (req, res) => {
    const body = parse(DeployRequest, req.body);
    res.status(201).json(await deps.registry.deploy(body));
  });

  app.post("/actions/rollback", async (req, res) => {
    const body = parse(RollbackBody, req.body);
    res.status(201).json(await deps.registry.rollback(body.deployId, body.actor));
  });

  app.post("/actions/restart", async (req, res) => {
    const { service } = parse(RestartBody, req.body);
    knownTarget(service);
    await deps.restart(service);
    res.json({ service, restarted: true, at: new Date().toISOString() });
  });

  // Fault injection (M2). Not reachable by agents: the API exposes only read tools and the two remediation actions.
  app.get("/faults/active", (_req, res) => {
    res.json({ faults: deps.faults.active() });
  });

  app.post("/faults/inject", async (req, res) => {
    const { scenarioId, fault, injection } = parse(InjectBody, req.body);
    try {
      res.status(201).json({ faults: await deps.faults.inject(scenarioId, fault, injection) });
    } catch (e) {
      if (e instanceof DeployError) throw e;
      throw new HttpError(409, "inject_failed", (e as Error).message);
    }
  });

  app.post("/faults/prepare", async (req, res) => {
    const { fault } = parse(z.object({ fault: Fault }), req.body);
    try {
      await deps.faults.prepare(fault);
    } catch (e) {
      throw new HttpError(409, "prepare_failed", (e as Error).message);
    }
    res.json({ prepared: true });
  });

  app.post("/faults/revert", async (_req, res) => {
    const r = await deps.faults.revertAll();
    res.status(r.failed.length ? 500 : 200).json({
      reverted: r.reverted.map((f) => f.scenarioId),
      failed: r.failed.map((f) => ({ scenarioId: f.fault.scenarioId, error: f.error })),
    });
  });

  app.get("/scenarios/active", (_req, res) => {
    res.json({ faults: deps.faults.active() });
  });

  app.post("/scenarios/:id/inject", async (req, res) => {
    const s = deps.scenario(req.params.id ?? "");
    if (!s) throw new HttpError(404, "not_found", `scenario ${req.params.id} not found`);
    try {
      res.status(201).json({ faults: await deps.faults.inject(s.id, s.fault, s.injection) });
    } catch (e) {
      if (e instanceof DeployError) throw e;
      throw new HttpError(409, "inject_failed", (e as Error).message);
    }
  });

  app.post("/scenarios/:id/revert", async (req, res) => {
    const active = deps.faults.active();
    if (!active.some((f) => f.scenarioId === req.params.id)) throw new HttpError(409, "not_active", `scenario ${req.params.id} is not active`);
    const r = await deps.faults.revertAll();
    res.status(r.failed.length ? 500 : 200).json({
      reverted: r.reverted.map((f) => f.scenarioId),
      failed: r.failed.map((f) => ({ scenarioId: f.fault.scenarioId, error: f.error })),
    });
  });

  app.post("/load", async (req, res) => {
    const { users, fresh } = parse(z.object({ users: z.number().int().min(1).max(200), fresh: z.boolean().optional() }), req.body);
    await deps.setLoad(users, fresh ?? false);
    res.json({ users });
  });

  app.use((_req, _res, next) => next(new HttpError(404, "not_found", "no such route")));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    if (err instanceof DeployError) {
      return res.status(DEPLOY_ERROR_STATUS[err.code]).json({ error: { code: err.code, message: err.message } });
    }
    const e = err as { type?: string; message?: string };
    if (e.type === "entity.parse.failed") return res.status(400).json({ error: { code: "bad_json", message: "invalid JSON body" } });
    console.error(err);
    return res.status(500).json({ error: { code: "internal", message: "internal error" } });
  });

  return app;
}
