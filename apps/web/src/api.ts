export interface Health {
  status: "ok" | "degraded" | "down";
  db: "ok" | "down" | "unconfigured";
  lab: "ok" | "down" | "unconfigured";
  autoInvestigate: boolean;
  autonomy: string;
}

export async function fetchHealth(): Promise<Health> {
  const res = await fetch("/api/health");
  if (!res.ok && res.status !== 503) throw new Error(`health: HTTP ${res.status}`);
  return (await res.json()) as Health;
}
