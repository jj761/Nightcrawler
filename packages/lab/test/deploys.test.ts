import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  BANNED_DEPLOY_WORDS,
  DeployError,
  DeployRegistry,
  ENGINEERS,
  baselineVersion,
  bumpVersion,
  defaultMessage,
  isHiddenEnvKey,
  lintDeployText,
  readDeployLog,
  renderConfig,
  withEnv,
  withLimits,
  type BaseServiceConfig,
} from "../src/deploys.ts";

const BASE: Record<string, BaseServiceConfig> = {
  currency: {
    image: "ghcr.io/open-telemetry/demo:3.1.0-currency",
    environment: { CURRENCY_PORT: "7001", OTEL_SERVICE_NAME: "currency", FLAGD_HOST: "flagd", VERSION: "3.1.0" },
    limits: { memory: "20971520" },
  },
  cart: { image: "ghcr.io/open-telemetry/demo:3.1.0-cart", environment: { CART_PORT: "7070" }, limits: {} },
};

function makeRegistry(opts: { failApply?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ns-deploys-"));
  const applied: string[] = [];
  const reg = new DeployRegistry({
    overridesFile: join(dir, "overrides.yaml"),
    logFile: join(dir, "deploys.jsonl"),
    services: ["currency", "cart"],
    baseConfig: (s) => {
      const b = BASE[s];
      return b ? Promise.resolve(b) : Promise.reject(new Error("no base"));
    },
    apply: (s) => {
      applied.push(s);
      return opts.failApply ? Promise.reject(new Error("boom")) : Promise.resolve();
    },
  });
  const overrides = () => parse(readFileSync(join(dir, "overrides.yaml"), "utf8")) as { services: Record<string, unknown> };
  return { reg, dir, applied, overrides };
}

describe("deploy text", () => {
  it("lints every banned word, case-insensitively", () => {
    for (const w of BANNED_DEPLOY_WORDS) expect(lintDeployText(`Fix ${w.toUpperCase()} in cart`)).toEqual([w]);
    expect(lintDeployText("Bump currency pool size")).toEqual([]);
  });

  it("default messages read like commits and never trip the lint", () => {
    for (let i = 0; i < 200; i++) {
      const m = defaultMessage(i % 2 ? "config" : "resources", "currency", [i % 3 ? "CURRENCY_ADDR" : "POOL_SIZE"], `seed${i}`);
      expect(lintDeployText(m)).toEqual([]);
      expect(m).toMatch(/currency/);
    }
  });

  it("hides OTEL_, FLAGD_ and secret-looking env vars", () => {
    expect(isHiddenEnvKey("OTEL_SERVICE_NAME")).toBe(true);
    expect(isHiddenEnvKey("FLAGD_HOST")).toBe(true);
    expect(isHiddenEnvKey("STRIPE_API_KEY")).toBe(true);
    expect(isHiddenEnvKey("DB_PASSWORD")).toBe(true);
    expect(isHiddenEnvKey("CURRENCY_ADDR")).toBe(false);
    expect(isHiddenEnvKey("VALKEY_ADDR")).toBe(false);
    expect(isHiddenEnvKey("API_TOKEN")).toBe(true);
    expect(isHiddenEnvKey("AWS_SECRET_ACCESS_KEY")).toBe(true);
    const text = renderConfig("currency", "1.2.3", { ...BASE.currency!, environment: BASE.currency!.environment });
    expect(text).not.toMatch(/OTEL_|FLAGD_/);
    expect(text).toContain("limits.memory: 20Mi");
  });
});

describe("versions", () => {
  it("baseline is stable and semver; bumps reset lower parts", () => {
    expect(baselineVersion("cart")).toBe(baselineVersion("cart"));
    expect(baselineVersion("cart")).toMatch(/^\d+\.\d+\.\d+$/);
    expect(bumpVersion("2.4.1", "patch")).toBe("2.4.2");
    expect(bumpVersion("2.4.1", "minor")).toBe("2.5.0");
  });
});

describe("override blocks", () => {
  it("sets and unsets env and limits without touching other keys", () => {
    const a = withEnv(undefined, { A: "1", B: "2" });
    expect(a).toEqual({ environment: { A: "1", B: "2" } });
    const b = withLimits(withEnv(a, { A: null }), { memory: "64M" });
    expect(b).toEqual({ environment: { B: "2" }, deploy: { resources: { limits: { memory: "64M" } } } });
    expect(withLimits(withEnv(b, { B: null }), { memory: null })).toEqual({});
    expect(a).toEqual({ environment: { A: "1", B: "2" } }); // inputs are not mutated
  });
});

describe("DeployRegistry", () => {
  it("records a config deploy with diff, semver, author, and applies it", async () => {
    const { reg, applied, overrides } = makeRegistry();
    const d = await reg.deploy({ kind: "config", service: "currency", env: { CURRENCY_ADDR: "currency:7999" } });
    expect(d.id).toMatch(/^D-[0-9A-Z]{26}$/);
    expect(d.version).toBe(bumpVersion(baselineVersion("currency"), "patch"));
    expect(d.previousVersionRef).toBe(baselineVersion("currency"));
    expect(ENGINEERS).toContain(d.author);
    expect(d.diff).toContain("+CURRENCY_ADDR=currency:7999");
    expect(d.diff).toContain("--- a/deploy/currency.conf");
    expect(d.diff).not.toMatch(/OTEL_|FLAGD_/);
    expect(lintDeployText(d.message + d.diff)).toEqual([]);
    expect(applied).toEqual(["currency"]);
    expect(overrides().services.currency).toEqual({ environment: { CURRENCY_ADDR: "currency:7999" } });
    expect(d).not.toHaveProperty("state");
    expect(reg.list({ service: "currency" })).toHaveLength(1);
    expect(reg.get(d.id)?.id).toBe(d.id);
  });

  it("rolls back the latest deploy, restoring the previous block and version", async () => {
    const { reg, overrides } = makeRegistry();
    const d1 = await reg.deploy({ kind: "resources", service: "cart", limits: { memory: "64M" } });
    const d2 = await reg.deploy({ kind: "config", service: "cart", env: { CART_TIMEOUT: "5s" }, message: "Raise cart timeout" });
    await expect(reg.rollback(d1.id)).rejects.toMatchObject({ code: "not_latest" });
    const rb = await reg.rollback(d2.id, "Aiko Tanaka");
    expect(rb.rollbackOf).toBe(d2.id);
    expect(rb.version).toBe(d1.version);
    expect(rb.message).toBe('Revert "Raise cart timeout"');
    expect(rb.diff).toContain("-CART_TIMEOUT=5s");
    expect(overrides().services.cart).toEqual({ deploy: { resources: { limits: { memory: "64M" } } } });
    expect(reg.version("cart")).toBe(d1.version);
  });

  it("rejects unknown services, banned words and no-op deploys", async () => {
    const { reg } = makeRegistry();
    await expect(reg.deploy({ kind: "config", service: "flagd", env: { X: "1" } })).rejects.toBeInstanceOf(DeployError);
    await expect(
      reg.deploy({ kind: "config", service: "cart", env: { X: "1" }, message: "Inject latency for scenario 4" }),
    ).rejects.toMatchObject({ code: "lint" });
    await expect(reg.deploy({ kind: "config", service: "cart", env: { CART_PORT: "7070" } })).rejects.toMatchObject({
      code: "no_change",
    });
  });

  it("restores the overrides file when compose fails and records nothing", async () => {
    const { reg, dir, overrides } = makeRegistry({ failApply: true });
    await expect(reg.deploy({ kind: "config", service: "cart", env: { X: "1" } })).rejects.toMatchObject({
      code: "apply_failed",
    });
    expect(overrides().services).toEqual({});
    expect(readDeployLog(join(dir, "deploys.jsonl"))).toEqual([]);
  });

  it("serializes concurrent deploys", async () => {
    const { reg } = makeRegistry();
    const [a, b] = await Promise.all([
      reg.deploy({ kind: "config", service: "cart", env: { A: "1" } }),
      reg.deploy({ kind: "config", service: "cart", env: { B: "2" } }),
    ]);
    expect(b.previousVersionRef).toBe(a.version);
    expect(b.diff).toContain(" A=1");
  });
});
