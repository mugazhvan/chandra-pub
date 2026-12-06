const { SlashCommandBuilder, InteractionContextType, MessageFlags } = require('discord.js');
const {
  isSafePublicUrl,
  sanitizeQuery,
  sanitizeErrorMessage,
  checkRateLimit,
} = require('../utils/security');
const { getFavorites } = require('../utils/favorites');
const { seedSongMetadataCache } = require('../plugins/smartYouTubePlugin');

const AUTOCOMPLETE_DEBOUNCE_MS = 300;
const AUTOCOMPLETE_CACHE_TTL_MS = 5 * 60 * 1000;
const autocompleteCache = new Map();
const pendingDebounces = new Map();

function getCachedChoices(key) {
  const entry = autocompleteCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    autocompleteCache.delete(key);
    return null;
  }
  return entry.choices;
}

function setCachedChoices(key, choices) {
  if (autocompleteCache.size >= 50) {
    const oldest = autocompleteCache.keys().next().value;
    if (oldest) autocompleteCache.delete(oldest);
  }
  autocompleteCache.set(key, {
    choices,
    expiresAt: Date.now() + AUTOCOMPLETE_CACHE_TTL_MS,
  });
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play a song or playlist from YouTube or Spotify')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((opt) =>
      opt
        .setName('query')
        .setDescription('Song name, YouTube URL, or Spotify track/album/playlist URL')
        .setRequired(true)
        .setAutocomplete(true)
    ),

  async autocomplete(interaction, client) {
    const focused = (interaction.options.getFocused() || '').trim();
    if (/^https?:\/\//i.test(focused)) {
      return interaction.respond([]);
    }

    // Show user's saved Favorites immediately when query is empty or < 3 chars (zero-search!)
    if (focused.length < 3) {
      const favs = getFavorites(interaction.user.id);
      const filtered = focused
        ? favs.filter((f) => f.name.toLowerCase().includes(focused.toLowerCase()))
        : favs;
      const favChoices = filtered.slice(0, 15).map((f) => {
        const duration = f.duration ? ` [${f.duration}]` : '';
        const prefix = '⭐ ';
        const maxTitleLen = 100 - prefix.length - duration.length;
        const title =
          f.name.length > maxTitleLen
            ? `${f.name.slice(0, Math.max(maxTitleLen - 1, 10))}…`
            : f.name;
        return {
          name: `${prefix}${title}${duration}`.slice(0, 100),
          value: f.url.slice(0, 100),
        };
      });
      return interaction.respond(favChoices);
    }

    const cacheKey = focused.toLowerCase();
    const cached = getCachedChoices(cacheKey);
    if (cached) {
      return interaction.respond(cached);
    }

    // Cancel any previous pending keystroke search for this user
    const userId = interaction.user.id;
    const prev = pendingDebounces.get(userId);
    if (prev) {
      clearTimeout(prev.timer);
      prev.resolve(false);
    }

    const shouldRun = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingDebounces.delete(userId);
        resolve(true);
      }, AUTOCOMPLETE_DEBOUNCE_MS);
      timer.unref();
      pendingDebounces.set(userId, { timer, resolve });
    });

    if (!shouldRun) {
      return;
    }

    try {
      const ytPlugin = client.distube.plugins.find((p) => typeof p.search === 'function');
      if (!ytPlugin) return interaction.respond([]);

      const results = await Promise.race([
        ytPlugin.search(focused, { limit: 5 }),
        new Promise((resolve) => setTimeout(() => resolve([]), 2000)),
      ]);

      const choices = (results || [])
        .filter((r) => r?.name && r?.url)
        .slice(0, 5)
        .map((r) => {
          const duration = r.formattedDuration ? ` [${r.formattedDuration}]` : '';
          const maxTitleLen = 100 - duration.length;
          const title =
            r.name.length > maxTitleLen
              ? `${r.name.slice(0, Math.max(maxTitleLen - 1, 10))}…`
              : r.name;
          return {
            name: `${title}${duration}`.slice(0, 100),
            value: r.url.slice(0, 100),
          };
        });

      if (choices.length > 0) {
        setCachedChoices(cacheKey, choices);
      }
      return interaction.respond(choices);
    } catch {
      return interaction.respond([]);
    }
  },

  async execute(interaction, client) {
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) {
      return interaction.reply({
        content: '❌ You need to be in a voice channel first.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const botChannel = interaction.guild.members.me?.voice?.channel;
    if (botChannel && botChannel.id !== voiceChannel.id) {
      return interaction.reply({
        content: `❌ I am already playing in **${botChannel.name}**. Join me there!`,
        flags: MessageFlags.Ephemeral,
      });
    }

    const rawQuery = interaction.options.getString('query', true);
    const query = sanitizeQuery(rawQuery);
    if (!query) {
      return interaction.reply({
        content: '❌ Please provide a valid song name or URL.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(query) && !isSafePublicUrl(query)) {
      return interaction.reply({
        content: '❌ That URL is not allowed. Only public `http://` or `https://` links are supported.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const rate = checkRateLimit('play', interaction.user.id, 4, 10_000);
    if (!rate.allowed) {
      return interaction.reply({
        content: `⏳ Slow down! Try again in ${Math.ceil(rate.retryAfterMs / 1000)}s.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply();

    const matchedFav = getFavorites(interaction.user.id).find((f) => f.url === query);
    if (matchedFav) {
      seedSongMetadataCache(matchedFav);
    }

    try {
      await client.distube.play(voiceChannel, query, {
        member: interaction.member,
        textChannel: interaction.channel,
      });

      const displayQuery = matchedFav
        ? matchedFav.name
        : /^https?:\/\//i.test(query)
        ? `<${query}>`
        : query;

      await interaction.editReply({
        content: `🔍 Queued **${displayQuery}**`,
        flags: MessageFlags.SuppressEmbeds,
      });
    } catch (err) {
      console.error('Play command error:', sanitizeErrorMessage(err));
      const errMsg = sanitizeErrorMessage(err, 260);
      await interaction.editReply({
        content: `❌ Could not play that track: \`${errMsg}\``,
      });
    }
  },
};
