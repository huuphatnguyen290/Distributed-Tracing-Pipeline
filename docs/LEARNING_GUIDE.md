# Learn TracePulse from request to incident

Start with a successful checkout and open its trace in the dashboard. Follow the gateway’s client call to Order Service, then the inventory and payment calls. The smoke command prints a trace ID you can open at `http://localhost:8080/traces/<trace-id>`.

```mermaid
sequenceDiagram
  participant G as Gateway
  participant O as Order
  participant I as Inventory
  participant P as Payment
  G->>O: POST /orders with traceparent
  O->>I: Reserve with child context
  I-->>O: Reservation
  O->>P: Authorize with child context
  P-->>O: Authorization
  O-->>G: Completed checkout
```

## Application and instrumentation

| Concept | Where and how TracePulse uses it | Common mistake and trade-off | Interview question |
| --- | --- | --- | --- |
| 1. Node.js and asynchronous programming | The [service HTTP client](../packages/service-runtime/src/http-client.ts) awaits network calls with timeouts. The event loop can handle other requests while I/O is pending. | Unbounded concurrency increases memory and queueing. A bound can reject load during a spike but gives work a predictable limit. | How can a CPU-bound task stall an otherwise asynchronous service? |
| 2. Microservices | [Order Service](../apps/order-service/src/checkout.ts) coordinates independent inventory and payment services. | Moving a call across a process introduces partial failure and delivery semantics. Independent services trade extra coordination for isolated ownership. | How would you choose the checkout boundary? |
| 3. Distributed systems | Checkout can compensate a reserved item when payment fails. Each dependent action can time out independently. | A timeout leaves the remote result uncertain. Retrying requires stable intent and replay-safe APIs. | What if payment succeeds after Order Service times out? |
| 4. Logs, metrics, and traces | The [runtime](../packages/service-runtime/src/server.ts) emits logs and metrics, while the telemetry package attaches context. | Individual log events explain a request and aggregated metrics quantify a fleet. Per-request metric labels cause cardinality growth. | Which signal diagnoses a slowdown and which should page? |
| 5. Trace and span IDs | The [normalizer](../packages/span-schema/src/normalize.ts) preserves a 16-byte trace ID and 8-byte span ID. The identity pair makes span replay detectable. | Span IDs alone can collide across traces. Wider keys increase storage but preserve identity. | Why does ClickHouse group by both IDs? |
| 6. Parent and child spans | [Trace reconstruction](../packages/trace-reconstruction/src/reconstruct.ts) links each span to its parent and preserves missing-parent warnings. | Timestamp proximity cannot reliably establish causality. IDs survive skew but arrive out of order. | How can you render a trace before its root arrives? |
| 7. Context propagation | The gateway and downstream instrumentation use W3C context. [Baggage](../packages/telemetry/src/baggage.ts) carries a limited channel label. | Propagating sensitive or arbitrary baggage increases exposure. An allow-list trades flexibility for a smaller data surface. | Which headers carry trace identity and baggage? |
| 8. OpenTelemetry | The [SDK bootstrap](../packages/telemetry/src/sdk.ts) installs automatic HTTP spans and explicit business spans. | Starting instrumentation after loading a framework can miss hooks. Manual spans add detail at runtime and maintenance cost. | Why must the instrumentation module load before Fastify? |
| 9. OTLP | The [codec](../packages/span-schema/src/otlp.ts) decodes Protobuf from Kafka and preserves 64-bit timestamps. | JavaScript numbers round large nanosecond timestamps. Decimal text and bigint preserve precision with conversion overhead. | Why can epoch nanoseconds exceed safe integer precision? |

## Streaming and storage

| Concept | Where and how TracePulse uses it | Common mistake and trade-off | Interview question |
| --- | --- | --- | --- |
| 10. Apache Kafka | The [Collector](../infrastructure/otel-collector/config.yaml) writes a durable telemetry stream that workers can replay. | Treating a broker acknowledgment as an end-to-end commit ignores downstream work. Replication improves durability and costs storage and bandwidth. | What does an all-ISR acknowledgment establish? |
| 11. Kafka partitions | Trace IDs choose the partition, so records for a trace share a log. [Broker setup](../infrastructure/kafka/create-topics.sh) sets the partition count. | A skewed key can leave one partition overloaded. More partitions increase parallelism and metadata overhead. | Why can adding brokers alone leave a hot partition unchanged? |
| 12. Consumer groups | [Kafka ingestion](../apps/span-consumer/src/kafka.ts) assigns each partition to one worker in this group. | More workers than partitions leave idle members. Many workers also increase rebalance and connection overhead. | What happens when six consumers subscribe to four partitions? |
| 13. Kafka offsets | The [offset tracker](../apps/span-consumer/src/offset-tracker.ts) advances only over a contiguous durable prefix. | Committing the highest finished record can skip earlier work. Ordered commits preserve recovery while individual inserts can finish out of order. | How should a worker react when offsets 7 and 9 finish before 8? |
| 14. At-least-once delivery | [Span ingestion](../apps/span-consumer/src/processor.ts) can replay records after an ambiguous write or crash. | Assuming exactly-once based on producer acknowledgments hides duplicate rows. At-least-once favors recovery and requires replay-safe processing. | Which interval between insert and commit creates replay? |
| 15. Idempotency and deduplication | [Request facts](../infrastructure/clickhouse/migrations/0003_request_spans.sql) and queries identify requests by their span keys. | Physical merges are asynchronous. Exact distinct states cost more memory than approximate sketches and preserve SLO denominators. | Could a duplicate span exploit an aggregate that already counted it? |
| 16. Backpressure | The Collector memory limiter and [consumer processor](../apps/span-consumer/src/processor.ts) bound memory and pause intake. | Unbounded buffers trade immediate throughput for overload and crashes. Smaller queues surface upstream pressure sooner. | Which component should slow down during a database outage? |
| 17. Column-oriented stores | The [ClickHouse schema](../infrastructure/clickhouse/migrations/) organizes analytical columns for range queries and aggregations. | Using the analytical database as a row-by-row transaction store adds write and merge overhead. Batch sizes trade latency for throughput. | Why can a column scan be cheaper than reading whole rows? |
| 18. MergeTree | [Raw storage](../infrastructure/clickhouse/migrations/0001_trace_spans.sql) uses ordered daily partitions and `ReplacingMergeTree`. | A part merge does not immediately enforce uniqueness. A useful sort key helps dominant filters and may cost other access patterns. | Which predicates use the primary ordering versus a skip index? |
| 19. Materialized views | [Trace summaries](../infrastructure/clickhouse/migrations/0002_trace_summaries.sql) and [request rollups](../infrastructure/clickhouse/migrations/0004_request_rollup.sql) are fed from inserts. | Ordinary summing aggregates can inflate on replay. Exact set states are mergeable but consume storage and memory. | How would you backfill a new view without double-counting? |
| 20. Time-series analytics | [Analytics](../packages/clickhouse-client/src/analytics/) uses bounded ranges and puts events into time buckets. | Mixing event time with ingestion time blurs late arrivals. Smaller buckets improve resolution and increase query work. | How would you account for telemetry received after a dashboard window closed? |
| 21. Latency percentiles | [RED analytics](../packages/clickhouse-client/src/analytics/red.ts) measures tail latency from distinct request rows. | Averaging per-instance p99 values does not recover a fleet p99. Merging raw samples or compatible distributions costs resources but gives valid quantiles. | Why can p99 increase while mean latency decreases? |
| 22. RED metrics | [Service routes](../apps/observability-api/src/routes/services.ts) expose request rate, errors, and duration. | Counting internal spans as requests inflates traffic. Server spans measure each inbound boundary while client spans explain dependencies. | When is a gateway request a different denominator from a payment request? |

## Reliability and measurement

| Concept | Where and how TracePulse uses it | Common mistake and trade-off | Interview question |
| --- | --- | --- | --- |
| 23. SLIs, SLOs, and SLAs | [SLO policy](../configs/slo-rules.yaml) defines objectives over measured service indicators. An SLA is an external commitment and may carry consequences. | Defining a target without an eligible population creates ambiguous measurements. A consistent rule can omit some user experiences. | How would you turn checkout success into a user-facing SLI? |
| 24. Error budgets | The [calculator](../packages/slo-calculator/src/math.ts) derives allowed and used failures from the target. | Applying a budget to all spans instead of eligible requests hides actual reliability. A strict target makes fewer errors affordable. | How many bad requests fit into a 99.9% objective over 100,000 requests? |
| 25. Burn rates | The calculator divides observed error rate by allowed error rate. | Burn rate is a ratio and can exceed 1 by a large amount. Low-traffic measurements require care because one failure can create a spike. | What does 20× burn mean for a 99.9% objective? |
| 26. Sliding windows | [SLO queries](../packages/clickhouse-client/src/analytics/slo.ts) calculate recent request facts and merge long-window states. | A stale zero can look healthy. Raw windows offer precision and rollups save work with bucket rounding. | Why measure freshness independently of the SLI? |
| 27. Multi-window alerts | [Alert rules](../packages/alert-rules/src/rules.ts) require elevated short and long burn rates together. | A long window alone can keep paging after traffic heals. Combining windows reduces noise and has a deliberate detection delay. | Which window should catch a short outage first? |
| 28. Incident management | [Incident transitions](../packages/alert-rules/src/incidents.ts) deduplicate repeated evaluations and track acknowledgement and recovery. | Sending directly during every evaluation floods responders. Persisting transitions and retrying delivery introduces eventual consistency. | How can an at-least-once notifier avoid duplicate incident creation? |
| 29. Chaos engineering | [Scenarios](CHAOS.md) apply known failures while the pipeline is observed. | Stopping a component without a baseline or a recovery check gives little evidence. Isolated experiments trade fidelity for bounded effects. | How would you prove that committed offsets held during an outage? |
| 30. Performance benchmarking | [Benchmark tooling](BENCHMARKS.md) records workload shape, raw observations, and exact audited IDs. | Scaling a short run to an hourly rate cannot prove it endured an hour. Longer runs expose accumulation and recovery at greater runtime and storage cost. | Which measurements distinguish queue buildup from dropped spans? |
