# Nightcrawler

A multi-agent AI on-call engineer. When production breaks, a lead agent reads the alert and forms hypotheses, specialist agents (metrics, traces, logs, changes, infrastructure) test them in parallel, a critic challenges the conclusion, and Nightcrawler names the root cause with cited evidence. It proposes a fix that runs only after a human approves it.

It is evaluated against the [OpenTelemetry Astronomy Shop](https://github.com/open-telemetry/opentelemetry-demo), a 15+ service e-commerce app that the project breaks 100 different ways, with the true cause of every break known in advance.

> **Status: work in progress.** The lab, alerting, fault injection and scenario catalog are built (milestones M0–M2). The agents, benchmark and dashboard come next; see the [roadmap](#roadmap).

## Features

**Available now**

- **A reproducible fault lab.** The OpenTelemetry demo is pinned to release 3.1.0, and the project's own compose layer adds Prometheus alert rules, Alertmanager routing, a container-health exporter and host ports bound to `127.0.0.1` only.
- **Fault injection.** Feature flags, container crashes and hangs, network latency and packet loss (netem), bad config, resource and code deploys, traffic surges, and prompt-injection payloads planted in request logs. Every fault reverts cleanly, and its state survives a controller restart.
- **Realistic deploy history.** A deploy registry records every config, resource or code change with a semver version, an author, a commit-style message and a unified diff. Harmless decoy deploys keep "the last deploy did it" from being a free answer.
- **A scenario catalog.** 100 scenarios in 26 families (30 dev / 70 test, plus 24 spares) are generated from YAML templates with a seeded generator. Each one carries its ground truth and the alerts it must fire. See [docs/SCENARIOS.md](docs/SCENARIOS.md).
- **A validation runner.** It checks each scenario live: the expected alert fires, the fault shows in its metrics, and the lab recovers after the revert.
- **An alert pipeline.** Alertmanager posts to the API webhook with a bearer token. The API stores alerts, groups them into incidents, and starts nothing unless auto-investigation is switched on.
- **Guard rails in the build.** Type-aware lint, enforced package dependency direction, and an append-only audit log enforced by database triggers.

**Planned**

- A read-only tool layer over metrics, traces, logs, events and deploys, with a scrubber that keeps ground truth out of the agents' reach, and a statistical pre-pass that ranks suspect services.
- The lead, specialist and critic agents on the Claude API, with budgets, an evidence ledger and reports that cite their evidence.
- Recorded incident bundles, a deterministic replay, baselines, scoring with confidence intervals, and a live dashboard with approval-gated remediation.

## Architecture

```
apps/
  api/          Express API: health, Alertmanager webhook, incidents
  web/          React dashboard (shell)
  cli/          `ns` command line: deploys, scenarios, validation
packages/
  shared/       config schemas, component catalog, taxonomy, scenario schema
  db/           Drizzle schema and migrations (Postgres 16 + pgvector)
  lab/          lab orchestration, deploy registry, fault injectors, scenarios
  llm, tools, prepass, agents, memory, policy, bench   (planned, see roadmap)
services/
  docker-exporter/   Prometheus exporter for container health
  lab-controller/    HTTP service that deploys, injects and reverts faults
lab/            compose overrides, alert rules, Alertmanager, patches, scenarios
```

Package dependencies only point downward (`shared` ← `db`, `lab` ← apps and services). `pnpm check` enforces this with dependency-cruiser. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/DECISIONS.md](docs/DECISIONS.md).

## Prerequisites

- Node.js 22 or later (`.nvmrc` pins 24) and pnpm 10.
- Docker Desktop with the WSL2 backend on Windows, or Docker Engine on Linux. The lab needs about 9–10 GB of memory for Docker. On Windows, set it in `%UserProfile%\.wslconfig`:

  ```ini
  [wsl2]
  memory=10GB
  processors=6
  ```

- From milestone M5 on, Claude API credentials: run `ant auth login`, or set `ANTHROPIC_API_KEY`.

`pnpm doctor` checks all of these and reports which ports are in use.

## Build and run

```powershell
pnpm install
copy .env.example .env    # then replace every change-me token with a random value
pnpm check                # typecheck, lint, dependency rules, unit tests
pnpm infra:up             # Postgres + pgvector on 127.0.0.1:5433
pnpm db:migrate
pnpm dev                  # API on :4000, dashboard on :5173
```

### The lab

```powershell
pnpm lab:up         # fetch the pinned demo, start ~30 containers and the lab controller, wait until healthy
pnpm lab:status     # containers, roles, controller and health checks
pnpm test:lab       # end-to-end checks against the running lab
pnpm lab:down       # stop everything and delete the lab volumes
```

| Service | Address (127.0.0.1 only) |
|---|---|
| Store | http://127.0.0.1:8080 |
| Prometheus | http://127.0.0.1:9090 |
| Jaeger | http://127.0.0.1:16686/jaeger/ui |
| OpenSearch | http://127.0.0.1:9200 |
| Alertmanager | http://127.0.0.1:9093 |
| Container exporter | http://127.0.0.1:9417/metrics |
| Lab controller (header `x-ns-lab-token`) | http://127.0.0.1:7070 |

## Usage examples

Make a config deploy, then roll it back:

```powershell
pnpm ns deploy --service currency --env CURRENCY_CACHE_TTL_SEC=30
pnpm ns deploys
pnpm ns rollback <deploy-id>
```

Explore and run scenarios:

```powershell
pnpm ns scenario:list --split dev                 # the 30 dev scenarios
pnpm ns scenario:list --family network.latency
pnpm ns scenario:inject S-CRASH-04                # inject one fault into the live lab
pnpm ns scenario:revert                           # revert every active fault
pnpm ns scenario:validate --id S-CRASH-04 --quick # alert fires, fault shows in metrics, lab recovers
pnpm ns scenario:validate --quick                 # one scenario per family (about 9 hours)
```

Injection and validation refuse to run while the API has `NS_AUTO_INVESTIGATE=true`, so a test fault never starts a paid investigation. Validation reports are written to `bench-data/lab/validation/`.

Regenerate the scenario files and the catalog after editing `lab/scenarios/templates/`:

```powershell
pnpm ns scenario:generate
pnpm scenarios:doc
```

## Roadmap

| Milestone | Scope | State |
|---|---|---|
| M0 | Monorepo, tooling, database, API and dashboard shells | done |
| M1 | Lab, alert rules, Alertmanager, container exporter, lab controller, deploy registry | done |
| M2 | Fault injectors, scenario templates and generator, validation runner | in progress (live quick check pending) |
| M3 | Read-only tool layer, scrubber, statistical pre-pass | planned |
| M4 | Recorder, frozen incident bundles, replay | planned |
| M5 | LLM layer, baselines, scorer, cost-capped runner | planned |
| M6 | Multi-agent orchestrator: lead, specialists, critic | planned |
| M7 | Incident memory and service knowledge | planned |
| M8 | Remediation policy, approvals, audit log, injection defenses | planned |
| M9 | Live dashboard and incident playback | planned |
| M10 | Full evaluation and results | planned |
| M11 | Polish and release | planned |

## Third-party software

The lab runs the [OpenTelemetry Demo](https://github.com/open-telemetry/opentelemetry-demo) (Apache License 2.0), which is fetched at the pinned release and is not vendored here. The patches in `lab/patches/` modify files from that project.

## License

[MIT](LICENSE)
