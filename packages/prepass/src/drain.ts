/**
 * Drain log-template miner (He et al., 2017), as used by the pre-pass and the
 * `log_patterns` tool: a fixed-depth parse tree keyed by token count and the
 * first tokens, similarity threshold 0.5, and masking of numbers, hex, UUIDs,
 * IPs and durations before matching.
 */

export const WILDCARD = "<*>";

const MASKS: Array<[RegExp, string]> = [
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<UUID>"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "<IP>"],
  [/\b0x[0-9a-f]+\b/gi, "<HEX>"],
  [/\b[0-9a-f]{16,}\b/gi, "<HEX>"],
  [/\b\d+(?:\.\d+)?\s?(?:ns|µs|us|ms|s|m|h)\b/g, "<DUR>"],
  [/(?<![A-Za-z])[-+]?\d+(?:\.\d+)?(?![A-Za-z])/g, "<NUM>"],
];

/** Replace variable parts with placeholders. */
export function mask(line: string): string {
  let out = line;
  for (const [re, ph] of MASKS) out = out.replace(re, ph);
  return out;
}

export function tokenize(line: string): string[] {
  return mask(line)
    .trim()
    .split(/[\s=,;:()[\]{}"']+/)
    .filter(Boolean)
    .slice(0, 200);
}

export interface Cluster {
  id: number;
  tokens: string[];
  count: number;
  firstSeen: number;
  lastSeen: number;
  sample: string;
}

interface Node {
  children: Map<string, Node>;
  clusters: Cluster[];
}

const newNode = (): Node => ({ children: new Map(), clusters: [] });

const hasDigit = (t: string) => /\d/.test(t);

export class Drain {
  private readonly root = newNode();
  private readonly all: Cluster[] = [];

  constructor(
    private readonly depth = 4,
    private readonly similarity = 0.5,
    private readonly maxChildren = 100,
  ) {}

  /** Add a log line; returns its cluster. */
  add(line: string, t = 0): Cluster {
    const tokens = tokenize(line);
    const leaf = this.leaf(tokens);
    let best: Cluster | undefined;
    let bestSim = -1;
    for (const c of leaf.clusters) {
      const sim = this.sim(c.tokens, tokens);
      if (sim > bestSim) {
        bestSim = sim;
        best = c;
      }
    }
    if (best && bestSim >= this.similarity) {
      best.tokens = best.tokens.map((tok, i) => (tok === tokens[i] ? tok : WILDCARD));
      best.count++;
      best.firstSeen = Math.min(best.firstSeen, t);
      best.lastSeen = Math.max(best.lastSeen, t);
      return best;
    }
    const c: Cluster = { id: this.all.length + 1, tokens, count: 1, firstSeen: t, lastSeen: t, sample: line };
    leaf.clusters.push(c);
    this.all.push(c);
    return c;
  }

  clusters(): Cluster[] {
    return [...this.all];
  }

  /** The template of an already-mined line, without adding it. */
  match(line: string): Cluster | undefined {
    const tokens = tokenize(line);
    const leaf = this.leaf(tokens, false);
    if (!leaf) return undefined;
    let best: Cluster | undefined;
    let bestSim = -1;
    for (const c of leaf.clusters) {
      const s = this.sim(c.tokens, tokens);
      if (s > bestSim) {
        bestSim = s;
        best = c;
      }
    }
    return best && bestSim >= this.similarity ? best : undefined;
  }

  private leaf(tokens: string[], create?: true): Node;
  private leaf(tokens: string[], create: false): Node | undefined;
  private leaf(tokens: string[], create = true): Node | undefined {
    let node = this.root;
    const keys = [String(tokens.length), ...tokens.slice(0, this.depth - 2).map((t) => (hasDigit(t) ? WILDCARD : t))];
    for (const key of keys) {
      let child = node.children.get(key);
      if (!child) {
        if (!create) return undefined;
        const useWild = node.children.size >= this.maxChildren && key !== WILDCARD;
        const k = useWild ? WILDCARD : key;
        child = node.children.get(k) ?? newNode();
        node.children.set(k, child);
      }
      node = child;
    }
    return node;
  }

  private sim(template: string[], tokens: string[]): number {
    if (template.length !== tokens.length || !template.length) return template.length === tokens.length ? 1 : 0;
    let same = 0;
    for (let i = 0; i < template.length; i++) if (template[i] === tokens[i] || template[i] === WILDCARD) same++;
    return same / template.length;
  }
}

export function templateText(c: Cluster): string {
  return c.tokens.join(" ");
}

export interface PatternDiff {
  template: string;
  baselineCount: number;
  currentCount: number;
  /** current rate / baseline rate (per minute); Infinity for new templates */
  ratio: number;
  firstSeen: number;
  sample: string;
  kind: "new" | "spiking";
}

/**
 * Mine baseline and current lines in one tree, then report templates that are
 * new in the current window or whose per-minute rate rose more than `factor`.
 */
export function diffPatterns(
  baseline: ReadonlyArray<{ t: number; text: string }>,
  current: ReadonlyArray<{ t: number; text: string }>,
  baselineMinutes: number,
  currentMinutes: number,
  factor = 5,
): PatternDiff[] {
  const drain = new Drain();
  const base = new Map<number, number>();
  const cur = new Map<number, { n: number; first: number; sample: string }>();
  for (const l of baseline) {
    const c = drain.add(l.text, l.t);
    base.set(c.id, (base.get(c.id) ?? 0) + 1);
  }
  for (const l of current) {
    const c = drain.add(l.text, l.t);
    const e = cur.get(c.id);
    if (e) {
      e.n++;
      e.first = Math.min(e.first, l.t);
    } else cur.set(c.id, { n: 1, first: l.t, sample: l.text });
  }
  const byId = new Map(drain.clusters().map((c) => [c.id, c]));
  const out: PatternDiff[] = [];
  for (const [id, e] of cur) {
    const b = base.get(id) ?? 0;
    const cluster = byId.get(id) as Cluster;
    const curRate = e.n / Math.max(currentMinutes, 1e-9);
    const baseRate = b / Math.max(baselineMinutes, 1e-9);
    if (b === 0) out.push({ template: templateText(cluster), baselineCount: 0, currentCount: e.n, ratio: Infinity, firstSeen: e.first, sample: e.sample, kind: "new" });
    else if (curRate > factor * baseRate) {
      out.push({ template: templateText(cluster), baselineCount: b, currentCount: e.n, ratio: curRate / baseRate, firstSeen: e.first, sample: e.sample, kind: "spiking" });
    }
  }
  return out.sort((a, b) => b.currentCount - a.currentCount);
}
