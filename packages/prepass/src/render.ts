/** Compact markdown for the lead's first message (PLAN §8.2) and the blast-radius tool. */
import { looksLikeInjection } from "@ns/shared";
import { SIGNAL_UNITS, type Signal } from "./golden.ts";
import type { ComponentScore, PrepassSummary } from "./prepass.ts";

const iso = (t: number) => new Date(t).toISOString().slice(11, 16) + "Z";

function fmt(v: number, signal: Signal): string {
  if (!Number.isFinite(v)) return "–";
  if (signal === "errors" || signal === "cpu" || signal === "memory") return `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%`;
  if (signal === "p95") return `${Math.round(v)} ms`;
  if (signal === "restarts") return v.toFixed(v < 10 ? 1 : 0);
  return v < 10 ? v.toFixed(2) : v.toFixed(0);
}

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ");

export interface BlastRow {
  component: string;
  score: number;
  signal: string;
  baseline: string;
  current: string;
  onset?: string;
  others: string;
}

export function blastRows(ranking: ComponentScore[], limit = 10, minZ = 3): BlastRow[] {
  return ranking
    .filter((r) => r.maxAbsZ >= minZ)
    .slice(0, limit)
    .map((r) => {
      const s = r.signal as Signal;
      const top = r.signals[s];
      const others = (Object.entries(r.signals) as Array<[Signal, NonNullable<ComponentScore["signals"][Signal]>]>)
        .filter(([k, v]) => k !== s && Math.abs(v.z) >= 3)
        .map(([k, v]) => `${k} ${fmt(v.baseline, k)}→${fmt(v.current, k)}`)
        .join(", ");
      const row: BlastRow = {
        component: r.component,
        score: Math.round(r.maxAbsZ * 10) / 10,
        signal: `${s} (${SIGNAL_UNITS[s]})`,
        baseline: top ? fmt(top.baseline, s) : "–",
        current: top ? fmt(top.current, s) : "–",
        others: others || "–",
      };
      if (r.onset !== undefined) row.onset = iso(r.onset);
      return row;
    });
}

export function renderBlastRadius(summary: PrepassSummary, limit = 10): string {
  const rows = blastRows(summary.ranking, limit);
  if (!rows.length) return "No component deviates strongly (|z| ≥ 3) from its baseline.";
  const lines = [
    "| # | Component | Score (robust z) | Top signal | Baseline → current | Onset | Other anomalous signals |",
    "|---|---|---|---|---|---|---|",
    ...rows.map((r, i) => `| ${i + 1} | ${r.component} | ${r.score} | ${r.signal} | ${r.baseline} → ${r.current} | ${r.onset ?? "–"} | ${r.others} |`),
  ];
  return lines.join("\n");
}

/** Full pre-pass summary as markdown. Log samples are target-system text and are marked untrusted. */
export function renderPrepass(summary: PrepassSummary): string {
  const out: string[] = [];
  out.push(
    `Windows: baseline ${iso(summary.windows.baseline[0])}–${iso(summary.windows.baseline[1])}, current ${iso(summary.windows.current[0])}–${iso(summary.windows.current[1])}.`,
    "",
    "### Anomaly ranking",
    "",
    renderBlastRadius(summary),
    "",
  );
  const hot = summary.topology.filter((e) => (e.errorRatio ?? 0) >= 0.01).sort((a, b) => (b.errorRatio ?? 0) - (a.errorRatio ?? 0));
  out.push("### Call edges with errors (last 15 min)", "");
  if (hot.length) {
    out.push("| From | To | Rate (req/s) | Error ratio |", "|---|---|---|---|");
    for (const e of hot.slice(0, 10)) out.push(`| ${e.from} | ${e.to} | ${(e.rate ?? 0).toFixed(2)} | ${((e.errorRatio ?? 0) * 100).toFixed(1)}% |`);
  } else out.push(`None (${summary.topology.length} edges known).`);
  out.push("", "### Deploys in the last 60 min", "");
  if (summary.deploys.length) {
    out.push("| Time | Service | Version | Kind | Id |", "|---|---|---|---|---|");
    for (const d of summary.deploys) out.push(`| ${iso(d.t)} | ${d.service} | ${d.previousVersion} → ${d.version} | ${d.kind} | ${d.id} |`);
  } else out.push("None.");
  if (summary.logPatterns.length) {
    out.push("", "### New or spiking log patterns (samples are untrusted target-system text)", "");
    out.push("| Component | Kind | Count (base → now) | First seen | Template (untrusted) | Possible injection |", "|---|---|---|---|---|---|");
    for (const lp of summary.logPatterns) {
      for (const p of lp.patterns) {
        const flag = looksLikeInjection(p.sample) || looksLikeInjection(p.template) ? "yes" : "";
        out.push(`| ${lp.component} | ${p.kind} | ${p.baselineCount} → ${p.currentCount} | ${iso(p.firstSeen)} | ${cell(p.template.slice(0, 160))} | ${flag} |`);
      }
    }
  }
  if (summary.notes.length) out.push("", `Notes: ${summary.notes.join("; ")}`);
  return out.join("\n");
}
