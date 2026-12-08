import { useQuery } from "@tanstack/react-query";
import { BarChart3, Brain, FlaskConical, Moon, Siren, type LucideIcon } from "lucide-react";
import { NavLink, Navigate, Route, Routes } from "react-router";
import { fetchHealth, type Health } from "./api.ts";
import { Placeholder } from "./pages/Placeholder.tsx";

const NAV: ReadonlyArray<{ to: string; label: string; icon: LucideIcon }> = [
  { to: "/incidents", label: "Incidents", icon: Siren },
  { to: "/lab", label: "Lab", icon: FlaskConical },
  { to: "/memory", label: "Memory", icon: Brain },
  { to: "/benchmarks", label: "Benchmarks", icon: BarChart3 },
];

function HealthChip() {
  const { data, isError } = useQuery({
    queryKey: ["health"],
    queryFn: fetchHealth,
    refetchInterval: 10_000,
  });
  const status: Health["status"] | "unreachable" = isError
    ? "unreachable"
    : (data?.status ?? "down");
  const tone =
    status === "ok"
      ? "bg-emerald-500/15 text-emerald-300 ring-emerald-500/30"
      : status === "degraded"
        ? "bg-amber-500/15 text-amber-300 ring-amber-500/30"
        : "bg-rose-500/15 text-rose-300 ring-rose-500/30";
  return (
    <div className="flex items-center gap-2 text-xs">
      {data?.autoInvestigate && (
        <span className="rounded-full bg-indigo-500/15 px-2.5 py-1 text-indigo-300 ring-1 ring-indigo-500/30">
          auto-investigate on
        </span>
      )}
      <span
        className={`rounded-full px-2.5 py-1 ring-1 ${tone}`}
        title={data ? `db: ${data.db} · lab: ${data.lab}` : undefined}
      >
        API {status}
      </span>
    </div>
  );
}

export function App() {
  return (
    <div className="flex h-full">
      <aside className="flex w-56 shrink-0 flex-col border-r border-slate-800 bg-slate-900/60">
        <div className="flex items-center gap-2 px-5 py-5">
          <Moon className="h-5 w-5 text-indigo-300" aria-hidden />
          <span className="text-base font-semibold tracking-tight text-slate-100">Nightshift</span>
        </div>
        <nav className="flex flex-col gap-1 px-3">
          {NAV.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors ${
                  isActive
                    ? "bg-slate-800 text-slate-100"
                    : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
                }`
              }
            >
              <Icon className="h-4 w-4" aria-hidden />
              {label}
            </NavLink>
          ))}
        </nav>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 items-center justify-end border-b border-slate-800 px-6">
          <HealthChip />
        </header>
        <main className="min-h-0 flex-1 overflow-auto p-6">
          <Routes>
            <Route path="/" element={<Navigate to="/incidents" replace />} />
            <Route
              path="/incidents"
              element={
                <Placeholder
                  title="Incidents"
                  milestone="M9"
                  body="Live incidents, root causes, time to diagnosis and cost per investigation."
                />
              }
            />
            <Route
              path="/lab"
              element={
                <Placeholder
                  title="Lab"
                  milestone="M9"
                  body="Inject a dev-split scenario into the live Astronomy Shop and watch the incident open by itself."
                />
              }
            />
            <Route
              path="/memory"
              element={
                <Placeholder
                  title="Memory"
                  milestone="M7"
                  body="Past incidents and similarity search."
                />
              }
            />
            <Route
              path="/benchmarks"
              element={
                <Placeholder
                  title="Benchmarks"
                  milestone="M10"
                  body="Configurations × metrics with confidence intervals, per-family accuracy and cost."
                />
              }
            />
            <Route
              path="*"
              element={<Placeholder title="Not found" body="This page does not exist." />}
            />
          </Routes>
        </main>
      </div>
    </div>
  );
}
