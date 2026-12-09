import { describe, expect, it } from "vitest";
import { Drain, diffPatterns, mask, templateText, tokenize } from "../src/drain.ts";

describe("mask", () => {
  it("masks ids, addresses, durations and numbers", () => {
    expect(mask("user 3f2504e0-4f89-11d3-9a0c-0305e82c3301 from 10.0.3.7 took 412ms (attempt 3)")).toBe(
      "user <UUID> from <IP> took <DUR> (attempt <NUM>)",
    );
    expect(mask("trace 4bf92f3577b34da6a3ce929d0e0e4736")).toBe("trace <HEX>");
  });
});

describe("Drain", () => {
  it("groups lines that differ only in variable tokens (golden)", () => {
    const d = new Drain();
    const lines = [
      "GetCartAsync called with userId=abc123",
      "GetCartAsync called with userId=def456",
      "Conversion request successful",
      "Conversion request successful",
      "connection refused to cart:7070 after 3 retries",
      "connection refused to cart:7070 after 5 retries",
      "Targeted ad request received for [travel]",
      "Targeted ad request received for [books]",
    ];
    lines.forEach((l, i) => d.add(l, i));
    const templates = d
      .clusters()
      .map((c) => `${c.count} ${templateText(c)}`)
      .sort();
    expect(templates).toEqual([
      "2 Conversion request successful",
      "2 GetCartAsync called with userId <*>",
      "2 Targeted ad request received for <*>",
      "2 connection refused to cart <NUM> after <NUM> retries",
    ]);
  });
  it("keeps different lengths in different clusters", () => {
    const d = new Drain();
    d.add("a b c", 0);
    d.add("a b c d", 1);
    expect(d.clusters()).toHaveLength(2);
  });
  it("tokenizes on whitespace and punctuation", () => {
    expect(tokenize("rpc error: code = Unavailable")).toEqual(["rpc", "error", "code", "Unavailable"]);
  });
});

describe("diffPatterns", () => {
  const base = Array.from({ length: 50 }, (_, i) => ({ t: i, text: `request complete path=/api/products status=200 duration=${i}ms` }));
  it("reports new templates and spikes, not steady ones", () => {
    const current = [
      ...Array.from({ length: 10 }, (_, i) => ({ t: 100 + i, text: `request complete path=/api/products status=200 duration=${i}ms` })),
      ...Array.from({ length: 6 }, (_, i) => ({ t: 200 + i, text: "failed to get ads: rpc error: code = DeadlineExceeded" })),
    ];
    const diffs = diffPatterns(base, current, 25, 5);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({ kind: "new", currentCount: 6, baselineCount: 0, firstSeen: 200 });
  });
  it("flags a template whose rate rises more than 5x", () => {
    const current = Array.from({ length: 60 }, (_, i) => ({ t: 100 + i, text: `request complete path=/api/products status=200 duration=${i}ms` }));
    const diffs = diffPatterns(base, current, 25, 2);
    expect(diffs[0]?.kind).toBe("spiking");
    expect(diffs[0]?.ratio).toBeCloseTo(60 / 2 / (50 / 25), 5);
  });
});
