import type { AlertMessage } from '../alert.js';
import { postJson } from './channel.js';
import type { Channel } from './channel.js';

/** Forward to an Alertmanager (v2 API) so existing routing/silencing can be reused. */
export class AlertmanagerChannel implements Channel {
  readonly name = 'alertmanager';
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {}
  accepts(message: AlertMessage): boolean {
    return message.notify && message.incidentId !== null;
  }
  async deliver(message: AlertMessage): Promise<void> {
    const resolved = message.type === 'resolved';
    await postJson(
      `${this.baseUrl.replace(/\/$/, '')}/api/v2/alerts`,
      [
        {
          labels: {
            alertname: message.kind === 'telemetry' ? 'TelemetryStale' : 'SloBurnRate',
            slo: message.sloName ?? '',
            service: message.service ?? '',
            severity: message.severity ?? '',
            incident: message.incidentId,
          },
          annotations: { summary: message.title, description: message.text },
          startsAt: message.conditionSince ?? message.at,
          ...(resolved && { endsAt: message.at }),
          generatorURL: message.url,
        },
      ],
      this.timeoutMs,
    );
  }
}
