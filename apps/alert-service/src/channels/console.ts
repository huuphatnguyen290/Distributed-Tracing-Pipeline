import type { Logger } from '@tracepulse/shared';
import type { AlertMessage } from '../alert.js';
import { notifiable } from './channel.js';
import type { Channel } from './channel.js';

/** Writes the notification text to the service log: works with no configuration at all. */
export class ConsoleChannel implements Channel {
  readonly name = 'console';
  constructor(private readonly logger: Logger) {}
  accepts = notifiable;
  async deliver(message: AlertMessage): Promise<void> {
    this.logger.warn(
      { incidentId: message.incidentId, eventId: message.eventId },
      `\n${message.text}\n`,
    );
  }
}
