-- 10-second pre-aggregation of request facts for SLO windows of 5 minutes and
-- longer (the 30-second fast-burn window reads request_spans directly).
--
-- Duplicate safety: counts are uniqExact states over span_key, a hash of
-- (trace_id, span_id). Merging the state of a duplicate delivery adds an
-- element already in the set, so request and error counts stay exact even
-- though the materialized view fires once per insert, duplicates included.
-- A plain count()/sum() rollup would be permanently inflated instead, and
-- ReplacingMergeTree on the source table would not repair it.
--
-- Latency is kept as exact per-bucket counts against fixed thresholds so
-- latency SLOs stay duplicate-safe too; percentiles come from request_spans.
CREATE TABLE IF NOT EXISTS request_rollup_10s
(
    bucket        DateTime('UTC'),
    service_name  LowCardinality(String),
    http_route    LowCardinality(String),
    requests      AggregateFunction(uniqExact, UInt64),
    bad_requests  AggregateFunction(uniqExactIf, UInt64, UInt8),
    over_100ms    AggregateFunction(uniqExactIf, UInt64, UInt8),
    over_300ms    AggregateFunction(uniqExactIf, UInt64, UInt8),
    over_1000ms   AggregateFunction(uniqExactIf, UInt64, UInt8),
    max_end_time  SimpleAggregateFunction(max, DateTime64(9, 'UTC'))
)
ENGINE = AggregatingMergeTree
PARTITION BY toDate(bucket)
ORDER BY (service_name, http_route, bucket)
TTL bucket + INTERVAL ${ROLLUP_TTL_DAYS:-30} DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS request_rollup_10s_mv TO request_rollup_10s AS
SELECT
    toStartOfInterval(end_time, INTERVAL 10 SECOND) AS bucket,
    service_name,
    http_route,
    uniqExactState(span_key)                                      AS requests,
    uniqExactIfState(span_key, is_bad)                            AS bad_requests,
    uniqExactIfState(span_key, toUInt8(duration_ns > 100000000))  AS over_100ms,
    uniqExactIfState(span_key, toUInt8(duration_ns > 300000000))  AS over_300ms,
    uniqExactIfState(span_key, toUInt8(duration_ns > 1000000000)) AS over_1000ms,
    max(end_time)                                                 AS max_end_time
FROM request_spans
GROUP BY bucket, service_name, http_route;
