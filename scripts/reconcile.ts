import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { ClickHouseClient } from '@tracepulse/clickhouse-client';

interface StoredId {
  id: string;
  copies: number;
}

export function reconcile(expected: Iterable<string>, persisted: Iterable<StoredId>) {
  const missing = new Set(expected);
  const expectedUnique = missing.size;
  const unexpected: string[] = [];
  let persistedUnique = 0;
  let duplicateRows = 0;
  // The storage query yields one row per ID, including a count of physical rows.
  for (const { id, copies } of persisted) {
    if (!missing.delete(id)) unexpected.push(id);
    duplicateRows += copies - 1;
    persistedUnique++;
  }
  return { expectedUnique, persistedUnique, missing: [...missing], unexpected, duplicateRows };
}

export async function readAudit(files: string[], prefix: string): Promise<Set<string>> {
  const expected = new Set<string>();
  for (const file of files) {
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.startsWith(prefix)) continue;
      const [trace, span, service] = line.split(',');
      if (
        !trace ||
        !span ||
        !service ||
        !/^[a-f0-9]{32}$/.test(trace) ||
        !/^[a-f0-9]{16}$/.test(span)
      )
        throw new Error(`invalid benchmark audit line in ${file}: ${line}`);
      expected.add(`${trace},${span}`);
    }
  }
  return expected;
}

export async function storedIds(
  client: ClickHouseClient,
  prefix: string,
  startedAt: string,
): Promise<StoredId[]> {
  const result = await client.query({
    query: `
      SELECT concat(trace_id, ',', span_id) AS id, count() AS copies
      FROM trace_spans
      WHERE start_time >= parseDateTime64BestEffort({start:String}, 3) - INTERVAL 1 MINUTE
        AND startsWith(trace_id, {prefix:String})
      GROUP BY trace_id, span_id
    `,
    query_params: { prefix, start: startedAt },
    format: 'JSONEachRow',
    clickhouse_settings: { output_format_json_quote_64bit_integers: 0 },
  });
  return result.json<StoredId>();
}
