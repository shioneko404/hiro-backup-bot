'use strict';

require('dotenv').config();
// 魔女聊天的共用設定（Gemini 金鑰等）放在另一個檔案，.env 的 WITCH_CHAT_ENV 指向它
if (process.env.WITCH_CHAT_ENV) require('dotenv').config({ path: process.env.WITCH_CHAT_ENV });
const {
  Client,
  GatewayIntentBits,
  PermissionsBitField,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  SlashCommandBuilder,
  REST,
  Routes,
  AuditLogEvent,
  ChannelType,
  PermissionFlagsBits,
  InteractionContextType,
} = require('discord.js');
const config = require('./config.json');
const snap = require('./lib/snapshot');
const { getGuildConfig, setGuildConfig } = require('./lib/guildStore');
const { createWitchChat } = require('./lib/witchChat');
const { login } = require('./lib/login');

// GuildMessages＋MessageContent 是聊天功能用的（被 @ 或回覆時讀對話），有填 Gemini 金鑰才要求
const chatOn = Boolean(process.env.GEMINI_CHAT_API_KEY);
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildModeration,
    ...(chatOn ? [GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] : []),
  ],
});
const chat = createWitchChat(client, { dir: __dirname, names: ['希羅', '二階堂希羅'], actionRate: 0.2 });

// --- helpers -----------------------------------------------------------------
function isAdmin(member) {
  if (!member) return false;
  return (
    member.permissions.has(PermissionsBitField.Flags.Administrator) ||
    member.permissions.has(PermissionsBitField.Flags.ManageGuild)
  );
}

// 每個伺服器各自的警報頻道（/hiro-setup 設定）。config.json 的 logChannelId
// 只當作舊設定的備援，而且只在那個頻道屬於這個伺服器時才用。
function resolveLog(guildId) {
  const g = getGuildConfig(guildId);
  if (g.logChannelId) return { channelId: g.logChannelId, alertRoleId: g.alertRoleId || '' };
  if (g.logDisabled || !config.logChannelId) return null;
  const legacy = client.channels.cache.get(config.logChannelId);
  if (legacy && legacy.guildId === guildId) {
    return { channelId: config.logChannelId, alertRoleId: config.alertRoleId || '' };
  }
  return null;
}

async function logAlert(guild, embed, components) {
  const log = resolveLog(guild.id);
  if (!log) return;
  try {
    // guild.channels.fetch 只會抓到「這個伺服器」的頻道，不會誤發到別的伺服器
    const ch = await guild.channels.fetch(log.channelId);
    if (ch?.isTextBased()) {
      const content = log.alertRoleId ? `<@&${log.alertRoleId}>` : '';
      await ch.send({
        content,
        embeds: [embed],
        components: components ?? [],
        allowedMentions: { roles: log.alertRoleId ? [log.alertRoleId] : [] },
      });
    }
  } catch {
    /* logging must never break the bot */
  }
}

// 快照檔名開頭就是伺服器 ID；只允許還原「自己伺服器」的快照，
// 避免別的伺服器用檔名把你的伺服器結構還原到他們那邊。
function snapshotBelongsTo(file, guildId) {
  return typeof file === 'string' && file.startsWith(`${guildId}_`) && !/[\\/]/.test(file);
}

async function takeSnapshot(guild, trigger) {
  const snapshot = snap.captureGuild(guild);
  const file = snap.saveSnapshot(snapshot, config.maxSnapshots);
  console.log(
    `[snapshot] ${guild.name}: ${snapshot.roleCount} 身分組 / ${snapshot.channelCount} 頻道 (${trigger}) → ${file}`
  );
  return { snapshot, file };
}

// --- mass-delete detection ---------------------------------------------------
// Sliding window per guild+actor: N deletions within the window → alert.
const deleteWindows = new Map(); // key: `${guildId}:${actorId}` → number[]

async function recordDeletion(guild, actorId, kind, targetName) {
  const key = `${guild.id}:${actorId}`;
  const now = Date.now();
  const arr = (deleteWindows.get(key) || []).filter(
    (t) => now - t < config.massDeleteWindowMs
  );
  arr.push(now);
  deleteWindows.set(key, arr);

  if (arr.length === config.massDeleteThreshold) {
    // fire once when threshold is first crossed
    const actor = await client.users.fetch(actorId).catch(() => null);
    const embed = new EmbedBuilder()
      .setColor(0xe24b4a)
      .setTitle('🚨 二階堂ヒロ — 偵測到大量刪除')
      .setDescription(
        `**${actor ? `${actor.tag} (${actorId})` : actorId}** 在 ${
          config.massDeleteWindowMs / 1000
        } 秒內刪除了 ${config.massDeleteThreshold}+ 個結構（可能是被盜帳號或內部破壞）。\n請立即確認，必要時用 \`/hiro restore\` 還原。`
      )
      .addFields({ name: '最近一筆', value: `${kind}：${targetName}` })
      .setTimestamp();
    await logAlert(guild, embed);
  }
}

// Resolve who performed a deletion via the audit log.
async function resolveActor(guild, auditType, targetId) {
  try {
    const logs = await guild.fetchAuditLogs({ type: auditType, limit: 5 });
    const entry = logs.entries.find(
      (e) => e.target?.id === targetId || e.targetId === targetId
    );
    return entry?.executor?.id ?? null;
  } catch {
    return null;
  }
}

client.on('channelDelete', async (channel) => {
  if (!channel.guild) return;
  const actorId = await resolveActor(
    channel.guild,
    AuditLogEvent.ChannelDelete,
    channel.id
  );
  if (actorId && actorId !== client.user.id) {
    await recordDeletion(channel.guild, actorId, '頻道', channel.name);
  }
});

client.on('roleDelete', async (role) => {
  const actorId = await resolveActor(
    role.guild,
    AuditLogEvent.RoleDelete,
    role.id
  );
  if (actorId && actorId !== client.user.id) {
    await recordDeletion(role.guild, actorId, '身分組', role.name);
  }
});

// --- slash commands ----------------------------------------------------------
const hiroCommand = new SlashCommandBuilder()
  .setName('hiro')
  .setDescription('伺服器結構快照與還原（需管理伺服器權限）')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((s) =>
    s.setName('snapshot').setDescription('立即拍一張伺服器結構快照')
  )
  .addSubcommand((s) =>
    s.setName('list').setDescription('列出目前保存的快照')
  )
  .addSubcommand((s) =>
    s
      .setName('restore')
      .setDescription('用快照還原缺失的頻道/身分組（不會刪除現有結構）')
      .addStringOption((o) =>
        o
          .setName('file')
          .setDescription('要還原的快照檔名（留空=最新一張）')
          .setRequired(false)
      )
  );

const hiroSetupCommand = new SlashCommandBuilder()
  .setName('hiro-setup')
  .setDescription('設定希羅在這個伺服器發警報的頻道（需管理伺服器權限）')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((s) =>
    s
      .setName('set')
      .setDescription('指定警報頻道：偵測到大量刪除頻道/身分組時發在這裡')
      .addChannelOption((o) =>
        o
          .setName('頻道')
          .setDescription('要發警報的文字頻道（建議只有管理員看得到）')
          .addChannelTypes(ChannelType.GuildText)
          .setRequired(true)
      )
      .addRoleOption((o) =>
        o.setName('通知身分組').setDescription('發警報時要標註的身分組（可不填）')
      )
  )
  .addSubcommand((s) => s.setName('off').setDescription('停止在這個伺服器發警報（快照照常拍）'))
  .addSubcommand((s) => s.setName('status').setDescription('查看目前的警報頻道設定'));

async function registerCommands() {
  try {
    const rest = new REST({ version: '10' }).setToken(
      process.env.DISCORD_TOKEN
    );
    await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), {
      body: [hiroCommand.toJSON(), hiroSetupCommand.toJSON()],
    });
    console.log('已註冊斜線指令：/hiro /hiro-setup');
  } catch (err) {
    console.error('註冊指令失敗：', err.message);
  }
}

// Pending restore confirmations: messageId → { guildId, file }
const pendingRestores = new Map();

// --- 聊天（只在開放的伺服器、被 @ 或被回覆時）------------------------------------
client.on('messageCreate', (message) => {
  chat.handle(message);
});

client.on('interactionCreate', async (interaction) => {
  try {
    // restore confirmation button
    if (
      interaction.isButton() &&
      interaction.customId.startsWith('hiro_restore_confirm:')
    ) {
      if (!isAdmin(interaction.member)) {
        return interaction.reply({
          content: '只有管理員可以執行還原。',
          ephemeral: true,
        });
      }
      const file = interaction.customId.split(':')[1];
      if (!snapshotBelongsTo(file, interaction.guildId)) {
        return interaction.reply({ content: '這不是這個伺服器的快照。', ephemeral: true });
      }
      await interaction.update({
        content: '⏳ 二階堂ヒロ 死に戻り 執行中……',
        components: [],
      });
      let snapshot;
      try {
        snapshot = snap.loadSnapshot(file);
      } catch {
        return interaction.editReply('❌ 找不到該快照檔，可能已被清除。');
      }
      const result = await snap.restoreGuild(interaction.guild, snapshot);
      const embed = new EmbedBuilder()
        .setColor(0x1d9e75)
        .setTitle('⏪ 二階堂ヒロ — 還原完成')
        .setDescription(`已從快照「${file}」還原缺失的結構。`)
        .addFields(
          { name: '重建身分組', value: `${result.rolesCreated}`, inline: true },
          { name: '重建頻道', value: `${result.channelsCreated}`, inline: true },
          {
            name: '失敗項目',
            value:
              result.errors.length > 0
                ? result.errors.slice(0, 5).join('\n').slice(0, 1000)
                : '無',
          }
        )
        .setTimestamp();
      await interaction.editReply({ content: '', embeds: [embed] });
      return;
    }
    if (
      interaction.isButton() &&
      interaction.customId === 'hiro_restore_cancel'
    ) {
      return interaction.update({ content: '已取消還原。', components: [] });
    }

    if (
      !interaction.isChatInputCommand() ||
      !['hiro', 'hiro-setup'].includes(interaction.commandName)
    ) {
      return;
    }
    if (!interaction.inGuild()) {
      return interaction.reply({ content: '這個指令只能在伺服器裡使用。', ephemeral: true });
    }
    if (!isAdmin(interaction.member)) {
      return interaction.reply({
        content: '你需要「管理伺服器」權限才能使用這個指令。',
        ephemeral: true,
      });
    }

    const sub = interaction.options.getSubcommand();

    if (interaction.commandName === 'hiro-setup') {
      if (sub === 'set') {
        const channel = interaction.options.getChannel('頻道', true);
        const role = interaction.options.getRole('通知身分組');
        const perms = channel.permissionsFor(interaction.guild.members.me);
        const missing = [
          [PermissionFlagsBits.ViewChannel, '檢視頻道'],
          [PermissionFlagsBits.SendMessages, '傳送訊息'],
          [PermissionFlagsBits.EmbedLinks, '嵌入連結'],
        ]
          .filter(([p]) => !perms?.has(p))
          .map(([, n]) => n);
        if (missing.length > 0) {
          return interaction.reply({
            content: `我在 ${channel} 缺少這些權限：${missing.join('、')}。請先調整頻道權限再設定一次。`,
            ephemeral: true,
          });
        }
        setGuildConfig(interaction.guildId, {
          logChannelId: channel.id,
          alertRoleId: role && role.id !== interaction.guildId ? role.id : '',
          logDisabled: false,
        });
        const auditOk = interaction.guild.members.me.permissions.has(
          PermissionFlagsBits.ViewAuditLog
        );
        return interaction.reply({
          content:
            `✅ 警報頻道設為 ${channel}${role ? `，會標註 ${role}` : ''}。\n` +
            '有人在短時間內大量刪除頻道或身分組時，我會在這裡通知，並附上還原方式。' +
            (auditOk
              ? ''
              : '\n⚠️ 我沒有「檢視審核紀錄」權限，查不到是誰刪的，警報不會觸發。請幫我加上這個權限。'),
          ephemeral: true,
        });
      }
      if (sub === 'off') {
        setGuildConfig(interaction.guildId, { logChannelId: '', alertRoleId: '', logDisabled: true });
        return interaction.reply({
          content: '已停止在這個伺服器發警報（快照照常每 6 小時拍一次）。要恢復請用 `/hiro-setup set`。',
          ephemeral: true,
        });
      }
      const log = resolveLog(interaction.guildId);
      return interaction.reply({
        content: log
          ? `警報頻道：<#${log.channelId}>\n標註身分組：${log.alertRoleId ? `<@&${log.alertRoleId}>` : '無'}`
          : '這個伺服器還沒設定警報頻道。用 `/hiro-setup set` 設定。',
        ephemeral: true,
        allowedMentions: { parse: [] },
      });
    }

    if (sub === 'snapshot') {
      await interaction.deferReply({ ephemeral: true });
      const { snapshot, file } = await takeSnapshot(
        interaction.guild,
        'manual'
      );
      return interaction.editReply(
        `📸 已拍下快照：**${file}**\n身分組 ${snapshot.roleCount} 個、頻道 ${snapshot.channelCount} 個。`
      );
    }

    if (sub === 'list') {
      const list = snap.listSnapshots(interaction.guildId);
      if (list.length === 0) {
        return interaction.reply({
          content: '目前沒有任何快照。用 `/hiro snapshot` 拍一張。',
          ephemeral: true,
        });
      }
      const lines = list
        .map(
          (s, i) =>
            `**${i + 1}.** \`${s.file}\`\n　${new Date(
              s.capturedAt
            ).toLocaleString('zh-TW')} · ${s.roleCount} 身分組 / ${
              s.channelCount
            } 頻道`
        )
        .join('\n');
      const embed = new EmbedBuilder()
        .setColor(0x378add)
        .setTitle('🗂️ 二階堂ヒロ — 快照清單')
        .setDescription(lines.slice(0, 4000))
        .setTimestamp();
      return interaction.reply({ embeds: [embed], ephemeral: true });
    }

    if (sub === 'restore') {
      const requested = interaction.options.getString('file');
      if (requested && !snapshotBelongsTo(requested, interaction.guildId)) {
        return interaction.reply({
          content: '只能還原這個伺服器自己的快照。用 `/hiro list` 查看可用快照。',
          ephemeral: true,
        });
      }
      const file = requested || snap.getLatestSnapshotFile(interaction.guildId);
      if (!file) {
        return interaction.reply({
          content: '沒有可用的快照。',
          ephemeral: true,
        });
      }
      let snapshot;
      try {
        snapshot = snap.loadSnapshot(file);
      } catch {
        return interaction.reply({
          content: `找不到快照檔「${file}」。用 \`/hiro list\` 查看可用快照。`,
          ephemeral: true,
        });
      }
      const embed = new EmbedBuilder()
        .setColor(0xfab219)
        .setTitle('⚠️ 確認還原')
        .setDescription(
          `即將從快照「${file}」還原**缺失**的結構。\n這只會**新增**不存在的頻道/身分組，不會刪除或覆蓋現有的東西。\n\n快照內容：身分組 ${snapshot.roleCount} 個、頻道 ${snapshot.channelCount} 個（${new Date(
            snapshot.capturedAt
          ).toLocaleString('zh-TW')}）`
        );
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`hiro_restore_confirm:${file}`)
          .setLabel('確認還原')
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId('hiro_restore_cancel')
          .setLabel('取消')
          .setStyle(ButtonStyle.Secondary)
      );
      return interaction.reply({
        embeds: [embed],
        components: [row],
        ephemeral: true,
      });
    }
  } catch (err) {
    console.error('interaction handler error:', err);
  }
});

// --- scheduled snapshots -----------------------------------------------------
async function scheduledSnapshotAll() {
  for (const guild of client.guilds.cache.values()) {
    try {
      await takeSnapshot(guild, 'scheduled');
    } catch (err) {
      console.error(`定期快照失敗（${guild.name}）：`, err.message);
    }
  }
}

// 新加入的伺服器先拍一張快照，之後才有東西可以還原。
client.on('guildCreate', (guild) => {
  setTimeout(() => {
    takeSnapshot(guild, 'joined').catch((err) =>
      console.error(`加入伺服器後快照失敗（${guild.name}）：`, err.message)
    );
  }, 30_000);
});

client.once('clientReady', async () => {
  console.log(`二階堂ヒロ 已登入：${client.user.tag}`);
  await registerCommands();
  // first snapshot shortly after boot, then on the configured interval
  setTimeout(() => scheduledSnapshotAll(), 30_000);
  setInterval(
    scheduledSnapshotAll,
    config.snapshotIntervalHours * 60 * 60 * 1000
  );
});

process.on('unhandledRejection', (err) => console.error('未處理的 Promise 錯誤：', err));

login(client, process.env.DISCORD_TOKEN);
