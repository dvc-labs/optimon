import { Routes, type Client, type EmbedBuilder } from 'discord.js';
import type { Config } from './config.js';

/** Plain text that goes with an alert embed, so notifications and previews are not empty. */
export interface AlertMessage {
  text: string;
  /** Mention the configured alert role, if any. Only warnings should ask for this. */
  mention: boolean;
}

export interface DeliveryOptions {
  /** Aborts the post, including while it waits in the REST queue for a rate limit. */
  signal?: AbortSignal;
  /** The text line of an alert; other posts stay embed-only. */
  alert?: AlertMessage;
}

type ReporterConfig = Pick<Config, 'channelId' | 'guildId'> & Partial<Pick<Config, 'alertRoleId'>>;
type ReportClient = Pick<Client, 'channels' | 'rest'> & { user?: Client['user'] };

function mismatch(): Error {
  const error = new Error('Report channel must match the configured guild and channel.');
  error.name = 'ReportChannelMismatch';
  return error;
}

export class BotReporter {
  constructor(
    private readonly client: ReportClient | (() => ReportClient),
    private readonly config: ReporterConfig,
  ) {}

  private current(): ReportClient {
    return typeof this.client === 'function' ? this.client() : this.client;
  }

  private async channel(client: ReportClient = this.current()) {
    const channel = await client.channels.fetch(this.config.channelId);
    if (
      !channel ||
      channel.id !== this.config.channelId ||
      !channel.isSendable() ||
      channel.isDMBased() ||
      channel.guildId !== this.config.guildId
    )
      throw mismatch();
    return channel;
  }

  async send(embed: EmbedBuilder, options: DeliveryOptions = {}): Promise<void> {
    const { signal, alert } = options;
    signal?.throwIfAborted();
    const client = this.current();
    const channel = await this.channel(client);
    signal?.throwIfAborted();
    const role = alert?.mention ? (this.config.alertRoleId ?? null) : null;
    // The bot session's REST manager keeps its request queues and rate limits. Posting through it
    // directly (as channel.send does) lets an abort reach a request that is still queued, so an
    // expired alert is dropped rather than delivered late next to its retry.
    try {
      await client.rest.post(Routes.channelMessages(channel.id), {
        body: {
          ...(alert ? { content: role ? `<@&${role}> ${alert.text}` : alert.text } : {}),
          embeds: [embed.toJSON()],
          // Mentions stay off for every post; a warning may ping only the one configured role.
          allowed_mentions: role ? { parse: [], roles: [role] } : { parse: [] },
        },
        signal,
      });
    } catch (error) {
      // The REST queue reports an abort as a generic error; report why it was aborted instead.
      if (signal?.aborted) throw signal.reason;
      throw error;
    }
  }
}
