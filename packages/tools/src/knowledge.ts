/** Static knowledge files (knowledge/services.yaml): dependency edges for now, more at M7. */
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";

const ServicesFile = z.object({
  services: z.record(z.string(), z.object({ datastores: z.array(z.string()).default([]) }).loose()),
});

/** Datastore and queue edges, service → datastore. */
export function loadStaticEdges(file: string): Array<{ from: string; to: string }> {
  const parsed = ServicesFile.parse(parse(readFileSync(file, "utf8")));
  return Object.entries(parsed.services).flatMap(([from, s]) => s.datastores.map((to) => ({ from, to })));
}
