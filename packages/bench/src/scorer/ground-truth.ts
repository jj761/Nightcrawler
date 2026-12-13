/**
 * The only reader of ground_truth.json. Dependency rules forbid importing this
 * module from anywhere outside the scorer and the leakage audit.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GroundTruth } from "@ns/shared";
import { GROUND_TRUTH_FILE } from "../bundle/manifest.ts";

export type { GroundTruth };

export function readGroundTruth(bundleDir: string): GroundTruth {
  return GroundTruth.parse(JSON.parse(readFileSync(join(bundleDir, GROUND_TRUTH_FILE), "utf8")));
}
