const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const { RepeatMode } = require('distube');
const {
  createMusicPanel,
  createTransitionEmbed,
  createQueueEmbed,
  createFavoritesMenu,
} = require('../ui/musicPanel');
const { checkRateLimit, sanitizeErrorMessage } = require('../utils/security');
const { addFavorite, getFavorites, removeFavorite } = require('../utils/favorites');
const { seedSongMetadataCache } = require('../plugins/smartYouTubePlugin');

// Prevent double-skip / double-back race conditions on rapid clicks
const transitionLocks = new Set();

function acquireTransitionLock(guildId, ttlMs = 1500) {
  if (transitionLocks.has(guildId)) return false;
  transitionLocks.add(guildId);
  const timer = setTimeout(() => transitionLocks.delete(guildId), ttlMs);
  timer.unref();
  return true;
}

/**
 * Handle interactive button clicks on the Music Panel.
 * Responds to Discord immediately before slow DisTube/yt-dlp operations.
 */
async function handleMusicButton(interaction, client) {
  const queue = client.distube.getQueue(interaction.guildId);
  if (!queue || !queue.songs[0]) {
    return interaction.reply({
      content: '❌ Nothing is currently playing.',
      flags: MessageFlags.Ephemeral,
    });
  }

  // Queue viewer & Favorites don't require controlling VC playback
  if (interaction.customId === 'music_queue') {
    return interaction.reply({
      embeds: [createQueueEmbed(queue, client.user)],
      flags: MessageFlags.Ephemeral,
    });
  }

  if (interaction.customId === 'music_fav') {
    const res = addFavorite(interaction.user.id, queue.songs[0]);
    if (!res.ok) {
      if (res.reason === 'already_exists') {
        const removeRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`music_fav_remove:${res.existingIndex}`)
            .setLabel('Remove from Favorites')
            .setEmoji('💔')
            .setStyle(ButtonStyle.Danger)
        );
        return interaction.reply({
          content: `❤️ **${queue.songs[0].name}** is already in your Favorites!`,
          components: [removeRow],
          flags: MessageFlags.Ephemeral,
        });
      }
      return interaction.reply({
        content: `⚠️ ${res.reason}`,
        flags: MessageFlags.Ephemeral,
      });
    }
    return interaction.reply({
      content: `❤️ Saved **${res.entry.name}** to your Favorites (${res.count} saved)! Use \`/play\` or \`/fav play\` anytime.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  if (interaction.customId.startsWith('music_fav_remove:')) {
    const idx = Number(interaction.customId.split(':')[1]);
    const removed = removeFavorite(interaction.user.id, idx);
    if (!removed.ok) {
      return interaction.update({
        content: '⚠️ That track was already removed from your Favorites.',
        components: [],
      });
    }
    return interaction.update({
      content: `💔 Removed **${removed.removed.name}** from your Favorites.`,
      components: [],
    });
  }

  if (interaction.customId === 'music_favs') {
    const favs = getFavorites(interaction.user.id);
    if (!favs.length) {
      return interaction.reply({
        content: '⭐ You have no saved favorites yet. Click **❤️ Favorite** or run `/fav add` while a song is playing!',
        flags: MessageFlags.Ephemeral,
      });
    }
    return interaction.reply({
      ...createFavoritesMenu(favs),
      flags: MessageFlags.Ephemeral,
    });
  }

  const memberChannel = interaction.member?.voice?.channel;
  const botChannel = interaction.guild.members.me?.voice?.channel;
  if (!memberChannel || (botChannel && memberChannel.id !== botChannel.id)) {
    return interaction.reply({
      content: '❌ Join the same voice channel as the bot to use the controls.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const rate = checkRateLimit('button', interaction.user.id, 12, 10_000);
  if (!rate.allowed) {
    return interaction.reply({
      content: `⏳ Too many clicks! Wait ${Math.ceil(rate.retryAfterMs / 1000)}s.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  try {
    switch (interaction.customId) {
      case 'music_voldown': {
        queue.setVolume(Math.max(queue.volume - 10, 0));
        break;
      }
      case 'music_volup': {
        queue.setVolume(Math.min(queue.volume + 10, 100));
        break;
      }
      case 'music_pause': {
        if (queue.paused) {
          await queue.resume();
        } else {
          await queue.pause();
        }
        break;
      }
      case 'music_back': {
        if (queue.previousSongs.length === 0 && queue.repeatMode !== RepeatMode.QUEUE) {
          return interaction.reply({
            content: '⚠️ No previous track in history.',
            flags: MessageFlags.Ephemeral,
          });
        }
        if (!acquireTransitionLock(interaction.guildId)) {
          return interaction.deferUpdate();
        }
        const prevSong =
          queue.previousSongs.length > 0
            ? queue.previousSongs[queue.previousSongs.length - 1]
            : queue.songs[queue.songs.length - 1];

        await interaction.update(
          createTransitionEmbed('⏮️ Loading previous track...', prevSong, client.user)
        );
        queue.previous().catch((err) => {
          console.error('Back error:', err);
          queue.textChannel?.send(`❌ Could not go back: \`${err.message}\``).catch(() => {});
        });
        return;
      }
      case 'music_skip': {
        if (!acquireTransitionLock(interaction.guildId)) {
          return interaction.deferUpdate();
        }
        if (queue.songs.length <= 1 && !queue.autoplay) {
          await interaction.update({
            content: '⏹️ **Queue ended** — playback stopped.',
            embeds: [],
            components: [],
          });
          queue.stop().catch((err) => console.error('Stop on skip error:', err));
          return;
        }
        const nextSong = queue.songs[1] || null;
        await interaction.update(
          createTransitionEmbed('⏭️ Skipping to next track...', nextSong, client.user)
        );
        queue.skip().catch((err) => {
          console.error('Skip error:', err);
          queue.textChannel?.send(`❌ Could not skip: \`${err.message}\``).catch(() => {});
        });
        return;
      }
      case 'music_shuffle': {
        if (queue.songs.length <= 2) {
          return interaction.reply({
            content: '⚠️ Need at least 2 upcoming songs to shuffle.',
            flags: MessageFlags.Ephemeral,
          });
        }
        await queue.shuffle();
        break;
      }
      case 'music_loop': {
        const nextMode =
          queue.repeatMode === RepeatMode.DISABLED
            ? RepeatMode.SONG
            : queue.repeatMode === RepeatMode.SONG
            ? RepeatMode.QUEUE
            : RepeatMode.DISABLED;
        queue.setRepeatMode(nextMode);
        break;
      }
      case 'music_autoplay': {
        queue.toggleAutoplay();
        break;
      }
      case 'music_stop': {
        if (!acquireTransitionLock(interaction.guildId)) {
          return interaction.deferUpdate();
        }
        await interaction.update({
          content: `⏹️ Playback stopped by <@${interaction.user.id}>.`,
          embeds: [],
          components: [],
        });
        queue.stop().catch((err) => console.error('Stop error:', err));
        return;
      }
      default:
        return;
    }

    // Refresh the Music Panel in-place for synchronous state-changing buttons
    const panel = createMusicPanel(queue, queue.songs[0], client.user);
    return interaction.update(panel);
  } catch (err) {
    console.error('Button handler error:', sanitizeErrorMessage(err));
    if (!interaction.replied && !interaction.deferred) {
      return interaction.reply({
        content: `❌ Action failed: \`${sanitizeErrorMessage(err)}\``,
        flags: MessageFlags.Ephemeral,
      });
    }
  }
}

/**
 * Handle Audio Vibe select menu changes on the Music Panel.
 */
async function handleMusicSelect(interaction, client) {
  const queue = client.distube.getQueue(interaction.guildId);
  if (!queue || !queue.songs[0]) {
    return interaction.reply({
      content: '❌ Nothing is currently playing.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const memberChannel = interaction.member?.voice?.channel;
  const botChannel = interaction.guild.members.me?.voice?.channel;
  if (!memberChannel || (botChannel && memberChannel.id !== botChannel.id)) {
    return interaction.reply({
      content: '❌ Join the same voice channel as the bot to change the Audio Vibe.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const rate = checkRateLimit('vibe', interaction.user.id, 4, 10_000);
  if (!rate.allowed) {
    return interaction.reply({
      content: `⏳ Slow down switching vibes! Try again in ${Math.ceil(rate.retryAfterMs / 1000)}s.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  try {
    const selected = interaction.values[0];
    if (selected === 'normal') {
      queue.filters.clear();
    } else {
      queue.filters.set([selected]);
    }
    // FilterManager.#apply() restarts playback via queue.play(false), which unpauses AudioPlayer;
    // keep queue.paused in sync so the panel never shows PAUSED while playing.
    queue.paused = false;

    const panel = createMusicPanel(queue, queue.songs[0], client.user);
    return interaction.update(panel);
  } catch (err) {
    console.error('Vibe select error:', err);
    if (!interaction.replied && !interaction.deferred) {
      return interaction.reply({
        content: `❌ Could not apply vibe: \`${err.message}\``,
        flags: MessageFlags.Ephemeral,
      });
    }
  }
}

/**
 * Handle picking a track from the ephemeral My Favorites dropdown.
 */
async function handleFavoritePlaySelect(interaction, client) {
  const voiceChannel = interaction.member?.voice?.channel;
  if (!voiceChannel) {
    return interaction.reply({
      content: '❌ Join a voice channel first to play a favorite!',
      flags: MessageFlags.Ephemeral,
    });
  }
  const botChannel = interaction.guild.members.me?.voice?.channel;
  if (botChannel && botChannel.id !== voiceChannel.id) {
    return interaction.reply({
      content: `❌ Join **${botChannel.name}** to play tracks here.`,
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

  const idx = Number(interaction.values[0]);
  const favs = getFavorites(interaction.user.id);
  const fav = Number.isInteger(idx) ? favs[idx] : null;
  if (!fav) {
    return interaction.reply({
      content: '⚠️ That favorite could not be found.',
      flags: MessageFlags.Ephemeral,
    });
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    seedSongMetadataCache(fav);
    await client.distube.play(voiceChannel, fav.url, {
      member: interaction.member,
      textChannel: interaction.channel,
    });
    return interaction.editReply(`⭐ Queued favorite: **${fav.name}**`);
  } catch (err) {
    return interaction.editReply(`❌ Could not play favorite: \`${sanitizeErrorMessage(err)}\``);
  }
}

module.exports = { handleMusicButton, handleMusicSelect, handleFavoritePlaySelect };
