# Kafka pipeline and offsets

```mermaid
flowchart LR
  SDK[Sampled service spans] --> OTLP[OTLP HTTP receiver]
  OTLP --> Memory[Memory limiter and short batch]
  Memory --> Queue[File-backed exporter queue]
  Queue --> Key[Split and key by trace ID]
  Key --> P0[Partition 0]
  Key --> P1[Partition 1]
  Key --> P2[Partition 2]
  P0 & P1 --> C0[Consumer A]
  P2 --> C1[Consumer B]
  C0 & C1 --> DB[(ClickHouse)]
```

Kafka partitions provide parallelism and ordering within a partition. Partition ownership belongs to consumer-group members. Multiple Kafka records can carry the same trace ID because different processes export independently. The partition key groups them together, while span timestamps and parent IDs drive reconstruction after storage.

```mermaid
flowchart TD
  Read[Read a Kafka record] --> Decode{Decode and validate}
  Decode -->|Valid spans| Write[Synchronous batch insert]
  Decode -->|Rejected data| DLQ[Durable dead-letter write]
  Write -->|Acknowledged| Mark[Mark record handled]
  DLQ -->|Acknowledged| Mark
  Mark --> Offset[Advance contiguous completed offset]
  Write -->|Transient failure| Retry[Pause or retry with backoff]
  Retry --> Write
```

An offset is committed only as far as the contiguous processed prefix of its partition. A later insert may finish first without advancing past an earlier unresolved offset. Retries can replay data if a consumer dies after ClickHouse acknowledges but before Kafka accepts the offset. Query-level deduplication protects counts during that interval.

```mermaid
flowchart LR
  Loss[ClickHouse unavailable] --> Lag[Offsets stay behind and Kafka retains the backlog]
  Lag --> Restore[ClickHouse returns]
  Restore --> Replay[Consumers resume inserts and replay uncommitted records]
  Replay --> Catchup[Offsets advance and telemetry becomes fresh]
```

The three-broker profile uses a static KRaft quorum. A single broker can be lost while the remaining two meet quorum and topic minimum ISR. If the minimum ISR cannot be met, writes back up into the Collector’s bounded queue. If storage remains unavailable longer than the Kafka retention boundary, the experiment can lose data. Test with the [chaos and recovery scripts](CHAOS.md).
