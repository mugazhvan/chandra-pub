const fs = require('fs');
const path = require('path');
const { isSafePublicUrl } = require('./security');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const FAV_FILE = path.join(DATA_DIR, 'favorites.json');

let store = null;

function loadStore() {
  if (store) return store;
  try {
    if (fs.existsSync(FAV_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(FAV_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        store = parsed;
        return store;
      }
    }
  } catch (err) {
    console.warn('⚠️ Failed to load favorites.json, starting fresh:', err.message);
  }
  store = {};
  return store;
}

function saveStore() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${FAV_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, FAV_FILE);
  } catch (err) {
    console.warn('⚠️ Failed to save favorites.json:', err.message);
  }
}

function canonicalTrackKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = u.pathname.slice(1).split('/')[0];
      if (id) return `yt:${id}`;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
      const v = u.searchParams.get('v');
      if (v) return `yt:${v}`;
    }
    return `${host}${u.pathname}`.toLowerCase();
  } catch {
    return String(rawUrl || '').toLowerCase();
  }
}

function getFavorites(userId) {
  const data = loadStore();
  return Array.isArray(data[userId]) ? data[userId] : [];
}

function addFavorite(userId, song) {
  if (!song?.url || !isSafePublicUrl(song.url)) {
    return { ok: false, reason: 'Invalid or unsupported track URL.' };
  }
  const data = loadStore();
  const list = Array.isArray(data[userId]) ? [...data[userId]] : [];
  const incomingKey = canonicalTrackKey(song.url);

  const existingIndex = list.findIndex((item) => canonicalTrackKey(item.url) === incomingKey);
  if (existingIndex !== -1) {
    return { ok: false, reason: 'already_exists', existingIndex, entry: list[existingIndex] };
  }

  const entry = {
    name: String(song.name || 'Unknown Track').slice(0, 100),
    url: String(song.url),
    duration: String(song.formattedDuration || (song.isLive ? 'LIVE' : '')),
    durationSec: Number.isFinite(Number(song.duration)) ? Number(song.duration) : 0,
    artist: song.uploader?.name ? String(song.uploader.name).slice(0, 80) : '',
    thumbnail: song.thumbnail && isSafePublicUrl(song.thumbnail) ? String(song.thumbnail) : '',
    addedAt: Date.now(),
  };

  list.unshift(entry);
  data[userId] = list;
  saveStore();
  return { ok: true, entry, count: list.length };
}

function removeFavorite(userId, urlOrIndex) {
  const data = loadStore();
  const list = Array.isArray(data[userId]) ? [...data[userId]] : [];
  if (!list.length) return { ok: false };

  let idx = -1;
  if (typeof urlOrIndex === 'number') {
    idx = urlOrIndex;
  } else {
    idx = list.findIndex((item) => item.url === urlOrIndex);
  }

  if (idx < 0 || idx >= list.length) {
    return { ok: false };
  }

  const [removed] = list.splice(idx, 1);
  data[userId] = list;
  saveStore();
  return { ok: true, removed };
}

function clearFavorites(userId) {
  const data = loadStore();
  const count = Array.isArray(data[userId]) ? data[userId].length : 0;
  delete data[userId];
  saveStore();
  return count;
}

module.exports = {
  getFavorites,
  addFavorite,
  removeFavorite,
  clearFavorites,
};
