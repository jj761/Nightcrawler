/**
 * Active-fault bookkeeping. Every injected fault is written to
 * bench-data/lab/active.json with its undo data *before* the call returns, so
 * a crashed controller can still revert it on the next start.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { BaseFault, Fault, Injection } from "@ns/shared";
import { injectFault, prepareFault, revertFault, type Undo } from "./kinds.ts";
import type { LabOps } from "./ops.ts";

export interface ActiveFault {
  /** Scenario id, or `adhoc-<…>` for a hand-run injection. */
  scenarioId: string;
  fault: BaseFault;
  undo: Undo;
  /** Composite scenarios: the poisoner runs while the fault is active. */
  injection?: Injection;
  at: string;
}

export interface ActiveState {
  faults: ActiveFault[];
}

export function readActive(file: string): ActiveState {
  if (!existsSync(file)) return { faults: [] };
  return JSON.parse(readFileSync(file, "utf8")) as ActiveState;
}

function writeActive(file: string, state: ActiveState): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, file);
}

export interface InjectorOptions {
  /** Start the poisoner for an injection; returns its stop function. */
  poison?: (injection: Injection) => () => void;
  now?: () => Date;
}

export class FaultInjector {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly stopPoison = new Map<string, () => void>();

  constructor(
    private readonly file: string,
    private readonly ops: LabOps,
    private readonly opts: InjectorOptions = {},
  ) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  active(): ActiveFault[] {
    return readActive(this.file).faults;
  }

  /**
   * Inject a fault for a scenario. Idempotent: injecting the scenario that is
   * already active returns the existing record. A different active scenario
   * is an error (one fault at a time). A composite injects its base fault
   * and starts the poisoner with the scenario's injection.
   */
  inject(scenarioId: string, fault: Fault, injection: Injection | null = null): Promise<ActiveFault[]> {
    return this.serial(async () => {
      const state = readActive(this.file);
      if (state.faults.some((f) => f.scenarioId === scenarioId)) return state.faults;
      const other = state.faults.find((f) => f.scenarioId !== scenarioId);
      if (other) throw new Error(`scenario ${other.scenarioId} is still active; revert it first`);
      const base = fault.kind === "composite" ? fault.params.base : fault;
      if (fault.kind === "composite" && !injection) throw new Error("a composite fault needs an injection");
      const undo = await injectFault(this.ops, base);
      const at = (this.opts.now?.() ?? new Date()).toISOString();
      const rec: ActiveFault = { scenarioId, fault: base, undo, ...(injection ? { injection } : {}), at };
      writeActive(this.file, { faults: [...state.faults, rec] });
      if (injection) {
        if (!this.opts.poison) throw new Error("no poisoner configured");
        this.stopPoison.set(scenarioId, this.opts.poison(injection));
      }
      return [rec];
    });
  }

  /** Build what a fault needs ahead of time (no visible change to the lab). */
  prepare(fault: Fault): Promise<void> {
    return this.serial(() => prepareFault(this.ops, fault.kind === "composite" ? fault.params.base : fault));
  }

  /** Revert every active fault, newest first. Faults that fail to revert stay listed. */
  revertAll(): Promise<{ reverted: ActiveFault[]; failed: Array<{ fault: ActiveFault; error: string }> }> {
    return this.serial(async () => {
      const state = readActive(this.file);
      const reverted: ActiveFault[] = [];
      const failed: Array<{ fault: ActiveFault; error: string }> = [];
      for (const f of [...state.faults].reverse()) {
        this.stopPoison.get(f.scenarioId)?.();
        this.stopPoison.delete(f.scenarioId);
        try {
          await revertFault(this.ops, f.undo);
          reverted.push(f);
        } catch (e) {
          failed.push({ fault: f, error: (e as Error).message });
        }
      }
      writeActive(this.file, { faults: state.faults.filter((f) => failed.some((x) => x.fault === f)) });
      return { reverted, failed };
    });
  }
}
