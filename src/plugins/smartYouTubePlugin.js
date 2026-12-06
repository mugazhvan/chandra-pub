const { ExtractorPlugin, PlayableExtractorPlugin, DisTubeError, Song, Playlist } = require('distube');
const { YouTubePlugin } = require('@distube/youtube');
const { resolveCookiesFile, runYtDlpWithFallback, getYtDlpStreamUrl } = require('./ytdlpHelper');
const { isSafePublicUrl, sanitizeErrorMessage } = require('../utils/security');

const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MAX = 100;
const searchCache = new Map();
const urlMetadataCache = new Map();

function toSongInfo(song) {
  return {
    source: song.source || 'youtube',
    playFromSource: true,
    id: song.id,
    name: song.name,
    url: song.url,
    isLive: song.isLive,
    thumbnail: song.thumbnail,
    duration: song.duration,
    views: song.views,
    likes: song.likes,
    uploader: song.uploader,
  };
}

function getCachedFrom(cache, key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.songInfo;
}

function setCachedIn(cache, key, song) {
  if (!song || !key) return;
  if (cache.size >= SEARCH_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, {
    songInfo: toSongInfo(song),
    expiresAt: Date.now() + SEARCH_CACHE_TTL_MS,
  });
}

function parseDurationToSeconds(formatted) {
  if (typeof formatted === 'number') return formatted;
  if (!formatted || typeof formatted !== 'string' || /live/i.test(formatted)) return 0;
  const parts = formatted.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

/**
 * Pre-seed urlMetadataCache from saved Favorite/Preset metadata so DisTube
 * skips heavy YouTube HTML/JS metadata parsing and goes straight to streaming.
 */
function seedSongMetadataCache(entry) {
  if (!entry?.url || !isSafePublicUrl(entry.url)) return;
  if (getCachedFrom(urlMetadataCache, entry.url)) return;
  const durationSec = Number.isFinite(Number(entry.durationSec))
    ? Number(entry.durationSec)
    : parseDurationToSeconds(entry.duration);

  setCachedIn(urlMetadataCache, entry.url, {
    source: entry.url.includes('soundcloud.com') ? 'soundcloud' : 'youtube',
    playFromSource: true,
    id: entry.url,
    name: entry.name || 'Unknown Track',
    url: entry.url,
    isLive: /^live$/i.test(String(entry.duration || '')),
    thumbnail: entry.thumbnail || undefined,
    duration: durationSec,
    uploader: entry.artist ? { name: entry.artist } : undefined,
  });
}

function getCachedSearch(key) {
  return getCachedFrom(searchCache, key);
}

function setCachedSearch(key, song) {
  setCachedIn(searchCache, key, song);
  if (song?.url) setCachedIn(urlMetadataCache, song.url, song);
}

function formatBotCheckError(err) {
  const msg = sanitizeErrorMessage(err?.message || 'Failed to extract audio stream');
  if (/confirm you.?re not a bot|sign in/i.test(msg)) {
    const hasCookies = Boolean(resolveCookiesFile());
    return new Error(
      hasCookies
        ? 'YouTube expired/rejected your cookies on this server IP ("Sign in to confirm you\'re not a bot"). Re-export a fresh Incognito cookies.txt (and avoid using it from your PC).'
        : 'YouTube blocked this server IP ("Sign in to confirm you\'re not a bot"). Upload cookies.txt or cookies.json to your bot root folder.'
    );
  }
  return new Error(msg);
}

function buildPlaylistOrSong(plugin, info, fallbackUrl, defaultSource, options) {
  if (Array.isArray(info.entries)) {
    if (info.entries.length === 0) {
      throw new DisTubeError('YTDLP_ERROR', 'The playlist is empty');
    }
    return new Playlist(
      {
        source: defaultSource,
        id: String(info.id),
        name: info.title || 'Playlist',
        url: info.webpage_url || fallbackUrl,
        thumbnail: info.thumbnails?.[0]?.url,
        songs: info.entries.map((entry) => mapYtDlpSong(plugin, entry, options)),
      },
      options
    );
  }
  return mapYtDlpSong(plugin, info, options);
}

function mapYtDlpSong(plugin, info, options) {
  return new Song(
    {
      plugin,
      source: info.extractor?.toLowerCase().includes('youtube') ? 'youtube' : info.extractor || 'ytdlp',
      playFromSource: true,
      id: String(info.id),
      name: info.title || info.fulltitle || 'Unknown Track',
      url:
        info.webpage_url ||
        info.original_url ||
        (info.url?.startsWith('http') ? info.url : info.id ? `https://www.youtube.com/watch?v=${info.id}` : undefined),
      isLive: Boolean(info.is_live),
      thumbnail: info.thumbnail || info.thumbnails?.[0]?.url,
      duration: info.is_live ? 0 : Number(info.duration) || 0,
      uploader: {
        name: info.uploader || info.channel,
        url: info.uploader_url || info.channel_url,
      },
      views: info.view_count || 0,
      likes: info.like_count || 0,
    },
    options
  );
}

/**
 * YouTube plugin that uses @distube/youtube for search/metadata and yt-dlp
 * (--js-runtimes node + cookies) for reliable stream extraction without
 * @distube/ytdl-core's broken worker player solver.
 */
class SmartYouTubePlugin extends ExtractorPlugin {
  constructor(options = {}) {
    super();
    const { fallbackPlugin, ...ytOptions } = options;
    this.yt = new YouTubePlugin(ytOptions);
    this.fallbackPlugin = fallbackPlugin || null;
  }

  validate(url) {
    return this.yt.validate(url);
  }

  async resolve(url, options) {
    const cachedMeta = getCachedFrom(urlMetadataCache, url);
    if (cachedMeta) {
      return new Song({ ...cachedMeta, plugin: this }, options);
    }

    const isPlaylist = /[?&]list=/.test(url);
    if (!isPlaylist) {
      try {
        const fastSong = await this.yt.resolve(url, options);
        if (fastSong) {
          fastSong.plugin = this;
          setCachedIn(urlMetadataCache, url, fastSong);
          return fastSong;
        }
      } catch {
        // Fall through to yt-dlp metadata extraction
      }
    }

    try {
      const info = await runYtDlpWithFallback(url, ['--flat-playlist']);
      const resolved = buildPlaylistOrSong(this, info, url, 'youtube', options);
      if (resolved instanceof Song) {
        setCachedIn(urlMetadataCache, url, resolved);
      }
      return resolved;
    } catch (ytdlpErr) {
      try {
        const result = await this.yt.resolve(url, options);
        if (result instanceof Playlist) {
          result.songs.forEach((s) => {
            s.plugin = this;
          });
        } else if (result) {
          result.plugin = this;
        }
        return result;
      } catch {
        throw formatBotCheckError(ytdlpErr);
      }
    }
  }

  async searchSong(query, options) {
    const cacheKey = query.trim().toLowerCase();
    const cachedInfo = getCachedSearch(cacheKey);
    if (cachedInfo) {
      return new Song({ ...cachedInfo, plugin: this }, options);
    }

    let song = await this.yt.searchSong(query, options);
    if (!song) {
      // Retry with a simplified query (common for Spotify tracks with multiple artists or "(From ...)" suffixes)
      const simplified = query
        .replace(/\(From\s+"[^"]+"\)/gi, '')
        .replace(/\([^)]*\)/g, '')
        .split(',')[0]
        .replace(/\s+/g, ' ')
        .trim();
      if (simplified && simplified !== query) {
        song = await this.yt.searchSong(simplified, options);
      }
    }
    if (song) {
      song.plugin = this;
      setCachedSearch(cacheKey, song);
    }
    return song;
  }

  async search(query, options) {
    const results = await this.yt.search(query, options);
    for (const r of results) {
      if (r instanceof Song) {
        r.plugin = this;
        if (r.url) setCachedIn(urlMetadataCache, r.url, r);
      }
    }
    return results;
  }

  async getStreamURL(song) {
    if (!song?.url) {
      throw new DisTubeError('CANNOT_RESOLVE_SONG', song);
    }
    try {
      return await getYtDlpStreamUrl(song.url);
    } catch (ytdlpErr) {
      // Secondary fallback to ytdl-core in case yt-dlp failed on a non-bot issue
      try {
        return await this.yt.getStreamURL(song);
      } catch {
        // Tertiary fallback to SoundCloud (cookie-free) when YouTube blocks the server IP
        if (this.fallbackPlugin && song.name) {
          try {
            const cleanTitle = song.name
              .replace(/\|.*$/, '')
              .replace(/\([^)]*(official|video|lyric|audio|4k|hd|full)[^)]*\)/gi, '')
              .replace(/\[[^\]]*\]/g, '')
              .replace(/\s+/g, ' ')
              .trim();
            const scQuery = cleanTitle || song.name;
            const scSong = await this.fallbackPlugin.searchSong(scQuery, {});
            if (scSong) {
              const scUrl = await this.fallbackPlugin.getStreamURL(scSong);
              if (scUrl) {
                console.log(`[SmartYouTubePlugin] YouTube blocked; fell back to SoundCloud for "${scQuery}"`);
                return scUrl;
              }
            }
          } catch {
            // Ignore SoundCloud fallback failure and surface original YouTube error
          }
        }
        throw formatBotCheckError(ytdlpErr);
      }
    }
  }

  async getRelatedSongs(song) {
    try {
      const related = await this.yt.getRelatedSongs(song);
      for (const s of related) s.plugin = this;
      return related;
    } catch {
      return [];
    }
  }
}

/**
 * Fallback PlayableExtractorPlugin for non-YouTube URLs (SoundCloud, etc.)
 * using yt-dlp without deprecated --no-call-home flags.
 */
class SmartYtDlpPlugin extends PlayableExtractorPlugin {
  validate(url) {
    return isSafePublicUrl(url);
  }

  async resolve(url, options) {
    const info = await runYtDlpWithFallback(url, ['--flat-playlist']);
    return buildPlaylistOrSong(this, info, url, info.extractor || 'ytdlp', options);
  }

  async getStreamURL(song) {
    if (!song?.url) {
      throw new DisTubeError('YTDLP_PLUGIN_INVALID_SONG', 'Cannot get stream url from invalid song.');
    }
    try {
      return await getYtDlpStreamUrl(song.url);
    } catch (err) {
      throw formatBotCheckError(err);
    }
  }

  getRelatedSongs() {
    return [];
  }
}

module.exports = { SmartYouTubePlugin, SmartYtDlpPlugin, seedSongMetadataCache };
