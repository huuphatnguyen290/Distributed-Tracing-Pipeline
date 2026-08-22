import { RetryExhaustedError } from '@tracepulse/shared';
import { DownstreamError } from '@tracepulse/service-runtime';
import { businessTracer, recordSpanError } from '@tracepulse/telemetry';
import type { CheckoutDependencies } from './checkout.js';

/**
 * Traces one checkout step as `checkout.<step>`. Retries are recorded as span
 * events plus a final `retry.count` attribute. A downstream 4xx is a business
 * outcome (out of stock, declined) and is not marked as a span error.
 */
export const tracedStep: NonNullable<CheckoutDependencies['step']> = (name, fn) =>
  businessTracer().startActiveSpan(`checkout.${name}`, async (span) => {
    let retries = 0;
    try {
      return await fn(() => {
        retries++;
        span.addEvent('retry', { 'retry.attempt': retries + 1 });
      });
    } catch (error) {
      const cause = error instanceof RetryExhaustedError ? error.lastError : error;
      if (
        cause instanceof DownstreamError &&
        cause.kind === 'http' &&
        cause.statusCode !== undefined &&
        cause.statusCode < 500
      ) {
        span.setAttributes({
          'checkout.outcome': 'rejected',
          'http.response.status_code': cause.statusCode,
        });
      } else {
        recordSpanError(span, cause, cause instanceof DownstreamError ? cause.kind : undefined);
      }
      throw error;
    } finally {
      span.setAttribute('retry.count', retries);
      span.end();
    }
  });
