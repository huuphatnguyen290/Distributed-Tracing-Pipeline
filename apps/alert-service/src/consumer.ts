import { Consumer, stringDeserializers } from '@platformatic/kafka';
import type { MessagesStream } from '@platformatic/kafka';
import { errorMessage } from '@tracepulse/shared';
import type { Logger } from '@tracepulse/shared';
import { alertMessageSchema } from './alert.js';
import type { Dispatcher } from './dispatcher.js';
import { alertMetrics as m } from './metrics.js';

/**
 * Reads alert events one at a time and commits each offset only after every
 * channel has either accepted the notification or permanently failed. A crash
 * mid-delivery therefore redelivers the event, and the delivery log keeps
 * channels that already received it from getting it twice.
 */
export class AlertConsumer {
  private readonly consumer: Consumer<string, string, string, string>;
  private stream: MessagesStream<string, string, string, string> | undefined;
  private running = false;
  lastMessageAt: number | null = null;

  constructor(
    private readonly options: {
      brokers: string[];
      clientId: string;
      groupId: string;
      topic: string;
    },
    private readonly dispatcher: Dispatcher,
    private readonly logger: Logger,
  ) {
    this.consumer = new Consumer({
      clientId: `${options.clientId}-alert-service`,
      groupId: options.groupId,
      bootstrapBrokers: options.brokers,
      autocommit: false,
      deserializers: stringDeserializers,
      maxWaitTime: 250,
    });
  }

  async start(): Promise<void> {
    this.stream = await this.consumer.consume({
      topics: [this.options.topic],
      mode: 'committed',
      fallbackMode: 'earliest',
      autocommit: false,
    });
    this.running = true;
    void this.loop();
  }

  private async loop(): Promise<void> {
    try {
      for await (const message of this.stream!) {
        this.lastMessageAt = Date.now();
        let parsed;
        try {
          parsed = alertMessageSchema.parse(JSON.parse(message.value ?? ''));
        } catch (error) {
          m.invalid.inc();
          this.logger.error(
            { offset: message.offset.toString(), err: errorMessage(error) },
            'invalid alert message skipped',
          );
        }
        if (parsed) await this.dispatcher.dispatch(parsed);
        await message.commit();
      }
    } catch (error) {
      if (this.running) this.logger.error({ err: error }, 'alert consumer stopped');
    }
  }

  isConnected(): boolean {
    return this.stream?.isConnected() ?? false;
  }

  async close(): Promise<void> {
    this.running = false;
    await this.stream?.close().catch(() => {});
    await this.consumer.close().catch(() => {});
  }
}
