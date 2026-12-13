import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { FLAG_KEYS, HIDDEN_SERVICES, mentionsFlagKey, type LogRecord, type Span, type Trace } from "@ns/shared";
import {
  hiddenQueryReason,
  isHiddenSeries,
  scrubConfig,
  scrubContainer,
  scrubDeploy,
  scrubEvents,
  scrubLogs,
  scrubMetricNames,
  scrubTrace,
} from "../src/scrub.ts";

const T = Date.UTC(2026, 11, 1, 12);

function span(id: string, service: string, parent?: string, extra: Partial<Span> = {}): Span {
  const s: Span = { traceId: "t", spanId: id, service, operation: `${service} op`, kind: "server", start: T, durationMs: 1, error: false, attributes: {}, ...extra };
  if (parent) s.parentSpanId = parent;
  return s;
}

describe("traces", () => {
  it("drops hidden spans and re-parents their children", () => {
    const t: Trace = { traceId: "t", spans: [span("a", "frontend"), span("b", "flagd", "a"), span("c", "ad", "b"), span("d", "ad", "c")] };
    const out = scrubTrace(t);
    expect(out?.spans.map((s) => [s.spanId, s.parentSpanId])).toEqual([
      ["a", undefined],
      ["c", "a"],
      ["d", "c"],
    ]);
  });
  it("makes a child of a hidden root the new root", () => {
    const out = scrubTrace({ traceId: "t", spans: [span("a", "load-generator"), span("b", "frontend-proxy", "a")] });
    expect(out?.spans).toHaveLength(1);
    expect(out?.spans[0]?.parentSpanId).toBeUndefined();
  });
  it("drops a request routed to hidden tooling whole", () => {
    expect(scrubTrace({ traceId: "t", spans: [span("a", "frontend-proxy", undefined, { attributes: { "url.path": "/loadgen/swarm" } })] })).toBeUndefined();
    expect(scrubTrace({ traceId: "t", spans: [span("a", "frontend", undefined, { operation: "POST /flagservice/flagd.evaluation.v1.Service/ResolveAll" })] })).toBeUndefined();
  });
  it("drops a visible service's client span that names the flag system", () => {
    const out = scrubTrace({ traceId: "t", spans: [span("a", "frontend"), span("b", "frontend", "a", { operation: "flagd.evaluation.v1.Service/ResolveBoolean", kind: "client" })] });
    expect(out?.spans.map((s) => s.spanId)).toEqual(["a"]);
  });
  it("removes flag attributes and status messages that name a flag", () => {
    const out = scrubTrace({
      traceId: "t",
      spans: [span("a", "ad", undefined, { attributes: { "feature_flag.key": "adHighCpu", "app.ads.count": 2, note: "adFailure on" }, statusMessage: "adFailure triggered" })],
    });
    expect(out?.spans[0]?.attributes).toEqual({ "app.ads.count": 2 });
    expect(out?.spans[0]?.statusMessage).toBeUndefined();
  });
});

describe("property: no flag key survives", () => {
  const flagKey = fc.constantFrom(...FLAG_KEYS);
  const word = fc.stringMatching(/^[a-z][a-z0-9_.]{0,12}$/);
  const text = fc.oneof(word, fc.tuple(word, flagKey, word).map(([a, k, b]) => `${a} ${k} ${b}`), flagKey);
  const attrs = fc.dictionary(fc.oneof(word, flagKey.map((k) => `feature_flag.${k}`), fc.constant("feature_flag.key")), text, { maxKeys: 6 });

  it("in spans", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.constantFrom("frontend", "ad", "cart", ...HIDDEN_SERVICES), text, attrs, fc.option(text, { nil: undefined })), { minLength: 1, maxLength: 8 }), (raw) => {
        const spans = raw.map(([service, op, a, msg], i) => span(`s${i}`, service, i ? `s${i - 1}` : undefined, { operation: op, attributes: a, ...(msg ? { statusMessage: msg } : {}) }));
        const out = scrubTrace({ traceId: "t", spans });
        expect(mentionsFlagKey(JSON.stringify(out ?? {}))).toBe(false);
      }),
    );
  });
  it("in logs", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.constantFrom("frontend", "ad", "flagd"), text, attrs), { maxLength: 10 }), (raw) => {
        const logs: LogRecord[] = raw.map(([service, body, attributes]) => ({ t: T, service, level: "info", body, attributes }));
        expect(mentionsFlagKey(JSON.stringify(scrubLogs(logs)))).toBe(false);
      }),
    );
  });
  it("in series labels", () => {
    fc.assert(
      fc.property(attrs, (labels) => {
        const clean = Object.fromEntries(Object.entries(labels).map(([k, v]) => [k.replace(/\./g, "_"), v]));
        if (!isHiddenSeries(clean)) expect(mentionsFlagKey(JSON.stringify(clean))).toBe(false);
      }),
    );
  });
});

describe("metrics", () => {
  it("hides series from hidden services, edges to them and flag labels", () => {
    expect(isHiddenSeries({ service_name: "flagd" })).toBe(true);
    expect(isHiddenSeries({ client: "frontend", server: "flagd" })).toBe(true);
    expect(isHiddenSeries({ client: "load-generator", server: "frontend-proxy" })).toBe(true);
    expect(isHiddenSeries({ service_name: "ad", feature_flag_key: "x" })).toBe(true);
    expect(isHiddenSeries({ service_name: "frontend", span_name: "flagd.evaluation.v1.Service/ResolveAll" })).toBe(true);
    expect(isHiddenSeries({ service_name: "ad", span_name: "oteldemo.AdService/GetAds" })).toBe(false);
  });
  it("hides flag and exporter metric names", () => {
    expect(scrubMetricNames(["up", "feature_flag_flagd_evaluations_total", "ns_exporter_scrape_duration_seconds", "ns_container_up"])).toEqual(["up", "ns_container_up"]);
  });
  it("refuses queries about hidden things", () => {
    expect(hiddenQueryReason('rate(traces_span_metrics_calls_total{service_name="flagd"}[5m])')).toBeDefined();
    expect(hiddenQueryReason("feature_flag_flagd_evaluations_total")).toBeDefined();
    expect(hiddenQueryReason('up{service="load-generator"}')).toBeDefined();
    expect(hiddenQueryReason('rate(traces_span_metrics_calls_total{service_name="ad"}[5m])')).toBeUndefined();
  });
});

describe("logs, events, deploys, configs, containers", () => {
  it("drops logs from hidden services and logs naming flags or hidden paths", () => {
    const logs: LogRecord[] = [
      { t: T, service: "load-generator", level: "info", body: "GET / 200", attributes: {} },
      { t: T, service: "frontend", level: "info", body: "evaluated adHighCpu", attributes: {} },
      { t: T, service: "frontend", level: "info", body: "proxied /flagservice/x", attributes: {} },
      { t: T, service: "frontend", level: "info", body: "ok", attributes: { "feature_flag.key": "x" } },
      { t: T, service: "ad", level: "info", body: "High CPU-Load problempattern enabled", attributes: {} },
      { t: T, service: "fraud-detection", level: "info", body: "Warning: FeatureFlag 'x' is activated, overloading queue now.", attributes: {} },
      { t: T, service: "checkout", level: "info", body: "Done with #12 messages for overload simulation.", attributes: {} },
      { t: T, service: "ad", level: "info", body: "Triggering a manual garbage collection, next one in 10 seconds", attributes: {} },
      { t: T, service: "ad", level: "warn", body: "Request for ads took 1834 ms, exceeding the 500 ms budget", attributes: {} },
      { t: T, service: "frontend", level: "info", body: "request complete", attributes: {} },
    ];
    expect(scrubLogs(logs).map((l) => l.body)).toEqual(["Request for ads took 1834 ms, exceeding the 500 ms budget", "request complete"]);
  });
  it("keeps only allowlisted docker actions from visible services", () => {
    const out = scrubEvents([
      { t: T, service: "cart", action: "die", exitCode: 137 },
      { t: T, service: "cart", action: "start", exitCode: 0 },
      { t: T, service: "email", action: "pause" },
      { t: T, service: "ad", action: "exec_create" },
      { t: T, service: "load-generator", action: "start" },
    ]);
    expect(out).toEqual([
      { t: T, service: "cart", action: "die", exitCode: 137 },
      { t: T, service: "cart", action: "start" },
    ]);
  });
  it("removes hidden lines from deploy diffs", () => {
    const p = scrubDeploy({ id: "D-2", service: "frontend", version: "2", previousVersion: "1", t: T, author: "x", kind: "config", message: "m", diff: " PUBLIC_X=http://localhost:8080/otlp-http/v1/traces\n OPAMP_SERVER_HOST=o\n-R=a:1\n+R=a:2" });
    expect(p?.diff).toBe("-R=a:1\n+R=a:2");
    const d = scrubDeploy({ id: "D-1", service: "frontend", version: "2", previousVersion: "1", t: T, author: "x", kind: "config", message: "m", diff: "-A=1\n+A=2\n+FLAGD_HOST=flagd\n+OTEL_X=y" });
    expect(d?.diff).toBe("-A=1\n+A=2");
  });
  it("hides secrets and flag settings in configs", () => {
    const c = scrubConfig({ service: "ad", version: "1", image: "i", env: { AD_PORT: "9555", FLAGD_HOST: "flagd", OTEL_SERVICE_NAME: "ad", ADS_API_KEY: "x", DB_PASSWORD: "y", PEER: "flagd:8013" }, limits: {} });
    expect(c?.env).toEqual({ AD_PORT: "9555" });
    expect(scrubConfig({ service: "flagd", version: "1", image: "i", env: {}, limits: {} })).toBeUndefined();
  });

  it("drops env entries whose key or value names hidden components or paths", () => {
    const env = { OPAMP_SERVER_UI_PORT: "4321", LOCUST_WEB_PORT: "8089", PUBLIC_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://localhost:8080/otlp-http/v1/traces", FRONTEND_PORT: "8080" };
    expect(scrubConfig({ service: "frontend", version: "1", image: "i", env, limits: {} })?.env).toEqual({ FRONTEND_PORT: "8080" });
  });
  it("shows paused containers as running and hides lab containers", () => {
    expect(scrubContainer({ service: "email", state: "paused", restarts: 0, limits: {} })?.state).toBe("running");
    expect(scrubContainer({ service: "flagd", state: "running", restarts: 0, limits: {} })).toBeUndefined();
  });
});
