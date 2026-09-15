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
- [!] Fault scenarios A–H scripted and documented. The recovery benchmark exercised broker loss, a worker crash, and a database interruption during live checkout traffic. Other scenarios have their own repeatable commands.

### Phase 11 — Performance engineering
- [x] Business-request load generator (seeded)
- [x] Synthetic OTLP generator (clearly labeled)
- [!] Benchmarks A–G implemented with raw artifact output. Live results for all seven cases are recorded. The full parameter matrix and sustained run remain open.
- [x] Span-loss reconciliation implemented and verified on live audited checkout traffic.

### Phase 12 — Production readiness
- [!] GitHub Actions CI added with container integration, replicated failover, waterfall screenshot, and alert recovery checks. Hosted execution is pending.
- [x] Documentation and learning guide
- [ ] Measured results recorded (no fabricated numbers)

## Measured results

All 220 unit tests and 26 container integration tests passed. The isolated replicated stack served a checkout trace with 31 spans across all four services. [Benchmark results](benchmarks/results/) contains summaries and raw evidence.

| Acceptance target | Evidence |
| --- | --- |
| At least 1,000,000 unique spans during one hour of business traffic | Sustained run pending. The 15-second pilot stored 8,367 unique spans. |
| Zero missing sampled spans within the defined drain period | Zero of 8,367 audited IDs missing in the pilot, zero of 10,845 in the loss test, and zero of 37,177 in the controlled recovery test. |
| Webhook receipt within 30 seconds of a qualifying breach | Verified in one fast-rule trial. Receipt was 5.085 seconds after the first qualifying evaluation. |
