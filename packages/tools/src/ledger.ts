/**
 * Evidence ledger (PLAN §8.1). Every tool execution gets an id `E<n>`.
 * Ids are reserved in tool_use block order before parallel execution, so
 * numbering is deterministic however the calls finish.
 */
import { createHash } from "node:crypto";

export interface LedgerEntry {
  id: string;
  incidentId: string;
  role: string;
  tool: string;
  input: unknown;
  /** sha256 of the full rendered result */
  digest: string;
  /** The rendered result as returned to the model (already within the output budget). */
  result: string;
  isError: boolean;
  at: string;
  durationMs: number;
}

export interface LedgerSink {
  write(entry: LedgerEntry): void | Promise<void>;
}

export class MemorySink implements LedgerSink {
  readonly entries: LedgerEntry[] = [];
  write(entry: LedgerEntry): void {
    this.entries.push(entry);
  }
}

export function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export class Ledger {
  private next = 1;
  private readonly entries = new Map<string, LedgerEntry>();

  constructor(
    readonly incidentId: string,
    private readonly sink: LedgerSink = new MemorySink(),
  ) {}

  /** Reserve ids for a batch of calls, in order. */
  reserve(count: number): string[] {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) ids.push(`E${this.next++}`);
    return ids;
  }

  async record(entry: Omit<LedgerEntry, "digest" | "incidentId">): Promise<LedgerEntry> {
    const full: LedgerEntry = { ...entry, incidentId: this.incidentId, digest: digest(entry.result) };
    this.entries.set(full.id, full);
    await this.sink.write(full);
    return full;
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  get(id: string): LedgerEntry | undefined {
    return this.entries.get(id);
  }

  all(): LedgerEntry[] {
    return [...this.entries.values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  }
}
