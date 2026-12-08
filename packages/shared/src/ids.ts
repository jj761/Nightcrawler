import { ulid } from "ulid";

/** Sortable unique id, optionally prefixed (e.g. "D-01J…" for deploys). */
export function newId(prefix?: string): string {
  const id = ulid();
  return prefix ? `${prefix}-${id}` : id;
}
