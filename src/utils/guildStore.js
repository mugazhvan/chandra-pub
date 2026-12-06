const fs = require('fs');
const path = require('path');
const { isSafePublicUrl, sanitizeQuery } = require('./security');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const STORE_FILE = path.join(DATA_DIR, 'guild-settings.json');
const MAX_PRESETS_PER_GUILD = 25;
const MAX_TRACKS_PER_PRESET = 50;

let store = null;

function loadStore() {
  if (store) return store;
  try {
    if (fs.existsSync(STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        store = parsed;
        return store;
      }
    }
  } catch (err) {
    console.warn('⚠️ Failed to load guild-settings.json, starting fresh:', err.message);
  }
  store = {};
  return store;
}

function saveStore() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${STORE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, STORE_FILE);
  } catch (err) {
    console.warn('⚠️ Failed to save guild-settings.json:', err.message);
  }
}

function ensureGuild(guildId) {
  const data = loadStore();
  if (!data[guildId] || typeof data[guildId] !== 'object') {
    data[guildId] = { mode247: false, presets: {} };
  }
  if (!data[guildId].presets || typeof data[guildId].presets !== 'object') {
    data[guildId].presets = {};
  }
  return data[guildId];
}

function is247Enabled(guildId) {
  return Boolean(loadStore()[guildId]?.mode247);
}

function toggle247(guildId) {
  const guild = ensureGuild(guildId);
  guild.mode247 = !guild.mode247;
  saveStore();
  return guild.mode247;
}

function normalizePresetKey(name) {
  return sanitizeQuery(name).slice(0, 40).toLowerCase();
}

function getPresets(guildId) {
  const guild = ensureGuild(guildId);
  return Object.values(guild.presets);
}

function getPreset(guildId, name) {
  const guild = ensureGuild(guildId);
  const key = normalizePresetKey(name);
  return key ? guild.presets[key] || null : null;
}

function addTrackToPreset(guildId, rawName, song, userId) {
  if (!song?.url || !isSafePublicUrl(song.url)) {
    return { ok: false, reason: 'Invalid or unsupported track URL.' };
  }

  const displayName = sanitizeQuery(rawName).slice(0, 40);
  const key = displayName.toLowerCase();
  if (!key) {
    return { ok: false, reason: 'Please provide a valid preset name.' };
  }

  const guild = ensureGuild(guildId);
  let preset = guild.presets[key];

  if (!preset) {
    if (Object.keys(guild.presets).length >= MAX_PRESETS_PER_GUILD) {
      return { ok: false, reason: `Server limit reached (${MAX_PRESETS_PER_GUILD} presets). Delete one first.` };
    }
    preset = {
      name: displayName,
      createdBy: userId,
      tracks: [],
    };
    guild.presets[key] = preset;
  }

  if (preset.tracks.some((t) => t.url === song.url)) {
    return { ok: false, reason: `**${song.name}** is already in preset **${preset.name}**.` };
  }

  if (preset.tracks.length >= MAX_TRACKS_PER_PRESET) {
    return { ok: false, reason: `Preset **${preset.name}** is full (${MAX_TRACKS_PER_PRESET} tracks max).` };
  }

  preset.tracks.push({
    name: String(song.name || 'Unknown Track').slice(0, 100),
    url: String(song.url),
    duration: String(song.formattedDuration || (song.isLive ? 'LIVE' : '')),
    durationSec: Number.isFinite(Number(song.duration)) ? Number(song.duration) : 0,
    artist: song.uploader?.name ? String(song.uploader.name).slice(0, 80) : '',
    thumbnail: song.thumbnail && isSafePublicUrl(song.thumbnail) ? String(song.thumbnail) : '',
  });

  saveStore();
  return { ok: true, preset };
}

function deletePreset(guildId, rawName) {
  const guild = ensureGuild(guildId);
  const key = normalizePresetKey(rawName);
  const existing = key ? guild.presets[key] : null;
  if (!existing) return { ok: false };
  delete guild.presets[key];
  saveStore();
  return { ok: true, deleted: existing };
}

module.exports = {
  is247Enabled,
  toggle247,
  getPresets,
  getPreset,
  addTrackToPreset,
  deletePreset,
};
