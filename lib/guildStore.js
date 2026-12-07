'use strict';

// 每伺服器設定儲存——用 guild.id 當 key，讓同一個 bot 可以在不同伺服器
// 各自設定不同的記錄頻道，而不是全部伺服器共用 config.json 裡寫死的
// 同一個頻道 ID。

const fs = require('fs');
const path = require('path');

const STORE_PATH = path.join(__dirname, '..', 'guildConfig.json');

function loadAll() {
  try {
    return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function saveAll(all) {
  fs.writeFileSync(STORE_PATH, JSON.stringify(all, null, 2));
}

function getGuildConfig(guildId) {
  return loadAll()[guildId] || {};
}

function setGuildConfig(guildId, patch) {
  const all = loadAll();
  all[guildId] = { ...(all[guildId] || {}), ...patch };
  saveAll(all);
  return all[guildId];
}

module.exports = { getGuildConfig, setGuildConfig };
