import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, propagation, SpanStatusCode, trace, ROOT_CONTEXT } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  SamplingDecision,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SpanAuditProcessor } from '../src/audit.js';
import {
  RedactionSpanProcessor,
  redactAttributeValue,
  sanitizeErrorMessage,
} from '../src/redaction.js';
import { buildSampler } from '../src/sampler.js';
import { withSpan } from '../src/spans.js';

const exporter = new InMemorySpanExporter();
const auditPath = join(mkdtempSync(join(tmpdir(), 'tp-audit-')), 'spans.csv');
const audit = new SpanAuditProcessor(auditPath, 'test-service');
let provider: TracerProvider;

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  provider = new TracerProvider({
    spanProcessors: [new RedactionSpanProcessor(), audit, new SimpleSpanProcessor({ exporter })],
  });
  trace.setGlobalTracerProvider(provider);
});

afterAll(async () => {
  await provider.shutdown();
  trace.disable();
  context.disable();
  propagation.disable();
});

beforeEach(() => exporter.reset());

describe('redaction', () => {
  it('redacts sensitive keys entirely', () => {
    expect(redactAttributeValue('http.request.header.authorization', 'Bearer abc')).toBe(
      '[REDACTED]',
    );
    expect(redactAttributeValue('payment.token', 'tok_visa')).toBe('[REDACTED]');
  });

  it('scrubs sensitive values from other attributes', () => {
    expect(redactAttributeValue('url.query', 'email=jane@example.com&t=tok_visa')).toBe(
      'email=[EMAIL]&t=tok_[REDACTED]',
    );
    expect(redactAttributeValue('note', 'card 4111 1111 1111 1111')).toBe('card [NUMBER]');
    expect(redactAttributeValue('http.response.status_code', 200)).toBe(200);
  });

  it('bounds and scrubs exception messages', () => {
    expect(sanitizeErrorMessage('x'.repeat(1000))).toHaveLength(301);
    expect(sanitizeErrorMessage('bad token tok_abc for jane@x.io')).toBe(
      'bad token tok_[REDACTED] for [EMAIL]',
    );
  });

  it('applies to spans before export', async () => {
    await withSpan(
      'op',
      { attributes: { 'user.password': 'hunter2', 'app.ref': 'tok_secret' } },
      async () => {},
    );
    const [span] = exporter.getFinishedSpans();
    expect(span?.attributes['user.password']).toBe('[REDACTED]');
    expect(span?.attributes['app.ref']).toBe('tok_[REDACTED]');
  });
});

describe('withSpan', () => {
  it('nests spans across awaits and concurrent children', async () => {
    await withSpan('parent', {}, async () => {
      await Promise.all([
        withSpan('child-a', {}, async () => new Promise((r) => setTimeout(r, 10))),
        withSpan('child-b', {}, async () => {
          await Promise.resolve();
          await withSpan('grandchild', {}, async () => {});
        }),
      ]);
    });
    const spans = exporter.getFinishedSpans();
    const byName = new Map(spans.map((s) => [s.name, s]));
    const parent = byName.get('parent')!;
    expect(new Set(spans.map((s) => s.spanContext().traceId)).size).toBe(1);
    expect(byName.get('child-a')!.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
    expect(byName.get('child-b')!.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
    expect(byName.get('grandchild')!.parentSpanContext?.spanId).toBe(
      byName.get('child-b')!.spanContext().spanId,
    );
  });

  it('records sanitized exceptions and error status', async () => {
    await expect(
      withSpan('failing', {}, async () => {
        throw new TypeError('lookup failed for jane@example.com');
      }),
    ).rejects.toThrow(TypeError);
    const [span] = exporter.getFinishedSpans();
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.attributes['error.type']).toBe('TypeError');
    const event = span?.events.find((e) => e.name === 'exception');
    expect(event?.attributes?.['exception.message']).toBe('lookup failed for [EMAIL]');
  });

  it('propagates W3C trace context through carriers', async () => {
    const carrier: Record<string, string> = {};
    let traceId = '';
    await withSpan('client', {}, async (span) => {
      traceId = span.spanContext().traceId;
      propagation.inject(context.active(), carrier);
    });
    expect(carrier.traceparent).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
    const extracted = propagation.extract(ROOT_CONTEXT, carrier);
    expect(trace.getSpanContext(extracted)?.traceId).toBe(traceId);
  });
});

describe('sampling', () => {
  const sample = (name: Parameters<typeof buildSampler>[0], ratio: number, traceId: string) =>
    buildSampler(name, ratio).shouldSample(ROOT_CONTEXT, traceId, 'op', 0, {}, []).decision;

  it('always_on samples everything', () => {
    expect(sample('always_on', 0, 'f'.repeat(32))).toBe(SamplingDecision.RECORD_AND_SAMPLED);
  });

  it('ratio sampling is deterministic per trace id and close to the ratio', () => {
    const ids = Array.from({ length: 2000 }, (_, i) =>
      (BigInt(i + 1) * 0x9e3779b97f4a7c15n).toString(16).padStart(32, '0').slice(-32),
    );
    const decisions = ids.map((id) => sample('traceidratio', 0.25, id));
    const again = ids.map((id) => sample('traceidratio', 0.25, id));
    expect(again).toEqual(decisions);
    const sampled = decisions.filter((d) => d === SamplingDecision.RECORD_AND_SAMPLED).length;
    expect(sampled / ids.length).toBeGreaterThan(0.18);
    expect(sampled / ids.length).toBeLessThan(0.32);
  });
});

describe('span audit', () => {
  it('writes one line per sampled span', async () => {
    const before = audit.count;
    await withSpan('audited', {}, async () => {});
    await audit.forceFlush();
    expect(audit.count).toBe(before + 1);
    await new Promise((r) => setTimeout(r, 20));
    const lines = readFileSync(auditPath, 'utf8').trim().split('\n');
    expect(lines.at(-1)).toMatch(/^[0-9a-f]{32},[0-9a-f]{16},test-service$/);
  });
});
