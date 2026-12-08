/** Every lab/patches/*.patch applies to the pinned demo source and passes the deploy lint (`pnpm test:lab`). */
import { describe, expect, it } from "vitest";
import { applyCodePatch, labPaths, lintDeployText, listPatches, patchService, readPatch, repoDiff } from "@ns/lab";
import { findRepoRoot } from "@ns/shared/node";

const paths = labPaths(findRepoRoot());

describe("code patches", () => {
  const names = listPatches(paths);
  it("exist", () => expect(names.length).toBeGreaterThanOrEqual(8));
  it.each(names)("%s applies and lints clean", (name) => {
    const text = readPatch(paths, name);
    const service = patchService(text);
    expect(applyCodePatch(paths.demoDir, text).length).toBeGreaterThan(0);
    expect(lintDeployText(repoDiff(text, service))).toEqual([]);
  });
});
