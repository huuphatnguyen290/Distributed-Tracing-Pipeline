import type { AlertMessage } from '../alert.js';
import { notifiable, postJson } from './channel.js';
import type { Channel } from './channel.js';

const COLORS: Record<string, number> = { critical: 0xe5484d, high: 0xf76b15, warning: 0xffc53d };

/** Discord incoming webhook: one embed per notification. */
export class DiscordChannel implements Channel {
  readonly name = 'discord';
  constructor(
    private readonly url: string,
    private readonly timeoutMs: number,
  ) {}
  accepts = notifiable;
  async deliver(message: AlertMessage): Promise<void> {
    const resolved = message.type === 'resolved';
    await postJson(
      this.url,
      {
        username: 'TracePulse',
        embeds: [
          {
            title: message.title.slice(0, 256),
            description: `\`\`\`\n${message.text.slice(0, 3900)}\n\`\`\``,
            color: resolved ? 0x30a46c : (COLORS[message.severity ?? ''] ?? 0x8e4ec6),
            url: message.url,
            timestamp: message.at,
          },
        ],
        allowed_mentions: { parse: [] },
      },
      this.timeoutMs,
    );
  }
}
