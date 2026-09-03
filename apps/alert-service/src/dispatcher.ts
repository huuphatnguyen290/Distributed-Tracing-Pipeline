import { backoffDelay, errorMessage, sleep } from '@tracepulse/shared';
import type { Logger } from '@tracepulse/shared';
import type { AlertMessage } from './alert.js';
import { PermanentDeliveryError } from './channels/channel.js';
import type { Channel } from './channels/channel.js';
import { alertMetrics as m } from './metrics.js';

export interface DeliveryAttempt {
  eventId: string;
  incidentId: string;
  channel: string;
  attempt: number;
  outcome: 'delivered' | 'retry' | 'failed';
  error: string;
  attemptedAt: number;
  latencyMs: number;
}

/** Where attempts are recorded, and how already-delivered events are recognised after a restart. */
export interface DeliveryLog {
  delivered(eventId: string, channel: string): Promise<boolean>;
  record(attempt: DeliveryAttempt): Promise<void>;
}

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface DispatchResult {
  channel: string;
  outcome: 'delivered' | 'failed' | 'duplicate' | 'skipped';
  attempts: number;
}

/**
 * Deliver one alert event to every channel that wants it. Kafka gives
 * at-least-once delivery, so a redelivered event is checked against the
 * delivery log first and not sent twice to a channel that already took it.
 */
export class Dispatcher {
  constructor(
    private readonly channels: Channel[],
    private readonly log: DeliveryLog,
    private readonly policy: RetryPolicy,
    private readonly logger: Logger,
    private readonly signal?: AbortSignal,
  ) {}

  async dispatch(message: AlertMessage): Promise<DispatchResult[]> {
    m.received.inc({ type: message.type });
    return Promise.all(this.channels.map((channel) => this.deliverTo(channel, message)));
  }

  private async deliverTo(channel: Channel, message: AlertMessage): Promise<DispatchResult> {
    if (!channel.accepts(message))
      return { channel: channel.name, outcome: 'skipped', attempts: 0 };
    if (await this.log.delivered(message.eventId, channel.name).catch(() => false)) {
      m.deliveries.inc({ channel: channel.name, outcome: 'duplicate' });
      return { channel: channel.name, outcome: 'duplicate', attempts: 0 };
    }

    for (let attempt = 1; ; attempt++) {
      const started = Date.now();
      try {
        await channel.deliver(message);
        const latencyMs = Date.now() - Date.parse(message.at);
        m.attempts.inc({ channel: channel.name, outcome: 'delivered' });
        m.deliveries.inc({ channel: channel.name, outcome: 'delivered' });
        m.latency.observe({ channel: channel.name }, Math.max(0, latencyMs) / 1000);
        await this.record(message, channel, attempt, 'delivered', '', started, latencyMs);
        return { channel: channel.name, outcome: 'delivered', attempts: attempt };
      } catch (error) {
        const permanent = error instanceof PermanentDeliveryError;
        const exhausted = attempt >= this.policy.maxAttempts || this.signal?.aborted;
        const final = permanent || exhausted;
        m.attempts.inc({ channel: channel.name, outcome: final ? 'failed' : 'retry' });
        await this.record(
          message,
          channel,
          attempt,
          final ? 'failed' : 'retry',
          errorMessage(error),
          started,
          Date.now() - started,
        );
        if (final) {
          m.deliveries.inc({ channel: channel.name, outcome: 'failed' });
          this.logger.error(
            { channel: channel.name, eventId: message.eventId, attempt, err: errorMessage(error) },
            'notification delivery failed permanently',
          );
          return { channel: channel.name, outcome: 'failed', attempts: attempt };
        }
        const delay = backoffDelay(attempt, this.policy.baseDelayMs, this.policy.maxDelayMs, 0.2);
        this.logger.warn(
          {
            channel: channel.name,
            eventId: message.eventId,
            attempt,
            delayMs: delay,
            err: errorMessage(error),
          },
          'notification delivery failed, retrying',
        );
        await sleep(delay, this.signal).catch(() => {});
      }
    }
  }

  private async record(
    message: AlertMessage,
    channel: Channel,
    attempt: number,
    outcome: DeliveryAttempt['outcome'],
    error: string,
    attemptedAt: number,
    latencyMs: number,
  ): Promise<void> {
    await this.log
      .record({
        eventId: message.eventId,
        incidentId: message.incidentId ?? '',
        channel: channel.name,
        attempt,
        outcome,
        error,
        attemptedAt,
        latencyMs,
      })
      .catch((err: unknown) => this.logger.warn({ err }, 'could not record delivery attempt'));
  }
}
