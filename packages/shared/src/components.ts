import { z } from "zod";

import { COMPONENTS, EXCLUDED_SERVICES, TARGET_LIMITS } from "./components.generated.ts";

/**
 * Canonical components come from the pinned compose service names
 * (components.generated.ts, written by `pnpm lab:discover`). Fault targets =
 * the shop's services and datastores + the pseudo-component `traffic`.
 * Excluded: observability, flags, load generator (it represents real users,
 * D-011), docs and every Nightshift service.
 */
export { COMPONENTS, EXCLUDED_SERVICES, TARGET_LIMITS };
export const Component = z.enum(COMPONENTS);
export type Component = z.infer<typeof Component>;

/** Alternative spellings models (and humans) use, mapped to canonical names. */
export const COMPONENT_ALIASES: Readonly<Record<string, Component>> = {
  productcatalog: "product-catalog",
  productcatalogservice: "product-catalog",
  "product-catalog-service": "product-catalog",
  redis: "valkey-cart",
  valkey: "valkey-cart",
  postgres: "astronomy-db",
  postgresql: "astronomy-db",
  pg: "astronomy-db",
  db: "astronomy-db",
  frontendproxy: "frontend-proxy",
  envoy: "frontend-proxy",
  frauddetection: "fraud-detection",
  imageprovider: "image-provider",
  cartservice: "cart",
  checkoutservice: "checkout",
  currencyservice: "currency",
  emailservice: "email",
  paymentservice: "payment",
  quoteservice: "quote",
  recommendationservice: "recommendation",
  shippingservice: "shipping",
  adservice: "ad",
  accountingservice: "accounting",
};

/** Normalize a free-form component name to its canonical form, or null if unknown. */
export function normalizeComponent(name: string): Component | null {
  const key = name.trim().toLowerCase().replace(/_/g, "-");
  const parsed = Component.safeParse(key);
  if (parsed.success) return parsed.data;
  return COMPONENT_ALIASES[key] ?? COMPONENT_ALIASES[key.replace(/-/g, "")] ?? null;
}
