-- Request-boundary facts: exactly the inbound SERVER spans, one per request a
-- service handled. INTERNAL and CLIENT spans never appear here, so RED metrics
-- and SLIs cannot count a request more than once per service.
--
-- Event time is end_time: a request contributes to a window when it completes,
-- which is when its outcome is known.
--
-- SLI policy (see docs/SLO_AND_ERROR_BUDGETS.md):
--   eligible: every SERVER span (health/ready/metrics routes are not traced)
--   bad:      HTTP 5xx, or no HTTP status at all with span status ERROR
--             (the server failed before writing a response)
--   good:     everything else, including 4xx business outcomes
CREATE TABLE IF NOT EXISTS request_spans
(
    service_name     LowCardinality(String),
    http_route       LowCardinality(String),
    http_method      LowCardinality(String),
    end_time         DateTime64(9, 'UTC') CODEC(Delta(8), ZSTD(1)),
    start_time       DateTime64(9, 'UTC') CODEC(Delta(8), ZSTD(1)),
    duration_ns      UInt64 CODEC(T64, ZSTD(1)),
    http_status_code UInt16,
    status_code      LowCardinality(String),
    error_type       LowCardinality(String),
    is_bad           UInt8,
    is_root          UInt8,
    client_channel   LowCardinality(String),
    trace_id         String CODEC(ZSTD(1)),
    span_id          String CODEC(ZSTD(1)),
    span_key         UInt64,
    ingested_at      DateTime64(3, 'UTC') CODEC(Delta(8), ZSTD(1))
)
ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toDate(end_time)
ORDER BY (service_name, end_time, trace_id, span_id)
TTL toDateTime(end_time) + INTERVAL ${REQUEST_FACT_TTL_DAYS:-30} DAY
SETTINGS non_replicated_deduplication_window = 1000;

CREATE MATERIALIZED VIEW IF NOT EXISTS request_spans_mv TO request_spans AS
SELECT
    service_name,
    http_route,
    http_method,
    end_time,
    start_time,
    duration_ns,
    http_status_code,
    status_code,
    error_type,
    toUInt8(http_status_code >= 500 OR (http_status_code = 0 AND status_code = 'ERROR')) AS is_bad,
    toUInt8(parent_span_id = '') AS is_root,
    attributes['client.channel'] AS client_channel,
    trace_id,
    span_id,
    sipHash64(trace_id, span_id) AS span_key,
    ingested_at
FROM trace_spans
WHERE span_kind = 'SERVER';
