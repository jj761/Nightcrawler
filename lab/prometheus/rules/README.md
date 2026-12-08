# Alert rules: metric names

Discovered from the running lab at M1 (OTel demo 3.1.0, `/api/v1/label/__name__/values`, ~500 names).
`pnpm lab:discover` refreshes the counts in `docs/LAB_FACTS.md`.

## Span metrics (collector `spanmetrics` connector, pushed over OTLP)

| Metric | Labels used |
|---|---|
| `traces_span_metrics_calls_total` | `service_name`, `span_name`, `span_kind` (`SPAN_KIND_SERVER`, `_CLIENT`, `_INTERNAL`, `_PRODUCER`, `_CONSUMER`), `status_code` (`STATUS_CODE_OK`, `_ERROR`, `_UNSET`) |
| `traces_span_metrics_duration_milliseconds_bucket` / `_sum` / `_count` | same, plus `le` (milliseconds) |

- Samples land about **once a minute** per series, so every `rate()` window in the rules is ≥ 3m.
- Error ratio = `STATUS_CODE_ERROR` over all calls; `UNSET` counts as success.
- `service_name` also contains platform services (`flagd`, `load-generator`, `telemetry-docs`) and the browser (`frontend-web`); service-wide rules exclude them.
- Every series carries `service_version` from `OTEL_RESOURCE_ATTRIBUTES` (it says `3.0.0`: the demo's `.env` interpolates it from its own `IMAGE_VERSION` before our env file loads). It is unrelated to our deploy versions.

## Container metrics (our exporter, scraped every 10s)

`ns_container_up`, `ns_container_cpu_ratio`, `ns_container_memory_bytes`, `ns_container_memory_limit_bytes`, `ns_container_restarts_total`, `ns_container_oom_killed_total`, all with `service` = compose service; target containers only. Plus `ns_exporter_errors_total`.

## Kafka (collector `kafkametrics` receiver)

`kafka_consumer_group_lag_ratio{group, topic, partition}` (the `_ratio` suffix comes from the OTLP unit `1`; the value is a message count), sampled every ~10s. Groups: `fraud-detection`, `accounting`; topic `orders`. Baseline lag ≤ 1.

## Leak risks for the M3 scrubber

- `feature_flag_evaluation_requests_total`, `feature_flag_evaluation_success_total`, `feature_flag_evaluation_active_count` carry a **`feature_flag_key`** label. They must never reach the agent.
- Span metrics for `service_name="flagd"` must be dropped.
- The collector's `docker_stats` receiver exports `container_*` metrics for every container on the host, including chaos helpers and Nightcrawler services.

## Baseline traffic (5 Locust users)

Server spans/s: frontend ≈ 11.7, frontend-proxy ≈ 12, product-catalog ≈ 3.8, image-provider ≈ 2.9, cart ≈ 1.0, currency ≈ 0.8, recommendation ≈ 0.6, quote ≈ 0.08, ad ≈ 0.15, shipping ≈ 0.12, checkout ≈ 0.02–0.04, payment ≈ 0.03, email ≈ 0.03.
Because checkout, payment and email are this quiet, `ServiceErrorRateHigh` uses a 0.02 req/s floor instead of the originally planned 0.2 (D-034).

## Quiet baseline (M1, 16 min, no faults, 2026-12-07 21:24–21:39 UTC)

No alert fired. Max server p95 over 12 min: frontend 1379 ms (range 621–1379), frontend-proxy 1064, recommendation 1505, product-catalog 1995, checkout 9000 (PlaceOrder is slow by design), email 360, payment 180, shipping 105, ad 49, quote 20, cart 10. Max server error ratio: ≤ 0.2% everywhere.
`FrontendLatencyHigh` therefore uses 2500 ms instead of the originally planned 1500 ms.
