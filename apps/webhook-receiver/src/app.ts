import { appendFile } from 'node:fs/promises';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

/**
 * A local notification destination for the demo and the alert-latency
 * benchmark. It stamps each delivery with its own receipt time, so latency is
 * measured where the notification lands, not where it was sent.
 */
export interface Receipt {
  receivedAt: string;
  eventId: string;
  incidentId: string | null;
  type: string;
  severity: string | null;
  title: string;
  /** When the SLO condition was first satisfied. */
  conditionSince: string | null;
  /** When the engine made the transition. */
  at: string | null;
  /** When the alert service sent it. */
  sentAt: string | null;
  /** Times this event ID has arrived (at-least-once delivery). */
  deliveries: number;
}

const payload = z
  .object({
    eventId: z.string().min(1).max(300),
    incidentId: z.string().nullable().optional(),
    type: z.string().max(40),
    severity: z.string().nullable().optional(),
    title: z.string().max(500).default(''),
    conditionSince: z.string().nullable().optional(),
    at: z.string().nullable().optional(),
    sentAt: z.string().nullable().optional(),
  })
  .passthrough();

export interface ReceiverOptions {
  /** Append each receipt as a JSON line, so results survive restarts. */
  receiptsFile?: string;
  maxReceipts?: number;
  clock?: () => number;
}

export function buildReceiver(options: ReceiverOptions = {}): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024 });
  const receipts = new Map<string, Receipt>();
  const max = options.maxReceipts ?? 10_000;
  const clock = options.clock ?? Date.now;

  app.post('/webhooks/alerts', async (request, reply) => {
    const receivedAt = new Date(clock()).toISOString();
    const parsed = payload.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid alert payload' });
    const body = parsed.data;
    const existing = receipts.get(body.eventId);
    if (existing) {
      existing.deliveries++;
      return reply.code(200).send({ status: 'duplicate', eventId: body.eventId });
    }
    const receipt: Receipt = {
      receivedAt,
      eventId: body.eventId,
      incidentId: body.incidentId ?? null,
      type: body.type,
      severity: body.severity ?? null,
      title: body.title,
      conditionSince: body.conditionSince ?? null,
      at: body.at ?? null,
      sentAt: body.sentAt ?? null,
      deliveries: 1,
    };
    // Persist before acknowledging: if the write fails the sender retries, and
    // that retry must count as the first receipt, not a duplicate.
    if (options.receiptsFile)
      await appendFile(options.receiptsFile, `${JSON.stringify(receipt)}\n`);
    receipts.set(body.eventId, receipt);
    if (receipts.size > max) receipts.delete(receipts.keys().next().value!);
    return reply.code(202).send({ status: 'received', eventId: body.eventId, receivedAt });
  });

  const query = z.object({
    since: z.iso.datetime().optional(),
    incidentId: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(1000).default(100),
  });

  app.get('/receipts', async (request, reply) => {
    const q = query.safeParse(request.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid query' });
    const list = [...receipts.values()]
      .filter((r) => !q.data.since || r.receivedAt >= q.data.since)
      .filter((r) => !q.data.incidentId || r.incidentId === q.data.incidentId)
      .slice(-q.data.limit)
      .reverse();
    return { receipts: list };
  });

  app.delete('/receipts', async () => {
    receipts.clear();
    return { status: 'cleared' };
  });

  app.get('/health', async () => ({ status: 'ok', service: 'webhook-receiver' }));
  return app;
}
