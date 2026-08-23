#!/bin/bash
# Idempotently create the pipeline topics. Settings come from the environment
# so the same script serves the 1-broker dev stack and the 3-broker benchmark.
set -euo pipefail

BOOTSTRAP="${KAFKA_BOOTSTRAP:-kafka:9092}"
RF="${TOPIC_REPLICATION_FACTOR:-1}"
MIN_ISR="${TOPIC_MIN_ISR:-1}"
TRACE_PARTITIONS="${TRACE_TOPIC_PARTITIONS:-6}"
# Raw telemetry is a buffer, not the system of record: keep it long enough to
# ride out a ClickHouse outage, bounded per partition so disks cannot fill.
TRACE_RETENTION_MS="${TRACE_TOPIC_RETENTION_MS:-86400000}"
TRACE_RETENTION_BYTES="${TRACE_TOPIC_RETENTION_BYTES:-2147483648}"
KT=/opt/kafka/bin/kafka-topics.sh

until $KT --bootstrap-server "$BOOTSTRAP" --list >/dev/null 2>&1; do
  echo "waiting for kafka at $BOOTSTRAP"
  sleep 2
done

create() {
  local name=$1 partitions=$2
  shift 2
  $KT --bootstrap-server "$BOOTSTRAP" --create --if-not-exists \
    --topic "$name" --partitions "$partitions" --replication-factor "$RF" \
    --config min.insync.replicas="$MIN_ISR" "$@"
}

create telemetry.traces.raw "$TRACE_PARTITIONS" \
  --config retention.ms="$TRACE_RETENTION_MS" \
  --config retention.bytes="$TRACE_RETENTION_BYTES" \
  --config compression.type=producer \
  --config max.message.bytes=4194304
create telemetry.traces.dlq 3 --config retention.ms=1209600000
create observability.alerts 3 --config retention.ms=604800000

$KT --bootstrap-server "$BOOTSTRAP" --describe --topic telemetry.traces.raw | head -1
echo "topics ready"
