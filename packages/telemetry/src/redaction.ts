import type { AttributeValue, Context } from '@opentelemetry/api';
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace';
import { redactAttributeValue } from '@tracepulse/shared';

export {
  REDACTED,
  redactAttributeValue,
  sanitizeErrorMessage,
  scrubString,
} from '@tracepulse/shared';

/**
 * Redacts span attributes while the span is still mutable (`onEnding`), so
 * nothing sensitive reaches the export queue. The consumer applies the same
 * rules again before persistence as a second line of defence.
 */
export class RedactionSpanProcessor implements SpanProcessor {
  onStart(_span: Span, _parentContext: Context): void {}

  onEnding(span: Span): void {
    for (const [key, value] of Object.entries(span.attributes)) {
      if (value === undefined) continue;
      const redacted = redactAttributeValue(key, value as never) as AttributeValue;
      if (redacted !== value) span.setAttribute(key, redacted);
    }
  }

  onEnd(_span: ReadableSpan): void {}

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {}
}
