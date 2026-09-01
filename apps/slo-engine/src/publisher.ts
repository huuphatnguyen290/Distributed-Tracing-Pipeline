import { Producer, stringSerializers } from '@platformatic/kafka';
import type { Logger } from '@tracepulse/shared';
import type { AlertMessage } from './messages.js';

export interface AlertPublisher {
  publish(messages: AlertMessage[]): Promise<void>;
  close(): Promise<void>;
}

/** Idempotent, acks=all producer for `observability.alerts`, keyed by alert so an alert's events stay ordered. */
export class KafkaAlertPublisher implements AlertPublisher {
  private readonly producer: Producer<string, string, string, string>;

  constructor(
    brokers: string[],
    clientId: string,
    private readonly topic: string,
    private readonly logger: Logger,
  ) {
    this.producer = new Producer({
      clientId: `${clientId}-slo-engine`,
      bootstrapBrokers: brokers,
      idempotent: true,
      acks: -1,
      retries: 3,
      serializers: stringSerializers,
    });
  }

  async publish(messages: AlertMessage[]): Promise<void> {
    if (messages.length === 0) return;
    await this.producer.send({
      messages: messages.map((m) => ({
        topic: this.topic,
        key: m.alertKey,
        value: JSON.stringify(m),
        headers: { 'x-event-id': m.eventId, 'x-event-type': m.type },
      })),
    });
    this.logger.info(
      { events: messages.map((m) => `${m.type}:${m.incidentId}`) },
      'alert events published',
    );
  }

  async close(): Promise<void> {
    await this.producer.close().catch(() => {});
  }
}
