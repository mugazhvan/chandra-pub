const { SpotifyPlugin } = require('@distube/spotify');

/**
 * SpotifyPlugin wrapper that uses official Spotify API credentials when available
 * (supporting >100 track playlists), and falls back to Spotify's public embed
 * extractor when the Web API returns 404 on Spotify-curated/editorial playlists.
 */
class SmartSpotifyPlugin extends SpotifyPlugin {
  constructor(options = {}) {
    super(options);
    this.fallback = options.api ? new SpotifyPlugin({}) : null;
  }

  init(distube) {
    super.init(distube);
    if (this.fallback) {
      this.fallback.init(distube);
    }
  }

  async resolve(url, options) {
    try {
      return await super.resolve(url, options);
    } catch (err) {
      if (this.fallback && err?.errorCode === 'SPOTIFY_API_ERROR') {
        const result = await this.fallback.resolve(url, options);
        if (result?.songs) {
          result.songs.forEach((s) => {
            s.plugin = this;
          });
        } else if (result) {
          result.plugin = this;
        }
        return result;
      }
      throw err;
    }
  }
}

module.exports = { SmartSpotifyPlugin };
