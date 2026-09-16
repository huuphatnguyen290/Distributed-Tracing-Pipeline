# Local chaos scenarios

Run the replicated chaos environment in its own Compose project. When a scenario kills a worker, the script temporarily disables restart for that container and restores its original policy as part of recovery. Workers keep their normal restart policy during ordinary operation.

```bash
docker compose -f docker-compose.yml -f docker-compose.benchmark.yml -f docker-compose.chaos.yml -f docker-compose.audit.yml up --build --wait
pnpm build
pnpm chaos --scenario A --rate 15 --latency-ms 500 --duration-seconds 45
```

The script drives baseline, fault, and recovery traffic. It stores HTTP responses, trace search and dependency samples, SLO state, and pipeline metrics. Container faults use Compose’s local project and restore only the container they changed. If the runner is forcibly terminated after a container stops, use the same file list with `start` to restore it. The dashboard’s demo controls handle service faults and bounded traffic spikes. Container control stays in the CLI.

| Scenario | Run and inspect |
| --- | --- |
| A · Payment latency | Run with `--latency-ms 500` and `1000`. Compare checkout p95 and Payment spans in the waterfall. Watch the checkout latency SLO. |
| B · Payment 5xx | Repeat `--scenario B --error-rate 0.01`, then use `0.05`, `0.10`, `0.25`, and `0.50`. Compare measured checkout failures and burn rate. |
| C · Inventory timeout | Run `--scenario C`. Find the inventory client call and error path in the trace. Compare responses before and after. |
| D · Service failure | Run `--scenario D` to stop Order Service. Observe gateway failures, dependency errors, availability, and local alert receipts. |
| E · Broker failure | Run `--scenario E` to remove the first broker. The remaining two brokers can retain quorum and meet min ISR. Inspect Kafka lag and collector export behavior. |
| F · Consumer crash | Run `--scenario F` to kill one consumer. Check reassignment, backlog drain, and duplicate-safe counts after restart. |
| G · ClickHouse failure | Run `--scenario G --duration-seconds 75` to see telemetry freshness become stale when the configured interval is exceeded. Inspect lag, commit behavior, and recovery. |
| H · Traffic spike | Run `--scenario H --rate 10 --peak-rate 100`. Inspect queue depth, lag, throughput, and query timing in the recorded samples. |

Use the recovery benchmark to verify the exact missing-ID count across infrastructure failures. Use the alert benchmark to measure notification timing. Finish the experiment with the same Compose file list and `down`.
