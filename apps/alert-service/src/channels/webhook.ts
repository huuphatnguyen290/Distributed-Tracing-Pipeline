import type { AlertMessage } from '../alert.js';
import { notifiable, postJson } from './channel.js';
import type { Channel } from './channel.js';

/** Generic JSON webhook: the full alert message plus the time it was sent. */
export class WebhookChannel implements Channel {
  readonly name = 'webhook';
  constructor(
    private readonly url: string,
    private readonly timeoutMs: number,
  ) {}
  accepts = notifiable;
  async deliver(message: AlertMessage): Promise<void> {
    await postJson(this.url, { ...message, sentAt: new Date().toISOString() }, this.timeoutMs, {
      'x-tracepulse-event-id': message.eventId,
    });
  }
}
