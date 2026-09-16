# Reproduce the benchmarks

Install Node.js 26 and pnpm 12.26.0, then run `pnpm install --frozen-lockfile` and `pnpm build`. Run the commands from the repository root. Stop the development stack before starting a benchmark stack because the profiles share host ports. The benchmark stack has separate Kafka, ClickHouse, collector queue, and webhook receipt volumes.

```bash
docker compose -f docker-compose.yml -f docker-compose.benchmark.yml -f docker-compose.audit.yml up --build --wait
```

The audit file enables a test-only processor on each business service. It records sampled span IDs before SDK export. Run without the audit override when measuring synthetic traffic or normal development. To stop the audited benchmark stack and retain its volumes, run the same Compose file list with `down`.

## Workloads

`pnpm load:checkout` sends real requests through the gateway. Rates are open loop and concurrency is bounded. Available profiles are `constant`, `ramp`, and `burst`. Burst sends at the peak rate during the final fifth of the interval. A seed controls the request mix. Each run gets a separate W3C trace-ID prefix for exact reconciliation. Parent-based sampling honors `--sampling-rate` for the supplied context.

```bash
pnpm load:checkout --profile ramp --rate 10 --peak-rate 80 --duration-seconds 60 --concurrency 200 --seed 42
pnpm load:synthetic --rate 250 --spans-per-trace 8 --duration-seconds 60
```

The synthetic command sends valid OTLP Protobuf to the Collector. Its spans identify themselves as `synthetic-benchmark`. Use its results to compare pipeline capacity. Business ingestion measurements come from real checkout and the service SDK audit.

Use `--fault-schedule path.json` with the checkout generator to apply timed dependency failures or simulated latency. Each entry uses `atSeconds`, `durationSeconds` and fields accepted by `POST /api/demo/faults`. For example, `[{"atSeconds":10,"durationSeconds":15,"service":"payment-service","kind":"latency","latencyMs":500}]`.

## Cases A–G

| Case | Command and scope |
| --- | --- |
| A · Business ingestion | `pnpm benchmark:ingestion --rate 12 --warmup-seconds 30 --duration-seconds 3600 --target-spans-per-hour 1000000 --sampling-rate 1 --drain-seconds 150 --seed 42` |
| B · Kafka partitions | `pnpm benchmark:partitions --partitions 12 --consumers 2 --rate 250 --duration-seconds 60` |
| C · ClickHouse inserts | `pnpm benchmark:inserts --rows 10000 --batches 1,100,500,1000,5000,10000` |
| D · Analytical queries | `pnpm benchmark:queries --sizes 100000,1000000,5000000 --repeats 10` |
| E · Span loss | `pnpm benchmark:loss --duration-seconds 300 --sampling-rate 1 --drain-seconds 120` |
| F · Failure recovery | `pnpm benchmark:recovery --duration-seconds 180 --outage-seconds 15 --drain-seconds 120` from the audited chaos stack |
| G · Notification latency | `pnpm benchmark:alerts --error-rates 0.01,0.05,0.1,0.25,1 --trials 3 --rate 25` |

For A, first estimate spans per checkout in a short pilot with the same sampling settings and check the HTTP success distribution. Use the measured amplification to choose checkout rates for 100k, 250k, 500k, 1M, and 2M spans/hour targets. Higher rates can produce timeouts, skipped load slots, or inventory shortages. Retain actual request responses and completed spans. An hourly equivalent from a shorter run describes that run’s rate. Use the sustained 3,600-second run for the one-million-span target.

For B, use fresh Kafka volumes for each partition count. With the other stacks stopped, run `pnpm benchmark:partitions --matrix --rate 250 --duration-seconds 60` to compare partitions `1,4,8,12,24` and consumer counts `1,2,4,8`. The matrix creates one isolated Compose project per case and removes that run's temporary volumes afterward. For a single case set `TRACE_TOPIC_PARTITIONS` and `BENCHMARK_CONSUMERS` before starting Compose, then pass the same values to the command. The runner checks the topic and actual group assignments. Each partition is assigned to one member at a time, so members beyond the partition count remain idle. The raw Kafka group snapshots retain per-partition ownership, offsets, and lag.

The published sweep used one temporary cluster per partition count and scaled the consumer group between cases. Each case targeted 250 synthetic traces per second for 20 seconds, with eight spans per trace. The scheduler skipped 52 trace slots across the sweep. All 799,584 offered spans were persisted, with zero missing or unexpected IDs.

For C and D, each case creates a separate database on the configured ClickHouse server and drops that database on exit. Cases use synthetic rows with repeatable trace IDs, timings, parent links, and errors. The insert benchmark records synchronous insert latencies and table part sizes. D compares raw span request counts and latency percentiles with request facts and compares raw SLO facts with rollups. Add `10000000` to `--sizes` when capacity permits. Use `--clear-clickhouse-caches` only on the dedicated benchmark instance because it clears server-wide caches. It leaves operating-system caching in place.

For F, start the [chaos stack](CHAOS.md) with the audit override. The runner kills a consumer, stops one broker, and interrupts ClickHouse during traffic. It restores each target, samples Kafka lag, and reconciles the exact IDs after drain. Use scenario E, F, or G individually to isolate a failure.

For G, repeat the matrix at multiple checkout rates. Inject 503s directly on the gateway checkout route and retain the observed 5xx share. A low failure probability may never qualify. Trials correlate firing transitions in ClickHouse with webhook receipts and report onset to receipt, first qualifying evaluation to receipt, transition to send, and webhook delivery. Raw evidence includes SLO evaluation rows, query durations, sampled scheduling delay, and span-end-to-consumer-decode latency. For repeated fast-rule trials, start a clean stack with `SLO_RULES_FILE=./configs/slo-fast-benchmark.yaml`. It preserves the normal fast threshold and uses only the fast rule, so recovery is measurable within minutes. Use the default SLO file to measure the combined production-style policy.

The published [five-probability sweep](../benchmarks/results/alerts-2026-12-06T17-12-37-753Z-261546b649be2010.json) ran at 20 checkouts per second, with a 15-second warm-up, a 25-second fault, and a 75-second recovery interval. Full checkout unavailability was also measured at 10 and 15 requests per second. All six qualifying breaches produced firing and resolution receipts. The 1% injection produced 1.2% HTTP 5xx responses and stayed below the firing threshold.

## Evidence and interpretation

Each run writes one summary under `benchmarks/results` for the dashboard, plus a directory under `benchmarks/results/raw` for workload responses, samples, and case-specific evidence. `BENCHMARK_RESULTS_DIR` can redirect local output. The dashboard only mounts the default directory.

Published audit archives may include only CSV rows matching the run's trace ID prefix. Those rows retain all expected IDs used in reconciliation.

The loss check uses the set of sampled, completed span IDs recorded by the four business processes and the set of corresponding ClickHouse IDs. It separately reports missing and unexpected IDs and physical duplicate rows present at reconciliation. Background merges can remove physical duplicates before a sample. The drain is bounded by `--drain-seconds`. The run includes request completion, a stable audit observation, and the final storage read. The audit excludes warm-up spans through the separate run prefix. Kafka and SDK counters describe their respective stages and may include background traffic.

Peak CPU, memory, and lag are the largest sampled values. Counter resets, missing samples, and shortened runs limit what those values support. Inspect the raw records before using a result to make an acceptance claim.
