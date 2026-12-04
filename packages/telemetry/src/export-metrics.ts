import { DiagLogLevel, TraceFlags, diag } from '@opentelemetry/api';
import type { Context, DiagLogger } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import type { ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, Span, SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace';
import { Counter, Gauge, Histogram } from 'prom-client';
import { metricsRegistry } from '@tracepulse/shared';

/**
 * SDK-side pipeline accounting. These counters distinguish spans that were
 * intentionally unsampled from spans that ended, were exported, failed to
 * export, or were dropped by a full queue.
 */
export const sdkMetrics = {
  started: new Counter({
    name: 'otel_sdk_spans_started_total',
    help: 'Spans started, by sampling decision',
    labelNames: ['sampled'] as const,
    registers: [metricsRegistry],
  }),
  ended: new Counter({
    name: 'otel_sdk_spans_ended_total',
    help: 'Sampled spans that ended and were handed to the export pipeline',
    registers: [metricsRegistry],
  }),
  exported: new Counter({
    name: 'otel_sdk_spans_exported_total',
    help: 'Spans acknowledged by the collector',
    registers: [metricsRegistry],
  }),
  exportFailed: new Counter({
    name: 'otel_sdk_spans_export_failed_total',
    help: 'Spans in batches the exporter gave up on',
    registers: [metricsRegistry],
  }),
  dropped: new Counter({
    name: 'otel_sdk_spans_dropped_total',
    help: 'Spans dropped because the batch processor queue was full',
    registers: [metricsRegistry],
  }),
  exportDuration: new Histogram({
    name: 'otel_sdk_span_export_duration_seconds',
    help: 'Duration of OTLP export calls',
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [metricsRegistry],
  }),
  queueCapacity: new Gauge({
    name: 'otel_sdk_span_queue_capacity',
    help: 'Configured BatchSpanProcessor queue size',
    registers: [metricsRegistry],
  }),
};

/** Wraps the real exporter to count exported and failed spans. */
export class CountingSpanExporter implements SpanExporter {
  constructor(private readonly inner: SpanExporter) {}

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    const stopTimer = sdkMetrics.exportDuration.startTimer();
    this.inner.export(spans, (result) => {
      stopTimer();
      if (result.code === ExportResultCode.SUCCESS) sdkMetrics.exported.inc(spans.length);
      else sdkMetrics.exportFailed.inc(spans.length);
      resultCallback(result);
    });
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }
}

/** Counts started (by sampling decision) and ended sampled spans. */
export class CountingSpanProcessor implements SpanProcessor {
  onStart(span: Span, _parentContext: Context): void {
    const sampled = (span.spanContext().traceFlags & TraceFlags.SAMPLED) !== 0;
    sdkMetrics.started.inc({ sampled: sampled ? 'true' : 'false' });
  }

  onEnd(span: ReadableSpan): void {
    if ((span.spanContext().traceFlags & TraceFlags.SAMPLED) !== 0) sdkMetrics.ended.inc();
  }

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {}
}

const DROPPED_PATTERN = /Dropped (\d+) spans because maxQueueSize reached/;

/**
 * The BatchSpanProcessor only reports queue overflow through the diag logger,
 * so we parse that message into a counter and log everything as JSON lines.
 */
export function installDiagLogger(service: string): void {
  // Plain JSON lines: pino must not be loaded before the SDK has started.
  const forward =
    (level: 'error' | 'warn' | 'info') =>
    (message: string, ...args: unknown[]) => {
      const match = DROPPED_PATTERN.exec(message);
      if (match) sdkMetrics.dropped.inc(Number(match[1]));
      const line = {
        level,
        time: new Date().toISOString(),
        service,
        component: 'otel',
        msg: message,
        ...(args.length > 0 && { args: args.map(String) }),
      };
      process.stderr.write(`${JSON.stringify(line)}\n`);
    };
  const diagLogger: DiagLogger = {
    error: forward('error'),
    warn: forward('warn'),
    info: forward('info'),
    debug: () => {},
    verbose: () => {},
  };
  diag.setLogger(diagLogger, { logLevel: DiagLogLevel.WARN, suppressOverrideMessage: true });
}
