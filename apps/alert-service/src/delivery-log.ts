import type { ClickHouseClient } from '@tracepulse/clickhouse-client';
import type { DeliveryAttempt, DeliveryLog } from './dispatcher.js';

const ts = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '');

/** Delivery attempts in ClickHouse `notification_deliveries`; also the dedup record for redeliveries. */
export class ClickHouseDeliveryLog implements DeliveryLog {
  constructor(private readonly client: ClickHouseClient) {}

  async delivered(eventId: string, channel: string): Promise<boolean> {
    const rows = await this.client
      .query({
        query: `SELECT count() AS n FROM notification_deliveries
                WHERE event_id = {eventId:String} AND channel = {channel:String} AND outcome = 'delivered'`,
        query_params: { eventId, channel },
        format: 'JSONEachRow',
      })
      .then((r) => r.json<{ n: string }>());
    return Number(rows[0]?.n ?? 0) > 0;
  }

  async record(a: DeliveryAttempt): Promise<void> {
    await this.client.insert({
      table: 'notification_deliveries',
      values: [
        {
          event_id: a.eventId,
          incident_id: a.incidentId,
          channel: a.channel,
          attempt: a.attempt,
          outcome: a.outcome,
          error: a.error.slice(0, 500),
          attempted_at: ts(a.attemptedAt),
          latency_ms: a.latencyMs,
        },
      ],
      format: 'JSONEachRow',
      clickhouse_settings: { async_insert: 0 },
    });
  }
}
