import type { AlertMessage } from '../alert.js';

/** A notification destination. `deliver` resolves once the destination accepted the message. */
export interface Channel {
  readonly name: string;
  /** Whether this channel wants this event (e.g. PagerDuty also takes acknowledgements). */
  accepts(message: AlertMessage): boolean;
  deliver(message: AlertMessage): Promise<void>;
}

/** A failure that will not succeed on retry (bad URL, rejected payload). */
export class PermanentDeliveryError extends Error {}

/** Default policy: page on firing, reopened, escalated and resolved transitions only. */
export const notifiable = (message: AlertMessage) => message.notify;

/**
 * POST JSON with a timeout. 5xx, 408, 429 and network errors are retryable;
 * other 4xx responses mean the request itself is wrong.
 */
export async function postJson(
  url: string,
  body: unknown,
  timeoutMs: number,
  headers: Record<string, string> = {},
): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.ok) {
    await response.body?.cancel();
    return;
  }
  const detail = (await response.text().catch(() => '')).slice(0, 200);
  const message = `HTTP ${response.status}${detail ? `: ${detail}` : ''}`;
  if (
    response.status >= 400 &&
    response.status < 500 &&
    response.status !== 408 &&
    response.status !== 429
  ) {
    throw new PermanentDeliveryError(message);
  }
  throw new Error(message);
}
