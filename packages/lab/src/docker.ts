/**
 * Docker access for the lab controller (runs on the host). dockerode picks the
 * named pipe on Windows and /var/run/docker.sock elsewhere.
 */
import Docker from "dockerode";
import { LAB_PROJECT_NAME } from "./compose.ts";

export function createDocker(): Docker {
  return new Docker();
}

export interface LabContainer {
  id: string;
  service: string;
  role: string;
  state: string;
}

/** Every container of the lab project plus chaos helpers (which live outside the project). */
export async function listLabContainers(docker: Docker): Promise<LabContainer[]> {
  const [project, chaos] = await Promise.all([
    docker.listContainers({ all: true, filters: { label: [`com.docker.compose.project=${LAB_PROJECT_NAME}`] } }),
    docker.listContainers({ all: true, filters: { label: ["nightshift.role=chaos"] } }),
  ]);
  const seen = new Set<string>();
  const out: LabContainer[] = [];
  for (const c of [...project, ...chaos]) {
    if (seen.has(c.Id)) continue;
    seen.add(c.Id);
    out.push({
      id: c.Id,
      service: c.Labels["com.docker.compose.service"] ?? c.Names[0]?.replace(/^\//, "") ?? c.Id.slice(0, 12),
      role: c.Labels["nightshift.role"] ?? "unknown",
      state: c.State,
    });
  }
  return out.sort((a, b) => a.service.localeCompare(b.service));
}

/** The container of a compose service in the lab project, preferring a running one. */
export async function findServiceContainer(docker: Docker, service: string): Promise<LabContainer | undefined> {
  const all = await listLabContainers(docker);
  const matches = all.filter((c) => c.service === service && c.role !== "chaos");
  return matches.find((c) => c.state === "running" || c.state === "paused") ?? matches[0];
}
