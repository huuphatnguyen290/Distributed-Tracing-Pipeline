import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '@tracepulse/shared';
import type { AlertMessage } from '../src/alert.js';
import { DiscordChannel } from '../src/channels/discord.js';
import { PagerDutyChannel } from '../src/channels/pagerduty.js';
import { WebhookChannel } from '../src/channels/webhook.js';
import { Dispatcher } from '../src/dispatcher.js';
import type { DeliveryAttempt, DeliveryLog } from '../src/dispatcher.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const policy = { maxAttempts: 4, baseDelayMs: 5, maxDelayMs: 20 };

function alert(overrides: Partial<AlertMessage> = {}): AlertMessage {
  return {
    schema: 'tracepulse.alert.v1',
    eventId: 'inc-checkout-1:firing:1',
    type: 'firing',
    notify: true,
    incidentId: 'inc-checkout-1',
    alertKey: 'checkout-availability',
    kind: 'slo',
    sloName: 'checkout-availability',
    service: 'api-gateway',
    severity: 'critical',
    status: 'FIRING',
    conditionSince: new Date(Date.now() - 20_000).toISOString(),
    at: new Date().toISOString(),
    objective: 0.999,
    observed: {
      windowSeconds: 30,
      eligible: 300,
      availability: 0.942,
      errorRate: 0.058,
      burnRate: 58,
    },
    peakBurnRate: 58,
    title: 'CRITICAL: checkout-availability breach',
    text: 'CRITICAL: checkout-availability breach\n\nService: api-gateway',
    url: 'http://localhost:5173/incidents/inc-checkout-1',
    ...overrides,
  };
}

class MemoryLog implements DeliveryLog {
  attempts: DeliveryAttempt[] = [];
  async delivered(eventId: string, channel: string) {
    return this.attempts.some(
      (a) => a.eventId === eventId && a.channel === channel && a.outcome === 'delivered',
    );
  }
  async record(attempt: DeliveryAttempt) {
    this.attempts.push(attempt);
  }
}

let server: FastifyInstance;
let url: string;
let responses: number[];
let received: Array<{ path: string; body: Record<string, unknown> }>;

beforeEach(async () => {
  responses = [];
  received = [];
  server = Fastify();
  server.post('/*', async (request, reply) => {
    received.push({ path: request.url, body: request.body as Record<string, unknown> });
    return reply.code(responses.shift() ?? 200).send({});
  });
  url = await server.listen({ port: 0, host: '127.0.0.1' });
});

afterEach(async () => {
  await server.close();
});

describe('Dispatcher', () => {
  it('delivers a firing alert to the webhook and records the attempt', async () => {
    const log = new MemoryLog();
    const dispatcher = new Dispatcher(
      [new WebhookChannel(`${url}/hook`, 1000)],
      log,
      policy,
      logger,
    );
    const [result] = await dispatcher.dispatch(alert());
    expect(result).toEqual({ channel: 'webhook', outcome: 'delivered', attempts: 1 });
    expect(received[0]!.body).toMatchObject({
      eventId: 'inc-checkout-1:firing:1',
      severity: 'critical',
    });
    expect(received[0]!.body.sentAt).toBeTypeOf('string');
    expect(log.attempts.map((a) => a.outcome)).toEqual(['delivered']);
  });

  it('retries server errors and rate limits with backoff', async () => {
    responses = [503, 429, 200];
    const log = new MemoryLog();
    const dispatcher = new Dispatcher(
      [new WebhookChannel(`${url}/hook`, 1000)],
      log,
      policy,
      logger,
    );
    const [result] = await dispatcher.dispatch(alert());
    expect(result).toMatchObject({ outcome: 'delivered', attempts: 3 });
    expect(log.attempts.map((a) => a.outcome)).toEqual(['retry', 'retry', 'delivered']);
  });

  it('gives up on a rejected payload without retrying', async () => {
    responses = [400];
    const log = new MemoryLog();
    const [result] = await new Dispatcher(
      [new WebhookChannel(`${url}/hook`, 1000)],
      log,
      policy,
      logger,
    ).dispatch(alert());
    expect(result).toMatchObject({ outcome: 'failed', attempts: 1 });
    expect(log.attempts[0]!.error).toContain('HTTP 400');
  });

  it('stops after the maximum number of attempts', async () => {
    responses = [500, 500, 500, 500, 500];
    const [result] = await new Dispatcher(
      [new WebhookChannel(`${url}/hook`, 1000)],
      new MemoryLog(),
      policy,
      logger,
    ).dispatch(alert());
    expect(result).toMatchObject({ outcome: 'failed', attempts: 4 });
  });

  it('does not deliver the same event twice after a redelivery', async () => {
    const log = new MemoryLog();
    const dispatcher = new Dispatcher(
      [new WebhookChannel(`${url}/hook`, 1000)],
      log,
      policy,
      logger,
    );
    await dispatcher.dispatch(alert());
    const [again] = await dispatcher.dispatch(alert());
    expect(again!.outcome).toBe('duplicate');
    expect(received).toHaveLength(1);
  });

  it('skips non-paging transitions on paging channels', async () => {
    const [result] = await new Dispatcher(
      [new WebhookChannel(`${url}/hook`, 1000)],
      new MemoryLog(),
      policy,
      logger,
    ).dispatch(alert({ type: 'pending', notify: false, incidentId: null }));
    expect(result!.outcome).toBe('skipped');
    expect(received).toHaveLength(0);
  });

  it('keeps one failing channel from blocking the others', async () => {
    responses = [400];
    const results = await new Dispatcher(
      [new WebhookChannel(`${url}/a`, 1000), new WebhookChannel(`${url}/b`, 1000)],
      new MemoryLog(),
      policy,
      logger,
    ).dispatch(alert());
    expect(results.map((r) => r.outcome).sort()).toEqual(['delivered', 'failed']);
  });
});

describe('channel payloads', () => {
  it('sends PagerDuty trigger, acknowledge and resolve with the incident as dedup key', async () => {
    const pd = new PagerDutyChannel('routing-key', `${url}/pd`, 1000);
    await pd.deliver(alert());
    await pd.deliver(alert({ type: 'acknowledged', notify: false }));
    await pd.deliver(alert({ type: 'resolved' }));
    expect(received.map((r) => [r.body.event_action, r.body.dedup_key])).toEqual([
      ['trigger', 'inc-checkout-1'],
      ['acknowledge', 'inc-checkout-1'],
      ['resolve', 'inc-checkout-1'],
    ]);
    expect(received[0]!.body.payload).toMatchObject({
      severity: 'critical',
      source: 'api-gateway',
    });
    expect(pd.accepts(alert({ type: 'pending', incidentId: null }))).toBe(false);
  });

  it('formats Discord embeds without allowing mentions', async () => {
    await new DiscordChannel(`${url}/discord`, 1000).deliver(alert());
    const body = received[0]!.body as {
      embeds: Array<{ title: string; color: number }>;
      allowed_mentions: unknown;
    };
    expect(body.embeds[0]!.title).toBe('CRITICAL: checkout-availability breach');
    expect(body.allowed_mentions).toEqual({ parse: [] });
  });
});
