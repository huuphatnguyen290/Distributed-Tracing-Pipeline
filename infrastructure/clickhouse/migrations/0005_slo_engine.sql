-- SLO engine state. ClickHouse is the system of record for evaluations and
-- incident history; Kafka (observability.alerts) carries notifications to the
-- alert service.

-- One row per SLO, window and evaluation: burn-rate history for the dashboard
-- and an audit trail of what the engine saw when it decided to page.
CREATE TABLE IF NOT EXISTS slo_evaluations
(
    evaluated_at       DateTime64(3, 'UTC'),
    slo_name           LowCardinality(String),
    window_seconds     UInt32,
    source             LowCardinality(String),
    state              LowCardinality(String),
    eligible           UInt64,
    bad                UInt64,
    availability       Nullable(Float64),
    burn_rate          Nullable(Float64),
    staleness_seconds  Nullable(Float64),
    query_ms           Float32
)
ENGINE = MergeTree
PARTITION BY toDate(evaluated_at)
ORDER BY (slo_name, window_seconds, evaluated_at)
TTL toDateTime(evaluated_at) + INTERVAL ${SLO_EVALUATION_TTL_DAYS:-7} DAY;

-- Latest snapshot of each incident; every transition writes a new version.
CREATE TABLE IF NOT EXISTS incidents
(
    incident_id          String,
    alert_key            LowCardinality(String),
    slo_name             LowCardinality(String),
    service_name         LowCardinality(String),
    kind                 LowCardinality(String),
    severity             LowCardinality(String),
    status               LowCardinality(String),
    condition_started_at DateTime64(3, 'UTC'),
    created_at           DateTime64(3, 'UTC'),
    acknowledged_at      Nullable(DateTime64(3, 'UTC')),
    acknowledged_by      String,
    resolved_at          Nullable(DateTime64(3, 'UTC')),
    peak_burn_rate       Float64,
    summary              String,
    updated_at           DateTime64(3, 'UTC')
)
ENGINE = ReplacingMergeTree(updated_at)
ORDER BY incident_id;

-- Append-only transition log. event_id is stable per transition, so writing
-- the same event twice (retry, restart) collapses to one logical row.
CREATE TABLE IF NOT EXISTS incident_events
(
    event_id      String,
    incident_id   String,
    alert_key     LowCardinality(String),
    type          LowCardinality(String),
    severity      LowCardinality(String),
    notify        UInt8,
    at            DateTime64(3, 'UTC'),
    payload       String,
    published_at  Nullable(DateTime64(3, 'UTC')),
    version       DateTime64(3, 'UTC')
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(at)
ORDER BY (alert_key, event_id);

-- Persisted alert state machines so a restarted engine continues where it
-- stopped instead of re-paging or forgetting an open incident.
CREATE TABLE IF NOT EXISTS alert_states
(
    alert_key  String,
    state      String,
    updated_at DateTime64(3, 'UTC')
)
ENGINE = ReplacingMergeTree(updated_at)
ORDER BY alert_key;

-- Delivery attempts recorded by the alert service.
CREATE TABLE IF NOT EXISTS notification_deliveries
(
    event_id      String,
    incident_id   String,
    channel       LowCardinality(String),
    attempt       UInt16,
    outcome       LowCardinality(String),
    error         String,
    attempted_at  DateTime64(3, 'UTC'),
    latency_ms    Float32
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(attempted_at)
ORDER BY (incident_id, event_id, channel, attempted_at)
TTL toDateTime(attempted_at) + INTERVAL 90 DAY;
