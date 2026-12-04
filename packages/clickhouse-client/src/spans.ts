import type { ClickHouseClient } from '@clickhouse/client';
import type { SpanRecord } from '@tracepulse/span-schema';

/**
 * Insert a batch of spans and resolve only once ClickHouse has written it.
 *
 * - async_insert=0: the INSERT returns after the data part is written, so a
 *   resolved promise is the durability point the consumer commits offsets on.
 * - insert_deduplicate=1 (+ the table's non_replicated_deduplication_window):
 *   re-sending the identical block after an ambiguous failure (e.g. a timeout
 *   after the server already wrote it) is dropped by the server.
 * - deduplicate_blocks_in_dependent_materialized_views=1: the same applies to
 *   the materialized views fed by this insert.
 */
export async function insertSpans(client: ClickHouseClient, spans: SpanRecord[]): Promise<void> {
  if (spans.length === 0) return;
  await client.insert({
    table: 'trace_spans',
    values: spans,
    format: 'JSONEachRow',
    clickhouse_settings: {
      async_insert: 0,
      insert_deduplicate: 1,
      deduplicate_blocks_in_dependent_materialized_views: 1,
      // Fail fast on schema drift instead of silently dropping fields.
      input_format_skip_unknown_fields: 0,
    },
  });
}

export async function ping(client: ClickHouseClient): Promise<boolean> {
  const result = await client.ping();
  return result.success;
}
