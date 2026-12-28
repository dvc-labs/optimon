import { Routes, type Client, type EmbedBuilder } from 'discord.js';
import type { Config } from './config.js';

export interface DeliveryOptions {
  /** Aborts the post, including while it waits in the REST queue for a rate limit. */
  signal?: AbortSignal;
}
type ReportClient = Pick<Client, 'channels' | 'rest'>;

export class BotReporter {
  constructor(
    private readonly client: ReportClient | (() => ReportClient),
    private readonly config: Pick<Config, 'channelId' | 'guildId'>,
  ) {}

  async send(embed: EmbedBuilder, options: DeliveryOptions = {}): Promise<void> {
    const { signal } = options;
    signal?.throwIfAborted();
    const client = typeof this.client === 'function' ? this.client() : this.client;
    const channel = await client.channels.fetch(this.config.channelId);
    signal?.throwIfAborted();
    if (
      !channel ||
      channel.id !== this.config.channelId ||
      !channel.isSendable() ||
      channel.isDMBased() ||
      channel.guildId !== this.config.guildId
    ) {
      const error = new Error('Report channel must match the configured guild and channel.');
      error.name = 'ReportChannelMismatch';
      throw error;
    }
    // The bot session's REST manager keeps its request queues and rate limits. Posting through it
    // directly (as channel.send does) lets an abort reach a request that is still queued, so an
    // expired alert is dropped rather than delivered late next to its retry.
    try {
      await client.rest.post(Routes.channelMessages(channel.id), {
        body: { embeds: [embed.toJSON()], allowed_mentions: { parse: [] } },
        signal,
      });
    } catch (error) {
      // The REST queue reports an abort as a generic error; report why it was aborted instead.
      if (signal?.aborted) throw signal.reason;
      throw error;
    }
  }
}
