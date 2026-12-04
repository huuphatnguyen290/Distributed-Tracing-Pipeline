import { context, propagation } from '@opentelemetry/api';
import type { Context } from '@opentelemetry/api';
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace';

/** Baggage keys we accept and copy onto spans. Anything else is ignored. */
export const ALLOWED_BAGGAGE_KEYS = ['client.channel'] as const;
const ALLOWED_VALUES = /^[a-z0-9_-]{1,32}$/;

/**
 * Copies allowlisted W3C baggage entries onto every span started under them,
 * so e.g. load-generator traffic is distinguishable in every service's spans.
 * Values are validated because baggage arrives from untrusted callers.
 */
export class BaggageAttributesProcessor implements SpanProcessor {
  onStart(span: Span, parentContext: Context): void {
    const baggage = propagation.getBaggage(parentContext ?? context.active());
    if (!baggage) return;
    for (const key of ALLOWED_BAGGAGE_KEYS) {
      const value = baggage.getEntry(key)?.value;
      if (value && ALLOWED_VALUES.test(value)) span.setAttribute(key, value);
    }
  }

  onEnd(_span: ReadableSpan): void {}

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {}
}

/** Run `fn` with a baggage entry set, so outgoing requests carry it. */
export function withBaggage<T>(
  key: (typeof ALLOWED_BAGGAGE_KEYS)[number],
  value: string,
  fn: () => T,
): T {
  if (!ALLOWED_VALUES.test(value)) return fn();
  const current = propagation.getBaggage(context.active()) ?? propagation.createBaggage();
  const next = current.setEntry(key, { value });
  return context.with(propagation.setBaggage(context.active(), next), fn);
}
