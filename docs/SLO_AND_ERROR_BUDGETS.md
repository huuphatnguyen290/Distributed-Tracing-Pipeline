# SLOs and error budgets

The checkout availability SLI uses only the gateway's inbound `/api/checkout` span. For a service-level SLI the denominator is the inbound SERVER span count for that service and route. HTTP 5xx and spans with an error and no HTTP response are bad availability events. An expected 4xx business response is eligible and good for availability. Latency SLOs independently compare duration with their threshold.

Given 50 bad requests among 10,000 eligible requests, availability is 99.5%. A 99.9% objective permits 10 bad requests over a period with 10,000 requests. A 0.5% error rate consumes the error budget at 5× its sustainable rate. For a period with no eligible requests, availability and burn rate are unknown. The API also exposes telemetry staleness and partial period coverage.

The short fast-rule window uses exact event time bounds. Longer windows can merge ten-second exact identity sets and include a partially overlapping boundary bucket. Event time controls window membership. The freshness signal uses ingestion time. Inspect `configs/slo-rules.yaml` for the checkout and per-service definitions, traffic floors, thresholds, and recovery settings.

```mermaid
flowchart LR
  Facts[Deduplicated request facts] --> SLI[Windowed SLI and freshness]
  SLI --> Rules[Fast and multi-window rules]
  Rules --> State[Persistent incident transitions]
  State --> Kafka[Alert topic]
  Kafka --> Delivery[Notification worker]
  Delivery --> Receipt[Webhook receipt timestamp]
```

The fast rule evaluates every five seconds and requires two consecutive qualifying evaluations with at least 50 eligible requests in the 30-second window. Multi-window rules compare the short and long burn rates so teams can catch both sudden failure and slower budget exhaustion. The state machine keeps an active incident open during missing telemetry and requires sustained recovery before resolving it.

The alert benchmark uses the first qualifying evaluation for the threshold-to-receipt measurement. It also measures wall-clock failure onset separately. The latter includes the time needed for telemetry to arrive and the rolling window to qualify.
