import {
  ApplicationCommandType,
  MessageFlags,
  SlashCommandBuilder,
  type EmbedBuilder,
  type APIApplicationCommand,
  type ApplicationCommandManager,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { Config } from './config.js';
import { Cooldown, type ReportControls } from './controls.js';
import {
  aboutEmbed,
  auditEmbed,
  comparisonEmbed,
  cooldownEmbed,
  deniedEmbed,
  diagnosticsEmbed,
  digestEmbed,
  helpEmbed,
  historyEmbed,
  outagesEmbed,
  pausedEmbed,
  pingEmbed,
  replacedEmbed,
  resumedEmbed,
  snapshotPostedEmbed,
  statsEmbed,
  uptimeEmbed,
  vibeEmbed,
} from './embeds.js';
import { lastWeekWindow } from './digest.js';
import type { MetricsCache } from './monitoring.js';
import type { BotReporter, ChannelAccess } from './reporter.js';
import type { TelemetryStatus } from './telemetry.js';
import type { HistoryReader } from './history-query.js';
import type { CommandOutcome, TelemetryStore } from './telemetry.js';
import type { ExternalHeartbeatStatus } from './heartbeat.js';
import type { ExportStatus } from './dashboard-publisher.js';
import type { ConnectionStatus } from './discord-connection.js';

/** Picker descriptions; the README command table mirrors them. */
const PUBLIC_COMMANDS = [
  ['about', 'About Optimon: version, features and the report schedule.'],
  ['stats', 'Live CPU, memory, swap, load, temperatures, pressure stall, disk and per-CPU detail.'],
  ['uptime', 'Host and monitor uptimes, boot time and 7/30-day monitoring coverage.'],
  ['outages', 'Recent monitoring gaps, with 7/30-day coverage and the last 30 days day by day.'],
  ['history', 'CPU, memory, temperature and memory stall trends over a chosen window.'],
  ['compare', 'Compare a window with the window just before it.'],
  ['ping', 'Discord gateway and API latency.'],
  ['vibe', 'A playful take on the current readings.'],
  ['help', 'Commands, sampling and alerts, as a private reply.'],
] as const;
/** The picker shows the same "Owner only" marker as the README and /help. */
export const OWNER_PREFIX = 'Owner only · ';
const OWNER_COMMANDS = [
  ['diagnostics', `${OWNER_PREFIX}Bot resources, storage, delivery and Discord session status.`],
  ['snapshot', `${OWNER_PREFIX}Post a host snapshot to the report channel now.`],
  ['digest', `${OWNER_PREFIX}Preview the weekly digest for last week.`],
  ['pause', `${OWNER_PREFIX}Pause scheduled reports; sampling and alerts continue.`],
  ['resume', `${OWNER_PREFIX}Resume scheduled reports at their usual cadence.`],
  ['audit', `${OWNER_PREFIX}Recent command records with users and outcomes.`],
] as const;
type CommandName = (typeof PUBLIC_COMMANDS)[number][0] | (typeof OWNER_COMMANDS)[number][0];
const ownerNames = new Set<string>(OWNER_COMMANDS.map(([name]) => name));
const commandNames = new Set<string>([...PUBLIC_COMMANDS, ...OWNER_COMMANDS].map(([name]) => name));
/** Retired slash-command groups; stale pickers may still send them for a while. */
const legacyNames = new Set(['optiplex', 'optiplex-admin']);
/** Public commands whose answers concern only the person who asked. */
const privateNames = new Set<string>(['help', 'about', 'ping']);
export function isKnownCommand(name: string): boolean {
  return commandNames.has(name);
}
export function isRetiredCommand(name: string): boolean {
  return legacyNames.has(name);
}

/** Owner commands are left out entirely when no owner is configured. */
export function commandDefinitions(options: { owner?: boolean } = {}): SlashCommandBuilder[] {
  const owner = options.owner ?? true;
  return [...PUBLIC_COMMANDS, ...(owner ? OWNER_COMMANDS : [])].map(([name, description]) => {
    const command = new SlashCommandBuilder()
      .setName(name)
      .setDescription(description)
      .setNSFW(false);
    // Hidden from non-admins by default. This is presentation only: handleCommand still checks
    // the guild and ADMIN_ID, whatever Discord shows.
    if (ownerNames.has(name)) command.setDefaultMemberPermissions(0);
    if (name === 'history' || name === 'compare')
      command.addIntegerOption((option) =>
        option
          .setName('window')
          .setDescription(`Time window (default: ${name === 'compare' ? '24 hours' : '1 hour'}).`)
          .addChoices(
            { name: '1 hour', value: 1 },
            { name: '6 hours', value: 6 },
            { name: '24 hours', value: 24 },
            { name: '7 days', value: 168 },
            { name: '30 days', value: 720 },
            { name: '365 days', value: 8760 },
          ),
      );
    if (name === 'pause')
      command.addIntegerOption((option) =>
        option
          .setName('minutes')
          .setDescription('5–1440 minutes (default: 60).')
          .setMinValue(5)
          .setMaxValue(1440),
      );
    if (name === 'outages')
      command.addIntegerOption((option) =>
        option
          .setName('days')
          .setDescription('Window (default: 7 days).')
          .addChoices({ name: '7 days', value: 7 }, { name: '30 days', value: 30 }),
      );
    if (name === 'audit')
      command.addIntegerOption((option) =>
        option
          .setName('limit')
          .setDescription('Number of recent executions (default: 10).')
          .setMinValue(1)
          .setMaxValue(20),
      );
    return command;
  });
}

export async function registerCommands(
  manager: ApplicationCommandManager,
  guildId: string,
  options: { owner?: boolean } = {},
): Promise<void> {
  const owner = options.owner ?? true;
  const registered = await manager.fetch({ guildId });
  for (const command of commandDefinitions({ owner })) {
    const current = [...registered.values()].find(
      (item) => item.type === ApplicationCommandType.ChatInput && item.name === command.name,
    );
    const definition = command.toJSON();
    if (
      !current ||
      !current.equals(
        {
          ...definition,
          id: current.id,
          application_id: current.applicationId,
          version: current.version,
        } as APIApplicationCommand,
        true,
      )
    )
      await manager.create(definition, guildId);
  }
  // Retire only our old slash-command groups after all replacements are registered, and owner
  // commands once ADMIN_ID is blank. Fetching through this application manager scopes cleanup to
  // this bot and guild.
  for (const command of registered.values()) {
    if (
      command.type === ApplicationCommandType.ChatInput &&
      (legacyNames.has(command.name) || (!owner && ownerNames.has(command.name)))
    ) {
      await manager.delete(command.id, guildId);
    }
  }
}

export interface CommandContext {
  config: Config;
  cache: MetricsCache;
  reports: ReportControls;
  reporter: Pick<BotReporter, 'send'>;
  cooldown: Cooldown;
  manualCooldown: Cooldown;
  gatewayPing: () => number;
  historyStorage: { status(): TelemetryStatus };
  archive: Pick<HistoryReader, 'summary' | 'compare' | 'availability' | 'digest'> &
    Pick<TelemetryStore, 'recentCommands'>;
  heartbeatStatus: () => ExternalHeartbeatStatus;
  exportStatus?: () => ExportStatus | null;
  connectionStatus?: () => ConnectionStatus | null;
  channelAccess?: () => Promise<ChannelAccess>;
  auditOutcome?: (outcome: CommandOutcome) => void;
}

export async function handleCommand(
  interaction: ChatInputCommandInteraction,
  context: CommandContext,
): Promise<boolean> {
  const { config, cache, reports, reporter } = context;
  const name = interaction.commandName;
  const retired = legacyNames.has(name);
  if (!commandNames.has(name) && !retired) return false;
  async function deny(embed: EmbedBuilder, outcome: CommandOutcome = 'denied'): Promise<boolean> {
    context.auditOutcome?.(outcome);
    await interaction.reply({
      embeds: [embed],
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    return true;
  }
  if (interaction.guildId !== config.guildId) return deny(deniedEmbed('guild'));
  if (retired) return deny(replacedEmbed());
  const admin = ownerNames.has(name);
  // User-ID authorization is mandatory even if Discord grants Administrator or a command override.
  if (admin && (!config.adminId || interaction.user.id !== config.adminId))
    return deny(deniedEmbed(config.adminId ? 'owner' : 'owner-disabled'));
  // Per person and per command: /help followed by /stats is fine, /stats twice in a row is not.
  const wait = context.cooldown.take(`${interaction.user.id}:${name}`);
  if (wait) return deny(cooldownEmbed(wait), 'cooldown');
  const started = performance.now();
  await interaction.deferReply(
    admin || privateNames.has(name) ? { flags: MessageFlags.Ephemeral } : {},
  );
  const acknowledgementMs = performance.now() - started;
  const edit = async (embed: EmbedBuilder, outcome: CommandOutcome = 'ok'): Promise<boolean> => {
    context.auditOutcome?.(outcome);
    await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
    return true;
  };
  const command = name as CommandName;
  switch (command) {
    case 'about':
      return edit(aboutEmbed(config, reports.status()));
    case 'help':
      return edit(helpEmbed(config));
    case 'ping':
      return edit(pingEmbed(context.gatewayPing(), acknowledgementMs));
    case 'history':
      return edit(
        historyEmbed(
          await context.archive.summary((interaction.options.getInteger('window') ?? 1) * 60),
        ),
      );
    case 'compare':
      return edit(
        comparisonEmbed(
          await context.archive.compare((interaction.options.getInteger('window') ?? 24) * 60),
        ),
      );
    case 'outages': {
      const availability = await context.archive.availability();
      const days = interaction.options.getInteger('days') ?? 7;
      const window = availability.windows.find((value) => value.days === days);
      if (!window) throw new Error('Unsupported availability window.');
      return edit(outagesEmbed(window, availability.daily));
    }
    case 'stats':
      return edit(statsEmbed(await cache.getSnapshot(), config));
    case 'uptime':
      return edit(
        uptimeEmbed(await cache.getSnapshot(), config, await context.archive.availability()),
      );
    case 'vibe':
      return edit(vibeEmbed(await cache.getSnapshot(), config));
    case 'digest':
      // The same embed the Monday post uses, for the last complete week, as a private reply.
      return edit(digestEmbed(await context.archive.digest(lastWeekWindow(Date.now())), config));
    case 'audit':
      return edit(
        auditEmbed(context.archive.recentCommands(interaction.options.getInteger('limit') ?? 10)),
      );
    case 'pause':
      return edit(
        pausedEmbed(reports.pause(interaction.options.getInteger('minutes') ?? 60), config),
      );
    case 'resume': {
      const paused = reports.isPaused();
      reports.resume();
      return edit(resumedEmbed(config, paused));
    }
    case 'diagnostics': {
      const snapshot = await cache.getSnapshot();
      const memory = process.memoryUsage();
      return edit(
        diagnosticsEmbed(snapshot, config, {
          rss: memory.rss,
          heapUsed: memory.heapUsed,
          heapTotal: memory.heapTotal,
          gatewayMs: context.gatewayPing(),
          reports: reports.status(),
          now: Date.now(),
          historyStorage: context.historyStorage.status(),
          heartbeat: context.heartbeatStatus(),
          dashboard: context.exportStatus?.() ?? null,
          connection: context.connectionStatus?.() ?? null,
          channel: (await context.channelAccess?.()) ?? null,
        }),
      );
    }
    case 'snapshot': {
      const remaining = context.manualCooldown.take('snapshot');
      if (remaining) return edit(cooldownEmbed(remaining, true), 'cooldown');
      try {
        await reporter.send(statsEmbed(await cache.getSnapshot(), config));
        reports.lastReportAt = Date.now();
      } catch (error) {
        reports.recordFailure('manual');
        throw error;
      }
      return edit(snapshotPostedEmbed(config));
    }
    default: {
      const unhandled: never = command;
      throw new Error(`Unhandled command ${String(unhandled)}.`);
    }
  }
}
