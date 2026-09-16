# Implementation Plan — TracePulse

This file tracks the implementation and the evidence required to close it. Each new feature
has its own branch. The remaining branches build on the dashboard branch in dependency order.

Status legend: `[ ]` not started · `[~]` in progress · `[x]` done · `[!]` done with caveats (see notes)

## Key design decisions

| Area | Decision | Why |
| --- | --- | --- |
| Monorepo | pnpm workspaces, TypeScript project references (`tsc -b`), CommonJS output | CJS keeps OpenTelemetry auto-instrumentation simple (require hooks work without ESM loader flags). |
| Runtime | Node.js 26 LTS | Current LTS; native `fetch`, stable `AbortSignal.timeout`. |
| HTTP framework | Fastify 5 + Zod | Validation at every boundary; Fastify is instrumented by `@fastify/otel`. |
| Kafka client | `@platformatic/kafka` | KafkaJS has had no release since 2023. `@platformatic/kafka` is maintained, pure TypeScript, and needs no native build. |
| Collector | `otel/opentelemetry-collector-contrib` | The core distribution does not ship the Kafka exporter or `file_storage`. |
| Kafka encoding | `otlp_proto` with `partition_traces_by_id: true` | The exporter splits each batch per trace ID and keys records by trace ID, so trace-level partitioning is real rather than assumed. |
| Span storage | `trace_spans` ReplacingMergeTree ordered by `(trace_id, span_id)`-compatible key | Background merges eventually collapse duplicates; queries never depend on that. |
| Request facts | `request_spans` table fed by a materialized view of SERVER spans | One row per inbound request, so request counts never include internal/client spans. |
| Duplicate safety | Every count uses `uniqExact(span_key)`; pre-aggregates use `uniqExactState` / `uniqExactIfState` | Set-based states are idempotent: a duplicate span cannot inflate a count, even after an MV fired twice. |
| Alerting | SLO engine owns the incident state machine; alert-service delivers notifications from the `observability.alerts` topic | Kafka acts as the durable outbox for pending notifications. |
| Fault injection | Per-service admin endpoints guarded by a token; container stops only via CLI script | No Docker socket is exposed to any HTTP service. |

## Phase tracker

### Phase 1 — Project foundation
- [x] Inspect repository (empty apart from the project brief)
- [x] pnpm workspace, strict TypeScript, ESLint, Prettier, Vitest
- [x] Shared configuration package (Zod-validated environment)
- [x] Shared utilities package (logger, errors, retry/backoff)
- [x] `.env.example` with safe local defaults

### Phase 2 — Business microservices
- [x] API Gateway (`/api/checkout`, `/api/orders/:orderId`, `/health`, `/ready`)
- [x] Order Service (orchestration, timeouts, partial-failure handling, compensation)
- [x] Inventory Service (fixtures, reservations, shortages, simulated DB latency)
- [x] Payment Service (simulated authorization, configurable failures/latency/timeouts)
- [x] Fault-injection admin API in every service
- [x] Dockerfiles

### Phase 3 — OpenTelemetry instrumentation
- [x] Telemetry bootstrap package (SDK, resource, sampler, BatchSpanProcessor limits)
- [x] Manual business spans + retry attribute + error recording with sanitized messages
- [x] Attribute redaction processor
- [x] Test-only span audit processor (for loss verification)
- [x] Collector configuration (OTLP receivers, memory limiter, batch, Kafka exporter, file-backed queue)

### Phase 4 — Kafka streaming
- [x] Development Compose (1 broker) and benchmark Compose (3 brokers, RF=3, min ISR=2) implemented. Live startup, two-worker ingestion, and single-broker failover verified.
- [x] Topic provisioning (`telemetry.traces.raw`, `telemetry.traces.dlq`, `observability.alerts`)
- [x] OTLP Protobuf decoder (no precision loss on nanosecond timestamps)
- [x] Span consumer: batching, bounded memory, pause/resume, per-partition offset tracking, DLQ (branch `feature/span-consumer`, pushed)
  - Unit tests (offset tracker, processor) + Kafka->ClickHouse integration test (ingest, replay dedup, outage recovery)
  - `clickhouse-migrate` + `span-consumer` in docker-compose; verified live spans land in ClickHouse (status on :4100/status)

### Phase 5 — ClickHouse storage
- [x] Migrations runner and schema
- [x] Batch inserts with synchronous acknowledgment
- [x] Duplicate-safe query library for traces, RED metrics, and SLO windows
- [x] Retention TTLs

### Phase 6 — Trace analytics
- [x] Trace reconstruction (dedup, roots, orphans, clock skew, exclusive time, critical path)
- [x] Dependency graph from client→server span pairs
- [x] RED metrics

### Phase 7 — SLO engine
- [x] SLO configuration (YAML + Zod)
- [x] Sliding-window SLI queries, error budget, burn rate, freshness, partial periods
- [x] Fast-detection and multi-window burn-rate rules

### Phase 8 — Alert delivery
- [x] Incident state machine with idempotent transitions and persistence
- [x] Notification delivery (console, webhook, Discord, optional PagerDuty) with retries
- [x] Local webhook receiver that records receipt time

### Phase 9 — Observability API and dashboard
- [x] REST API with OpenAPI docs, pagination, bounded queries
- [x] TracePulse dashboard (9 pages)

### Phase 10 — Chaos engineering
- [x] Fault scenarios A–H scripted, documented, and exercised live. The recovery benchmark covered broker loss, a worker crash, and a database interruption. The chaos CLI verified payment latency and errors, inventory timeouts, Order Service recovery, and a 40-request-per-second spike.

### Phase 11 — Performance engineering
- [x] Business-request load generator (seeded)
- [x] Synthetic OTLP generator (clearly labeled)
- [x] Benchmarks A–G implemented and measured with raw artifacts. Results cover the checkout rate sweep and both one-hour runs, all 20 Kafka configurations, ClickHouse queries through five million spans, and the five-probability notification sweep with full-outage trials at 10, 15, and 20 requests per second.
- [x] Span-loss reconciliation implemented and verified on live audited checkout traffic.

### Phase 12 — Production readiness
- [x] [GitHub Actions passed](https://github.com/huuphatnguyen290/Distributed-Tracing-Pipeline/actions/runs/47669859104), including container integration, replicated failover, a live waterfall screenshot, and alert recovery.
- [x] `pnpm audit --prod` reported no known production dependency advisories. The full audit reported four moderate advisories in the Testcontainers development dependency chain.
- [x] Documentation and learning guide
- [x] Measured results recorded, including missed targets and the original raw evidence

## Measured results

All 223 unit tests passed. The 26 container integration tests passed during the live verification. The isolated replicated stack served a checkout trace with 31 spans across all four services. [Benchmark results](benchmarks/results/) contains summaries and raw evidence.

The [passing one-hour run](benchmarks/results/ingestion-2026-12-06T15-36-41-730Z-18dd4836c84ecb60.json) sent 43,200 checkout requests at 12 per second with 100% sampling, a 30-second warm-up, and a 150-second drain limit. It returned 42,359 HTTP 201 responses and 841 HTTP 402 responses. Peak sampled Kafka group lag was 241 records.

The initial one-hour run had 11,801 network failures during approximately 16 minutes of stack unavailability. Both consumers stayed stopped after the brokers returned, leaving 669,740 of 968,748 audited IDs missing after drain. The recovery script now changes the restart policy only for the selected worker during an intentional kill, then restores it. Benchmark reports also withhold counter deltas across observed restarts or scrape gaps. The initial run and its raw counters are retained.

| Acceptance target | Evidence |
| --- | --- |
| At least 1,000,000 unique spans during one hour of business traffic | Met. The sustained run persisted 1,338,359 unique spans. |
| Zero missing sampled spans within the defined drain period | Met. All 1,338,359 audited IDs matched after 11.5 seconds of drain. There were zero unexpected IDs or visible duplicate rows. The pilot, separate loss test, and controlled recovery test also reconciled every audited ID. |
| Webhook receipt within 30 seconds of a qualifying breach | Met in all six qualifying fast-rule trials. Receipts arrived 5.085–5.168 seconds after the first qualifying evaluation, and each incident delivered a resolution. |
