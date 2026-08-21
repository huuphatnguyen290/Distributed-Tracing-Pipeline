import type { AttributeValue, Context } from '@opentelemetry/api';
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace';

export const REDACTED = '[REDACTED]';

/** Attribute keys that must never leave the process with their value. */
const SENSITIVE_KEY =
  /(authorization|cookie|password|passwd|secret|token|api[-_.]?key|card|cvv|pan\b|ssn)/i;

/** Value patterns scrubbed from any string attribute or error message. */
const VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [REDACTED]'],
  [/\btok_[A-Za-z0-9_]+/g, 'tok_[REDACTED]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL]'],
  // 13-19 digit runs (card-number shaped), optionally separated by spaces/dashes.
  [/\b(?:\d[ -]?){12,18}\d\b/g, '[NUMBER]'],
];

const MAX_MESSAGE_LENGTH = 300;

export function scrubString(value: string): string {
  let out = value;
  for (const [pattern, replacement] of VALUE_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Make an exception message safe to store: scrubbed and length-bounded. */
export function sanitizeErrorMessage(message: string): string {
  const scrubbed = scrubString(message);
  return scrubbed.length > MAX_MESSAGE_LENGTH
    ? `${scrubbed.slice(0, MAX_MESSAGE_LENGTH)}…`
    : scrubbed;
}

export function redactAttributeValue(key: string, value: AttributeValue): AttributeValue {
  if (
    SENSITIVE_KEY.test(key) &&
    !key.endsWith('.count') &&
    !key.startsWith('http.request.body.size')
  ) {
    return REDACTED;
  }
  if (typeof value === 'string') return scrubString(value);
  if (Array.isArray(value)) {
    return value.map((v) => (typeof v === 'string' ? scrubString(v) : v)) as AttributeValue;
  }
  return value;
}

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
      const redacted = redactAttributeValue(key, value);
      if (redacted !== value) span.setAttribute(key, redacted);
    }
  }

  onEnd(_span: ReadableSpan): void {}

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {}
}
