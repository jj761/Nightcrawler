#!/usr/bin/env -S npx tsx
import { loadDotEnv } from "@ns/shared/node";
import { buildProgram } from "./program.ts";

loadDotEnv();
try {
  await buildProgram().parseAsync(process.argv);
} catch (e) {
  console.error(`ns: ${(e as Error).message}`);
  process.exitCode = 1;
}
