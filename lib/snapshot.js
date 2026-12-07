'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ChannelType, PermissionsBitField } = require('discord.js');

const SNAPSHOT_DIR = path.join(__dirname, '..', 'snapshots');

function ensureDir() {
  if (!fs.existsSync(SNAPSHOT_DIR)) {
    fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  }
}

// Thread channels are transient conversation strands, not server structure —
// they have no permissionOverwrites and shouldn't be snapshotted/restored.
const THREAD_TYPES = new Set([
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
  ChannelType.AnnouncementThread,
]);

// Serialize a channel's per-role/per-member permission overwrites.
function serializeOverwrites(channel) {
  const owCache = channel.permissionOverwrites?.cache;
  if (!owCache) return [];
  return owCache.map((ow) => ({
    id: ow.id,
    type: ow.type, // 0 = role, 1 = member
    allow: ow.allow.bitfield.toString(),
    deny: ow.deny.bitfield.toString(),
  }));
}

/**
 * Capture the full structural state of a guild: roles, channels (with
 * category nesting, topics, positions), and permission overwrites.
 * Deliberately does NOT capture message content — Discord doesn't allow
 * restoring deleted messages, and structure is what a restore can rebuild.
 */
function captureGuild(guild) {
  const roles = guild.roles.cache
    .filter((r) => r.id !== guild.id) // skip @everyone (can't recreate)
    .sort((a, b) => b.position - a.position)
    .map((r) => ({
      id: r.id,
      name: r.name,
      color: r.color,
      hoist: r.hoist,
      position: r.position,
      permissions: r.permissions.bitfield.toString(),
      mentionable: r.mentionable,
      managed: r.managed, // managed roles (bot/integration) can't be recreated
    }));

  const channels = guild.channels.cache
    .filter((ch) => !THREAD_TYPES.has(ch.type))
    .sort((a, b) => a.rawPosition - b.rawPosition)
    .map((ch) => ({
      id: ch.id,
      name: ch.name,
      type: ch.type,
      parentId: ch.parentId,
      position: ch.rawPosition,
      topic: ch.topic ?? null,
      nsfw: ch.nsfw ?? false,
      bitrate: ch.bitrate ?? null,
      userLimit: ch.userLimit ?? null,
      rateLimitPerUser: ch.rateLimitPerUser ?? null,
      overwrites: serializeOverwrites(ch),
    }));

  return {
    version: 1,
    guildId: guild.id,
    guildName: guild.name,
    capturedAt: new Date().toISOString(),
    roleCount: roles.length,
    channelCount: channels.length,
    roles,
    channels,
  };
}

function saveSnapshot(snapshot, maxSnapshots) {
  ensureDir();
  const stamp = snapshot.capturedAt.replace(/[:.]/g, '-');
  const file = path.join(
    SNAPSHOT_DIR,
    `${snapshot.guildId}_${stamp}.json`
  );
  fs.writeFileSync(file, JSON.stringify(snapshot, null, 2));
  pruneOld(snapshot.guildId, maxSnapshots);
  return path.basename(file);
}

// Keep only the newest `maxSnapshots` files per guild.
function pruneOld(guildId, maxSnapshots) {
  ensureDir();
  const files = fs
    .readdirSync(SNAPSHOT_DIR)
    .filter((f) => f.startsWith(`${guildId}_`) && f.endsWith('.json'))
    .sort()
    .reverse();
  for (const stale of files.slice(maxSnapshots)) {
    try {
      fs.unlinkSync(path.join(SNAPSHOT_DIR, stale));
    } catch {
      /* ignore */
    }
  }
}

function listSnapshots(guildId) {
  ensureDir();
  return fs
    .readdirSync(SNAPSHOT_DIR)
    .filter((f) => f.startsWith(`${guildId}_`) && f.endsWith('.json'))
    .sort()
    .reverse()
    .map((f) => {
      try {
        const data = JSON.parse(
          fs.readFileSync(path.join(SNAPSHOT_DIR, f), 'utf8')
        );
        return {
          file: f,
          capturedAt: data.capturedAt,
          roleCount: data.roleCount,
          channelCount: data.channelCount,
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function loadSnapshot(file) {
  const full = path.join(SNAPSHOT_DIR, path.basename(file));
  return JSON.parse(fs.readFileSync(full, 'utf8'));
}

function getLatestSnapshotFile(guildId) {
  const list = listSnapshots(guildId);
  return list[0]?.file ?? null;
}

/**
 * Restore MISSING structure from a snapshot: recreates roles and channels
 * that no longer exist, rebuilding categories first so children can nest.
 * Non-destructive — it never deletes anything that currently exists, only
 * adds back what's gone. Returns a summary of what was recreated.
 */
async function restoreGuild(guild, snapshot) {
  const summary = { rolesCreated: 0, channelsCreated: 0, errors: [] };

  // --- roles (skip managed + ones that still exist by name) ---
  const existingRoleNames = new Set(guild.roles.cache.map((r) => r.name));
  // recreate from lowest to highest so hierarchy ends up sensible
  const rolesToCreate = [...snapshot.roles]
    .filter((r) => !r.managed && !existingRoleNames.has(r.name))
    .sort((a, b) => a.position - b.position);

  for (const r of rolesToCreate) {
    try {
      await guild.roles.create({
        name: r.name,
        color: r.color,
        hoist: r.hoist,
        mentionable: r.mentionable,
        permissions: BigInt(r.permissions),
        reason: 'ヒロ 死に戻り：還原缺失身分組',
      });
      summary.rolesCreated += 1;
    } catch (err) {
      summary.errors.push(`身分組「${r.name}」：${err.message}`);
    }
  }

  // Map snapshot role IDs → current role (by name) for overwrite rebinding.
  const roleByName = new Map(guild.roles.cache.map((r) => [r.name, r]));
  const snapshotRoleName = new Map(snapshot.roles.map((r) => [r.id, r.name]));

  // --- categories first, then other channels ---
  const existingChannelKey = new Set(
    guild.channels.cache.map((c) => `${c.type}:${c.name}`)
  );
  const categories = snapshot.channels.filter(
    (c) => c.type === ChannelType.GuildCategory
  );
  const nonCategories = snapshot.channels.filter(
    (c) => c.type !== ChannelType.GuildCategory
  );

  // Track newly created category names → id for parenting.
  const categoryIdByName = new Map();
  for (const c of guild.channels.cache.values()) {
    if (c.type === ChannelType.GuildCategory) {
      categoryIdByName.set(c.name, c.id);
    }
  }
  const snapshotCategoryName = new Map(
    categories.map((c) => [c.id, c.name])
  );

  function buildOverwrites(ch) {
    const out = [];
    for (const ow of ch.overwrites) {
      if (ow.type === 0) {
        // role overwrite — @everyone maps to guild.id, others by name
        let targetId = ow.id;
        if (ow.id !== snapshot.guildId) {
          const name = snapshotRoleName.get(ow.id);
          const role = name ? roleByName.get(name) : null;
          if (!role) continue; // role couldn't be recreated; skip its overwrite
          targetId = role.id;
        } else {
          targetId = guild.id;
        }
        out.push({
          id: targetId,
          allow: BigInt(ow.allow),
          deny: BigInt(ow.deny),
        });
      }
      // member overwrites (type 1) are skipped — the member may not be present
    }
    return out;
  }

  for (const c of categories) {
    if (existingChannelKey.has(`${c.type}:${c.name}`)) continue;
    try {
      const created = await guild.channels.create({
        name: c.name,
        type: ChannelType.GuildCategory,
        permissionOverwrites: buildOverwrites(c),
        reason: 'ヒロ 死に戻り：還原缺失分類',
      });
      categoryIdByName.set(c.name, created.id);
      summary.channelsCreated += 1;
    } catch (err) {
      summary.errors.push(`分類「${c.name}」：${err.message}`);
    }
  }

  for (const c of nonCategories) {
    if (existingChannelKey.has(`${c.type}:${c.name}`)) continue;
    try {
      const parentName = c.parentId
        ? snapshotCategoryName.get(c.parentId)
        : null;
      const parentId = parentName
        ? categoryIdByName.get(parentName)
        : undefined;
      const opts = {
        name: c.name,
        type: c.type,
        parent: parentId,
        permissionOverwrites: buildOverwrites(c),
        reason: 'ヒロ 死に戻り：還原缺失頻道',
      };
      if (c.topic) opts.topic = c.topic;
      if (typeof c.nsfw === 'boolean') opts.nsfw = c.nsfw;
      if (c.bitrate) opts.bitrate = c.bitrate;
      if (c.userLimit) opts.userLimit = c.userLimit;
      if (c.rateLimitPerUser) opts.rateLimitPerUser = c.rateLimitPerUser;
      await guild.channels.create(opts);
      summary.channelsCreated += 1;
    } catch (err) {
      summary.errors.push(`頻道「${c.name}」：${err.message}`);
    }
  }

  return summary;
}

module.exports = {
  captureGuild,
  saveSnapshot,
  listSnapshots,
  loadSnapshot,
  getLatestSnapshotFile,
  restoreGuild,
  SNAPSHOT_DIR,
};
