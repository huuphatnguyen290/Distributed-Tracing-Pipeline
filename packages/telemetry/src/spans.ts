import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { Attributes, Span, Tracer } from '@opentelemetry/api';
import { sanitizeErrorMessage } from './redaction.js';

export const BUSINESS_TRACER = 'tracepulse.business';

export function businessTracer(): Tracer {
  return trace.getTracer(BUSINESS_TRACER, '0.1.0');
}

export interface SpanOptions {
  attributes?: Attributes;
  kind?: SpanKind;
}

/**
 * Run `fn` inside a new active span. The span ends when the promise settles;
 * a thrown error is recorded (sanitized) and the span is marked as failed.
 * Context propagates through awaits and concurrent children via
 * AsyncLocalStorage, so nested calls become child spans automatically.
 */
export async function withSpan<T>(
  name: string,
  options: SpanOptions,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return businessTracer().startActiveSpan(
    name,
    {
      kind: options.kind ?? SpanKind.INTERNAL,
      ...(options.attributes && { attributes: options.attributes }),
    },
    async (span) => {
      try {
        return await fn(span);
      } catch (error) {
        recordSpanError(span, error);
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

/** Record an exception event and mark the span as an error. */
export function recordSpanError(span: Span, error: unknown, errorType?: string): void {
  const err = error instanceof Error ? error : new Error(String(error));
  const message = sanitizeErrorMessage(err.message);
  span.recordException({
    name: err.name,
    message,
    ...(err.stack && { stack: sanitizeErrorMessage(err.stack) }),
  });
  span.setAttribute('error.type', errorType ?? err.name);
  span.setStatus({ code: SpanStatusCode.ERROR, message });
}

/**
 * Mark a span as failed for an outcome that is not an exception (for example
 * an upstream 503 we handled). `error.type` follows semantic conventions.
 */
export function markSpanFailed(span: Span, errorType: string, message?: string): void {
  span.setAttribute('error.type', errorType);
  span.setStatus({
    code: SpanStatusCode.ERROR,
    ...(message && { message: sanitizeErrorMessage(message) }),
  });
}

export { SpanKind, SpanStatusCode };
