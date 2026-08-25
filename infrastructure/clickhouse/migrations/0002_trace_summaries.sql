-- One row per trace, maintained incrementally from trace_spans.
--
-- Keyed by trace_id so a trace lookup is a primary-key read; the summary's
-- start/end bounds then let the span query prune trace_spans partitions.
-- Counts are uniqExact states over span_id, so a duplicate span delivery (or
-- the MV firing twice for one span) cannot inflate them.
CREATE TABLE IF NOT EXISTS trace_summaries
(
    trace_id         String,
    start_time       SimpleAggregateFunction(min, DateTime64(9, 'UTC')),
    end_time         SimpleAggregateFunction(max, DateTime64(9, 'UTC')),
    services         SimpleAggregateFunction(groupUniqArrayArray, Array(String)),
    span_ids         AggregateFunction(uniqExact, String),
    error_span_ids   AggregateFunction(uniqExactIf, String, UInt8),
    root_service     SimpleAggregateFunction(max, String),
    root_name        SimpleAggregateFunction(max, String),
    root_status      SimpleAggregateFunction(max, String),
    root_http_status SimpleAggregateFunction(max, UInt16),
    root_duration_ns SimpleAggregateFunction(max, UInt64),
    has_root         SimpleAggregateFunction(max, UInt8),
    last_ingested_at SimpleAggregateFunction(max, DateTime64(3, 'UTC'))
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(start_time)
ORDER BY trace_id
TTL toDateTime(start_time) + INTERVAL ${RAW_SPAN_TTL_DAYS:-7} DAY;

-- Root fields use max(): batches without the root span contribute '' (the
-- empty string sorts lowest), so a later merge never overwrites a real value.
CREATE MATERIALIZED VIEW IF NOT EXISTS trace_summaries_mv TO trace_summaries AS
SELECT
    trace_id,
    min(start_time)                                      AS start_time,
    max(end_time)                                        AS end_time,
    groupUniqArray(toString(service_name))               AS services,
    uniqExactState(span_id)                              AS span_ids,
    uniqExactIfState(span_id, toUInt8(status_code = 'ERROR')) AS error_span_ids,
    maxIf(toString(service_name), parent_span_id = '')           AS root_service,
    maxIf(toString(span_name), parent_span_id = '')              AS root_name,
    maxIf(toString(status_code), parent_span_id = '')            AS root_status,
    maxIf(http_status_code, parent_span_id = '')         AS root_http_status,
    maxIf(duration_ns, parent_span_id = '')              AS root_duration_ns,
    max(toUInt8(parent_span_id = ''))                    AS has_root,
    max(ingested_at)                                     AS last_ingested_at
FROM trace_spans
GROUP BY trace_id;
