# TracePulse

TracePulse follows checkout requests across four Node.js microservices. It stores distributed traces, calculates service-level objectives (SLOs) in ClickHouse, and delivers incident notifications when measured availability or latency breaches the configured rules.

```mermaid
flowchart LR
  Client --> Gateway[API gateway]
  Gateway --> Order[Order service]
  Order --> Inventory[Inventory service]
  Order --> Payment[Payment service]
  Gateway & Order & Inventory & Payment --> Collector[OpenTelemetry Collector]
  Collector --> Kafka[Kafka trace topic]
  Kafka --> Workers[Span consumers]
  Workers --> CH[(ClickHouse)]
  CH --> API[Observability API]
  API --> UI[React dashboard]
  CH --> SLO[SLO evaluator]
  SLO --> Alerts[Kafka alerts topic]
  Alerts --> Delivery[Alert service]
  Delivery --> Webhook[Local webhook receiver]
```

## Run locally

Use Docker with Linux containers and Compose 2.24 or newer. Host commands also use Node.js 26 and pnpm 12.26.0.

```bash
docker compose up --build --wait
pnpm install --frozen-lockfile
pnpm build
pnpm test:smoke
```

| Interface | Local address |
| --- | --- |
| TracePulse dashboard | [localhost:8080](http://localhost:8080) |
| Gateway | [localhost:3000](http://localhost:3000/health) |
| Observability API and OpenAPI docs | [localhost:4000/docs](http://localhost:4000/docs) |
| Collector metrics | [localhost:8888/metrics](http://localhost:8888/metrics) |
| Local alert receipts | [localhost:4900/receipts](http://localhost:4900/receipts) |

Send a checkout and open **Traces** in the dashboard. The trace detail page shows downstream calls, span timing, the critical path, and errors.

```bash
curl -fsS http://localhost:3000/api/checkout \
  -H 'Content-Type: application/json' \
  -d '{"customerId":"cus_demo1","items":[{"sku":"SKU-KEYBOARD-01","quantity":1}],"currency":"USD","paymentToken":"tok_visa"}'
curl -fsS 'http://localhost:4000/api/traces?limit=5'
```

![TracePulse waterfall showing 31 recorded spans across four services](docs/screenshots/trace-waterfall.png)

The trace came from the end-to-end smoke test. Its root warning identifies the upstream parent supplied by the test client.

![TracePulse overview showing real requests, latency, and ingestion rates](docs/screenshots/overview.png)

The overview shows live checkout traffic. The error spike at the left of the window came from an intentional alert test.

The optional monitoring profile starts [Prometheus](http://localhost:9090/targets) and [Grafana](http://localhost:3005) with the Prometheus data source configured. Grafana defaults to user `admin` and password `tracepulse-local`.

```bash
docker compose --profile monitoring up -d
docker compose --profile monitoring down
```

The default stack binds published ports to loopback and enables demo controls. Keep it local. Set `DEMO_CONTROLS_ENABLED=false` for a shared environment and configure `API_TOKEN`, `ADMIN_TOKEN`, and database credentials before changing how services are exposed.

## Storage, reliability, and alerting

The Collector keys OTLP Protobuf Kafka records by trace ID and requests acknowledgments from every in-sync replica. The benchmark profile uses three KRaft brokers, three replicas per topic, and a minimum of two in-sync replicas. Consumers acknowledge offsets after a synchronous ClickHouse insert or durable dead-letter handoff. An interruption between insert and offset commit can replay spans.

ClickHouse stores raw spans in a `ReplacingMergeTree` and derives request facts from inbound SERVER spans. Request counts and rollups count exact span identities, so a replay can leave extra physical rows without increasing the service’s request count. Short SLO windows use raw request facts. Long windows use ten-second aggregate states with a bucket-boundary approximation.

Availability is the share of eligible requests that avoid a server error. For a 99.9% objective, the error budget is 0.1% of eligible requests. A 2% error rate consumes it at 20× the sustainable rate. The engine combines a fast rule with multi-window rules, persists incident transitions, and publishes notification events to Kafka. The alert worker retries delivery, and the webhook receiver timestamps arrival independently.

The queues, retention, retry budgets, and in-memory checkout fixtures all have limits. Kafka replication covers a broker failure within the configured quorum. ClickHouse is single-node in the local stacks. An external caller’s W3C context may reference a parent span held outside the system. Missing or stale telemetry is surfaced separately from measured availability.

## Tests and measured results

```bash
pnpm lint
pnpm test:unit
pnpm test:integration
```

The Docker-backed integration suite exercises Kafka ingestion, ClickHouse queries, and deduplication. The end-to-end CI job verifies context propagation across all four services, captures a live waterfall screenshot, and checks webhook delivery and recovery with the fast SLO rule. Successful workflow runs attach the screenshot as an artifact.

The acceptance targets are one million unique spans during an hour of real checkout traffic, zero missing audited span IDs within the run and drain window, and webhook receipt within 30 seconds of a qualifying availability breach. The replicated local verification uses three brokers, 12 trace partitions, and two consumers.

| Run | Observed result |
| --- | --- |
| 15-second checkout pilot | 8,367 unique spans persisted, with zero missing and zero unexpected IDs after drain. |
| [One-hour checkout benchmark](benchmarks/results/ingestion-2026-12-06T15-36-41-730Z-18dd4836c84ecb60.json) | 1,338,359 unique spans persisted from 43,200 checkout requests. All audited IDs matched within 11.5 seconds of drain. |
| Four 25-second checkout rate trials | About 103,000, 254,000, 504,000, and 2.01 million spans per hour at the measured rates. All audited IDs matched in each trial. |
| Kafka partition sweep | All 20 combinations of five partition counts and four consumer counts reconciled exactly. The trials persisted 799,584 synthetic spans in total, with peak sampled group lag from 84 to 302 records across the cases. |
| ClickHouse inserts | In the 10,000-row test, individual inserts averaged about 57 rows/s. Batches of 1,000 averaged about 29,182 rows/s with a 46.2 ms p95 insert call. |
| ClickHouse queries | Across the 100,000-span and 1,000,000-span datasets, the slowest warm-query p95 was 741.3 ms. At [five million spans](benchmarks/results/queries-2026-12-06T16-42-40-847Z-596320ec4036a20d.json), error trace search had a warm p95 of 6.11 seconds and trace lookup had a warm p95 of 30.4 ms. |
| 35-second audited span loss test | 10,845 unique spans persisted, with zero missing and zero unexpected IDs. |
| Two-minute failure and recovery run | 37,177 unique spans persisted with zero missing IDs after a worker crash, a broker outage, and a ClickHouse interruption. Peak sampled lag was 2,431 records. |
| Checkout availability breach | Six qualifying trials delivered webhooks 5.085–5.168 seconds after the first qualifying evaluation and 7.022–15.450 seconds after fault onset. All six delivered a resolution. The 1% injection did not qualify. |

The dashboard reads the summaries in [benchmarks/results](benchmarks/results/). Each published result has a matching `raw/<run>/evidence.tar.gz` containing its requests, samples, and other measurements. The pilot and 25-second trials describe rates over their own load windows.

The passing one-hour run used 12 checkout requests per second, 100% sampling, a 30-second warm-up, and a 150-second drain limit. Peak sampled Kafka group lag was 241 records. The initial run had approximately 16 minutes of stack unavailability, and both span consumers stayed stopped after the brokers returned. That run persisted 299,008 of 968,748 audited IDs. Its evidence is retained. The chaos runner now disables automatic restart only while it intentionally kills a selected worker.

- [Benchmark and load-test commands](docs/BENCHMARKS.md)
- [Chaos scenarios A–H](docs/CHAOS.md)
- [Kafka pipeline and offset management](docs/KAFKA_PIPELINE.md)
- [SLOs and error budgets](docs/SLO_AND_ERROR_BUDGETS.md)
- [Technical learning guide](docs/LEARNING_GUIDE.md)
