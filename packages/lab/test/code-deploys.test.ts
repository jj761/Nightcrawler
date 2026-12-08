import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyCodePatch, codeImageTag, overlayDockerfile, patchService, repoDiff } from "../src/code-deploys.ts";
import { lintDeployText } from "../src/deploys.ts";

const PATCH = `diff --git a/src/payment/charge.js b/src/payment/charge.js
--- a/src/payment/charge.js
+++ b/src/payment/charge.js
@@ -1,3 +1,4 @@
 const a = 1;
+const b = 2;
 const c = 3;
 module.exports = { a, c };
`;

describe("code deploys", () => {
  it("applies a patch to CRLF sources and writes LF", () => {
    const demo = mkdtempSync(join(tmpdir(), "ns-demo-"));
    mkdirSync(join(demo, "src", "payment"), { recursive: true });
    writeFileSync(join(demo, "src", "payment", "charge.js"), "const a = 1;\r\nconst c = 3;\r\nmodule.exports = { a, c };\r\n");
    expect(applyCodePatch(demo, PATCH)).toEqual([
      { rel: "src/payment/charge.js", content: "const a = 1;\nconst b = 2;\nconst c = 3;\nmodule.exports = { a, c };\n" },
    ]);
  });

  it("maps files into the released image and tags by content", () => {
    expect(patchService(PATCH)).toBe("payment");
    expect(overlayDockerfile("ghcr.io/open-telemetry/demo:3.1.0-payment", "payment", ["src/payment/charge.js"])).toBe(
      "FROM ghcr.io/open-telemetry/demo:3.1.0-payment\nCOPY src/payment/charge.js /usr/src/app/charge.js\n",
    );
    expect(codeImageTag("payment", PATCH)).toMatch(/^astronomy-shop\/payment:[0-9a-f]{10}$/);
    expect(repoDiff(PATCH, "payment")).toContain("--- a/charge.js");
  });

  it("refuses patches spanning services", () => {
    expect(() => patchService(PATCH.replaceAll("src/payment/charge.js", "src/cart/x.cs"))).toThrow();
  });

  it("lints banned words only at a word start", () => {
    expect(lintDeployText("use the default value")).toEqual([]);
    expect(lintDeployText("Faulty retry; chaos")).toEqual(["fault", "chaos"]);
  });
});
