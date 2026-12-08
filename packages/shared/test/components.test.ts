import { describe, expect, it } from "vitest";
import { COMPONENTS, EXCLUDED_SERVICES, normalizeComponent } from "../src/components.ts";
import { FAULT_CATEGORIES } from "../src/taxonomy.ts";

describe("components", () => {
  it("normalizes canonical names and aliases", () => {
    expect(normalizeComponent("product-catalog")).toBe("product-catalog");
    expect(normalizeComponent("productcatalog")).toBe("product-catalog");
    expect(normalizeComponent("Product_Catalog")).toBe("product-catalog");
    expect(normalizeComponent("redis")).toBe("valkey-cart");
    expect(normalizeComponent("valkey")).toBe("valkey-cart");
    expect(normalizeComponent(" Postgres ")).toBe("astronomy-db");
    expect(normalizeComponent("postgresql")).toBe("astronomy-db");
    expect(normalizeComponent("CheckoutService")).toBe("checkout");
  });

  it("returns null for unknown or excluded services", () => {
    expect(normalizeComponent("nonsense")).toBeNull();
    for (const s of EXCLUDED_SERVICES) expect(normalizeComponent(s)).toBeNull();
  });

  it("never lists an excluded service as a component", () => {
    const set = new Set<string>(COMPONENTS);
    for (const s of EXCLUDED_SERVICES) expect(set.has(s)).toBe(false);
  });

  it("has the 15 fault categories", () => {
    expect(FAULT_CATEGORIES).toHaveLength(15);
  });
});
