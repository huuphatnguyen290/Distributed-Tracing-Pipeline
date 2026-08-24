-- Raw span storage. One row per span delivery; logical identity is
-- (trace_id, span_id).
--
-- ReplacingMergeTree collapses duplicate deliveries during background merges.
-- Duplicates of a span carry identical sort-key values (service, start time,
-- ids) and land in the same daily partition, so they do get merged eventually,
-- but merges are asynchronous: every analytical query must still deduplicate
-- on (trace_id, span_id) itself (uniqExact / LIMIT 1 BY).
--
-- non_replicated_deduplication_window additionally drops a retried insert of
-- an identical block (same rows, same order), which is what the consumer
-- produces when it retries a failed batch.
CREATE TABLE IF NOT EXISTS trace_spans
(
    trace_id               String CODEC(ZSTD(1)),
    span_id                String CODEC(ZSTD(1)),
    parent_span_id         String CODEC(ZSTD(1)),
    trace_state            String CODEC(ZSTD(1)),

    service_name           LowCardinality(String),
    service_version        LowCardinality(String),
    deployment_environment LowCardinality(String),
    service_instance_id    String CODEC(ZSTD(1)),
    scope_name             LowCardinality(String),
    scope_version          LowCardinality(String),

    span_name              LowCardinality(String),
    span_kind              LowCardinality(String),

    start_time             DateTime64(9, 'UTC') CODEC(Delta(8), ZSTD(1)),
    end_time               DateTime64(9, 'UTC') CODEC(Delta(8), ZSTD(1)),
    duration_ns            UInt64 CODEC(T64, ZSTD(1)),

    status_code            LowCardinality(String),
    status_message         String CODEC(ZSTD(1)),

    http_method            LowCardinality(String),
    http_route             LowCardinality(String),
    http_status_code       UInt16,
    error_type             LowCardinality(String),
    peer_service           LowCardinality(String),

    attributes             Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    resource_attributes    Map(LowCardinality(String), String) CODEC(ZSTD(1)),

    event_times            Array(DateTime64(9, 'UTC')) CODEC(ZSTD(1)),
    event_names            Array(LowCardinality(String)),
    event_attributes       Array(Map(LowCardinality(String), String)) CODEC(ZSTD(1)),

    link_trace_ids         Array(String) CODEC(ZSTD(1)),
    link_span_ids          Array(String) CODEC(ZSTD(1)),
    link_attributes        Array(Map(LowCardinality(String), String)) CODEC(ZSTD(1)),

    ingested_at            DateTime64(3, 'UTC') CODEC(Delta(8), ZSTD(1)),

    INDEX idx_trace_id trace_id TYPE bloom_filter(0.001) GRANULARITY 1,
    INDEX idx_duration duration_ns TYPE minmax GRANULARITY 1,
    INDEX idx_status status_code TYPE set(3) GRANULARITY 1,
    INDEX idx_http_status http_status_code TYPE minmax GRANULARITY 1
)
ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toDate(start_time)
ORDER BY (service_name, start_time, trace_id, span_id)
TTL toDateTime(start_time) + INTERVAL ${RAW_SPAN_TTL_DAYS:-7} DAY
SETTINGS non_replicated_deduplication_window = 1000, index_granularity = 8192;
