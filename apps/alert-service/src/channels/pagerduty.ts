import type { AlertMessage } from '../alert.js';
import { postJson } from './channel.js';
import type { Channel } from './channel.js';

const ACTIONS: Partial<Record<AlertMessage['type'], 'trigger' | 'acknowledge' | 'resolve'>> = {
  firing: 'trigger',
  reopened: 'trigger',
  escalated: 'trigger',
  acknowledged: 'acknowledge',
  resolved: 'resolve',
};

const SEVERITY: Record<string, string> = {
  critical: 'critical',
  high: 'error',
  warning: 'warning',
};

/**
 * PagerDuty Events API v2. The incident ID is the dedup key, so PagerDuty
 * groups every transition of one incident and repeated sends are harmless.
 */
export class PagerDutyChannel implements Channel {
  readonly name = 'pagerduty';
  constructor(
    private readonly routingKey: string,
    private readonly url: string,
    private readonly timeoutMs: number,
  ) {}
  accepts(message: AlertMessage): boolean {
    return message.incidentId !== null && ACTIONS[message.type] !== undefined;
  }
  async deliver(message: AlertMessage): Promise<void> {
    const action = ACTIONS[message.type]!;
    await postJson(
      this.url,
      {
        routing_key: this.routingKey,
        event_action: action,
        dedup_key: message.incidentId,
        ...(action === 'trigger' && {
          payload: {
            summary: message.title.slice(0, 1024),
            source: message.service ?? 'tracepulse',
            severity: SEVERITY[message.severity ?? ''] ?? 'warning',
            timestamp: message.conditionSince ?? message.at,
            custom_details: {
              text: message.text,
              observed: message.observed,
              slo: message.sloName,
            },
          },
          links: [{ href: message.url, text: 'Open incident in TracePulse' }],
        }),
      },
      this.timeoutMs,
    );
  }
}
