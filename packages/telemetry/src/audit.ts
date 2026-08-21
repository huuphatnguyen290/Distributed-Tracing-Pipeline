import { createWriteStream, mkdirSync } from 'node:fs';
import type { WriteStream } from 'node:fs';
import { dirname } from 'node:path';
import { TraceFlags } from '@opentelemetry/api';
import type { Context } from '@opentelemetry/api';
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace';

/**
 * Test-only processor for span-loss reconciliation. It must be registered
 * before the BatchSpanProcessor so every sampled span is written here before
 * it enters the asynchronous export pipeline.
 *
 * Each line is `<traceId>,<spanId>,<service>`; the benchmark later compares the
 * set of audited IDs with the unique (trace_id, span_id) pairs in ClickHouse.
 */
export class SpanAuditProcessor implements SpanProcessor {
  private readonly stream: WriteStream;
  private written = 0;

  constructor(
    path: string,
    private readonly serviceName: string,
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.stream = createWriteStream(path, { flags: 'a', highWaterMark: 1 << 20 });
  }

  get count(): number {
    return this.written;
  }

  onStart(_span: Span, _parentContext: Context): void {}

  onEnd(span: ReadableSpan): void {
    const ctx = span.spanContext();
    if ((ctx.traceFlags & TraceFlags.SAMPLED) === 0) return;
    this.stream.write(`${ctx.traceId},${ctx.spanId},${this.serviceName}\n`);
    this.written++;
  }

  forceFlush(): Promise<void> {
    return new Promise((resolve) => {
      if (this.stream.writableNeedDrain) this.stream.once('drain', () => resolve());
      else resolve();
    });
  }

  shutdown(): Promise<void> {
    return new Promise((resolve) => this.stream.end(() => resolve()));
  }
}
