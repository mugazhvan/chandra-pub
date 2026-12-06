const {
  SlashCommandBuilder,
  InteractionContextType,
  MessageFlags,
  EmbedBuilder,
  PermissionFlagsBits,
} = require('discord.js');
const { RepeatMode } = require('distube');
const { COLORS, createMusicPanel, createQueueEmbed } = require('../ui/musicPanel');
const { autocomplete: searchAutocomplete } = require('./play');
const {
  isSafePublicUrl,
  sanitizeQuery,
  sanitizeErrorMessage,
  checkRateLimit,
} = require('../utils/security');
const {
  getFavorites,
  addFavorite,
  removeFavorite,
  clearFavorites,
} = require('../utils/favorites');
const {
  is247Enabled,
  toggle247,
  getPresets,
  getPreset,
  addTrackToPreset,
  deletePreset,
} = require('../utils/guildStore');
const { seedSongMetadataCache } = require('../plugins/smartYouTubePlugin');

const previousVolumes = new Map();

function validateVoice(interaction, client) {
  const voiceChannel = interaction.member?.voice?.channel;
  if (!voiceChannel) {
    return { error: '❌ You need to be in a voice channel first.' };
  }
  const queue = client.distube.getQueue(interaction.guildId);
  if (!queue) {
    return { error: '❌ Nothing is currently playing.' };
  }
  const botChannel = interaction.guild.members.me?.voice?.channel;
  if (botChannel && botChannel.id !== voiceChannel.id) {
    return { error: `❌ You must be in **${botChannel.name}** to control the bot.` };
  }
  return { queue, voiceChannel };
}

/**
 * Parse "mm:ss", "hh:mm:ss", or raw seconds string into seconds (or null if invalid).
 */
function parseTimestamp(input) {
  const trimmed = String(input || '').trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  const parts = trimmed.split(':').map((p) => Number(p));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    return null;
  }
  if (parts.length === 2) {
    const [m, s] = parts;
    if (s >= 60) return null;
    return m * 60 + s;
  }
  const [h, m, s] = parts;
  if (m >= 60 || s >= 60) return null;
  return h * 3600 + m * 60 + s;
}

function formatSeconds(totalSec) {
  const sec = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

// ─── Playback & Navigation ───────────────────────────────────────────────────

const playnext = {
  data: new SlashCommandBuilder()
    .setName('playnext')
    .setDescription('Add a song to play immediately after the current track')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((opt) =>
      opt
        .setName('query')
        .setDescription('Song name, YouTube URL, or Spotify URL')
        .setRequired(true)
        .setAutocomplete(true)
    ),
  autocomplete: searchAutocomplete,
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
    try {
      await client.distube.play(voiceChannel, query, {
        member: interaction.member,
        textChannel: interaction.channel,
        position: 1,
      });
      const displayQuery = /^https?:\/\//i.test(query) ? `<${query}>` : query;
      await interaction.editReply({
        content: `⏭️ Queued **${displayQuery}** to play **next**!`,
        flags: MessageFlags.SuppressEmbeds,
      });
    } catch (err) {
      console.error('Playnext error:', sanitizeErrorMessage(err));
      const errMsg = sanitizeErrorMessage(err, 260);
      await interaction.editReply(`❌ Could not queue that track: \`${errMsg}\``);
    }
  },
};

const skip = {
  data: new SlashCommandBuilder()
    .setName('skip')
    .setDescription('Skip the current song')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    if (queue.songs.length <= 1 && !queue.autoplay) {
      await queue.stop();
      return interaction.reply('⏹️ No more songs in queue — stopped playback.');
    }
    await interaction.deferReply();
    await queue.skip();
    return interaction.editReply('⏭️ Skipped to the next track!');
  },
};

const skipto = {
  data: new SlashCommandBuilder()
    .setName('skipto')
    .setDescription('Jump directly to a specific track number in the queue')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((opt) =>
      opt
        .setName('position')
        .setDescription('Track number from /queue (1, 2, 3...)')
        .setMinValue(1)
        .setRequired(true)
    ),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    const pos = interaction.options.getInteger('position', true);
    if (pos >= queue.songs.length) {
      return interaction.reply({
        content: `⚠️ Only **${Math.max(queue.songs.length - 1, 0)}** upcoming track(s) in queue.`,
        flags: MessageFlags.Ephemeral,
      });
    }
    const target = queue.songs[pos];
    await interaction.deferReply();
    await queue.jump(pos);
    return interaction.editReply(`⏭️ Jumped to **#${pos}**: **${target.name}**`);
  },
};

const back = {
  data: new SlashCommandBuilder()
    .setName('back')
    .setDescription('Play the previous song in history')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    if (queue.previousSongs.length === 0 && queue.repeatMode !== RepeatMode.QUEUE) {
      return interaction.reply({
        content: '⚠️ No previous track in history.',
        flags: MessageFlags.Ephemeral,
      });
    }
    await interaction.deferReply();
    const prev = await queue.previous();
    return interaction.editReply(`⏮️ Playing previous track: **${prev.name}**`);
  },
};

const pause = {
  data: new SlashCommandBuilder()
    .setName('pause')
    .setDescription('Pause or resume playback')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    if (queue.paused) {
      await queue.resume();
      client.refreshMusicPanel?.(interaction.guildId);
      return interaction.reply('▶️ Resumed playback.');
    }
    await queue.pause();
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.reply('⏸️ Paused playback.');
  },
};

const resume = {
  data: new SlashCommandBuilder()
    .setName('resume')
    .setDescription('Resume paused playback')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    if (!queue.paused) {
      return interaction.reply({
        content: '▶️ Playback is already running.',
        flags: MessageFlags.Ephemeral,
      });
    }
    await queue.resume();
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.reply('▶️ Resumed playback.');
  },
};

const stop = {
  data: new SlashCommandBuilder()
    .setName('stop')
    .setDescription('Stop playback and clear the queue')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    await queue.stop();
    return interaction.reply('⏹️ Stopped music and cleared the queue.');
  },
};

const replay = {
  data: new SlashCommandBuilder()
    .setName('replay')
    .setDescription('Restart the current song from 0:00')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    await interaction.deferReply();
    await queue.seek(0);
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.editReply('🔄 Replaying current track from `0:00`.');
  },
};

const seek = {
  data: new SlashCommandBuilder()
    .setName('seek')
    .setDescription('Jump to a specific timestamp in the current song')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((opt) =>
      opt
        .setName('time')
        .setDescription('Timestamp (e.g. 1:30 or 90)')
        .setRequired(true)
    ),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    const current = queue.songs[0];
    if (!current || current.isLive || !current.duration) {
      return interaction.reply({
        content: '⚠️ Cannot seek in a live stream.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const raw = interaction.options.getString('time', true);
    const seconds = parseTimestamp(raw);
    if (seconds === null) {
      return interaction.reply({
        content: '❌ Invalid time format. Use seconds (`90`) or `mm:ss` (`1:30`).',
        flags: MessageFlags.Ephemeral,
      });
    }
    if (seconds >= current.duration) {
      return interaction.reply({
        content: `⚠️ Track is only \`${current.formattedDuration}\` long.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply();
    await queue.seek(seconds);
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.editReply(`⏩ Seeked to \`${formatSeconds(seconds)}\`.`);
  },
};

const forward = {
  data: new SlashCommandBuilder()
    .setName('forward')
    .setDescription('Fast-forward the current song')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((opt) =>
      opt
        .setName('seconds')
        .setDescription('Seconds to skip forward (default: 15)')
        .setMinValue(1)
        .setMaxValue(600)
        .setRequired(false)
    ),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    const current = queue.songs[0];
    if (!current || current.isLive || !current.duration) {
      return interaction.reply({
        content: '⚠️ Cannot seek in a live stream.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const delta = interaction.options.getInteger('seconds') ?? 15;
    const target = Math.min(Math.floor(queue.currentTime) + delta, Math.max(current.duration - 1, 0));
    await interaction.deferReply();
    await queue.seek(target);
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.editReply(`⏩ Fast-forwarded **${delta}s** to \`${formatSeconds(target)}\`.`);
  },
};

const rewind = {
  data: new SlashCommandBuilder()
    .setName('rewind')
    .setDescription('Rewind the current song')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((opt) =>
      opt
        .setName('seconds')
        .setDescription('Seconds to rewind (default: 15)')
        .setMinValue(1)
        .setMaxValue(600)
        .setRequired(false)
    ),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    const current = queue.songs[0];
    if (!current || current.isLive || !current.duration) {
      return interaction.reply({
        content: '⚠️ Cannot seek in a live stream.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const delta = interaction.options.getInteger('seconds') ?? 15;
    const target = Math.max(Math.floor(queue.currentTime) - delta, 0);
    await interaction.deferReply();
    await queue.seek(target);
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.editReply(`⏪ Rewound **${delta}s** to \`${formatSeconds(target)}\`.`);
  },
};

// ─── Queue Management ────────────────────────────────────────────────────────

const queueCmd = {
  data: new SlashCommandBuilder()
    .setName('queue')
    .setDescription('Show the current music queue')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const queue = client.distube.getQueue(interaction.guildId);
    if (!queue) {
      return interaction.reply({
        content: '❌ The queue is currently empty.',
        flags: MessageFlags.Ephemeral,
      });
    }
    return interaction.reply({
      embeds: [createQueueEmbed(queue, client.user)],
      flags: MessageFlags.Ephemeral,
    });
  },
};

const nowplaying = {
  data: new SlashCommandBuilder()
    .setName('nowplaying')
    .setDescription('Show the interactive Music Panel for the current track')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const queue = client.distube.getQueue(interaction.guildId);
    if (!queue || !queue.songs[0]) {
      return interaction.reply({
        content: '❌ Nothing is currently playing.',
        flags: MessageFlags.Ephemeral,
      });
    }
    const panel = createMusicPanel(queue, queue.songs[0], client.user);
    const res = await interaction.reply({ ...panel, withResponse: true });
    const sentMsg = res?.resource?.message;
    if (sentMsg) {
      client.setActivePanel?.(interaction.guildId, sentMsg);
    }
    return res;
  },
};

const shuffle = {
  data: new SlashCommandBuilder()
    .setName('shuffle')
    .setDescription('Shuffle all upcoming songs in the queue')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    if (queue.songs.length <= 2) {
      return interaction.reply({
        content: '⚠️ Need at least 2 upcoming songs to shuffle.',
        flags: MessageFlags.Ephemeral,
      });
    }
    await queue.shuffle();
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.reply(`🔀 Shuffled **${queue.songs.length - 1}** upcoming track(s).`);
  },
};

const remove = {
  data: new SlashCommandBuilder()
    .setName('remove')
    .setDescription('Remove a specific song from the queue')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((opt) =>
      opt
        .setName('position')
        .setDescription('Track number from /queue (1, 2, 3...)')
        .setMinValue(1)
        .setRequired(true)
    ),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    const pos = interaction.options.getInteger('position', true);
    if (pos >= queue.songs.length) {
      return interaction.reply({
        content: `⚠️ Invalid position. Queue only has **${Math.max(queue.songs.length - 1, 0)}** upcoming track(s).`,
        flags: MessageFlags.Ephemeral,
      });
    }
    const [removed] = queue.songs.splice(pos, 1);
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.reply(`🗑️ Removed **#${pos}**: **${removed.name}**`);
  },
};

const move = {
  data: new SlashCommandBuilder()
    .setName('move')
    .setDescription('Move an upcoming song to another position in the queue')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((opt) =>
      opt
        .setName('from')
        .setDescription('Current track number in /queue')
        .setMinValue(1)
        .setRequired(true)
    )
    .addIntegerOption((opt) =>
      opt
        .setName('to')
        .setDescription('New track number in /queue')
        .setMinValue(1)
        .setRequired(true)
    ),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    const from = interaction.options.getInteger('from', true);
    const to = interaction.options.getInteger('to', true);
    const maxPos = queue.songs.length - 1;

    if (from > maxPos || to > maxPos) {
      return interaction.reply({
        content: `⚠️ Positions must be between **1** and **${Math.max(maxPos, 1)}**.`,
        flags: MessageFlags.Ephemeral,
      });
    }
    if (from === to) {
      return interaction.reply({
        content: '⚠️ Source and destination positions are the same.',
        flags: MessageFlags.Ephemeral,
      });
    }
    const [song] = queue.songs.splice(from, 1);
    queue.songs.splice(to, 0, song);
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.reply(`↕️ Moved **${song.name}** from **#${from}** to **#${to}**.`);
  },
};

const clear = {
  data: new SlashCommandBuilder()
    .setName('clear')
    .setDescription('Clear all upcoming songs without stopping the current track')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    const removedCount = Math.max(queue.songs.length - 1, 0);
    if (removedCount === 0) {
      return interaction.reply({
        content: '⚠️ There are no upcoming songs to clear.',
        flags: MessageFlags.Ephemeral,
      });
    }
    queue.songs.splice(1);
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.reply(`🧹 Cleared **${removedCount}** upcoming track(s) from the queue.`);
  },
};

// ─── Audio, Loop & Modes ─────────────────────────────────────────────────────

const volume = {
  data: new SlashCommandBuilder()
    .setName('volume')
    .setDescription('Set playback volume (0-100)')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((opt) =>
      opt
        .setName('percent')
        .setDescription('Volume percentage (0-100)')
        .setMinValue(0)
        .setMaxValue(100)
        .setRequired(true)
    ),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    const percent = interaction.options.getInteger('percent', true);
    queue.setVolume(percent);
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.reply(`🔊 Volume set to **${percent}%**`);
  },
};

const volup = {
  data: new SlashCommandBuilder()
    .setName('volup')
    .setDescription('Increase volume by 10%')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    const next = Math.min(queue.volume + 10, 100);
    queue.setVolume(next);
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.reply(`🔊 Volume increased to **${next}%**`);
  },
};

const voldown = {
  data: new SlashCommandBuilder()
    .setName('voldown')
    .setDescription('Decrease volume by 10%')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    const next = Math.max(queue.volume - 10, 0);
    queue.setVolume(next);
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.reply(`🔉 Volume decreased to **${next}%**`);
  },
};

const mute = {
  data: new SlashCommandBuilder()
    .setName('mute')
    .setDescription('Mute or unmute playback volume')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    if (queue.volume > 0) {
      previousVolumes.set(interaction.guildId, queue.volume);
      queue.setVolume(0);
      client.refreshMusicPanel?.(interaction.guildId);
      return interaction.reply('🔇 Muted playback (`0%`). Run `/mute` again to restore.');
    }
    const restore = previousVolumes.get(interaction.guildId) || 80;
    queue.setVolume(restore);
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.reply(`🔊 Unmuted playback (**${restore}%**).`);
  },
};

const loop = {
  data: new SlashCommandBuilder()
    .setName('loop')
    .setDescription('Set loop mode')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((opt) =>
      opt
        .setName('mode')
        .setDescription('Loop mode')
        .setRequired(true)
        .addChoices(
          { name: 'Off', value: 'off' },
          { name: 'Track', value: 'song' },
          { name: 'Queue', value: 'queue' }
        )
    ),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    const choice = interaction.options.getString('mode', true);
    const modeMap = {
      off: RepeatMode.DISABLED,
      song: RepeatMode.SONG,
      queue: RepeatMode.QUEUE,
    };
    queue.setRepeatMode(modeMap[choice]);
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.reply(`🔁 Loop mode set to **${choice.toUpperCase()}**`);
  },
};

const autoplay = {
  data: new SlashCommandBuilder()
    .setName('autoplay')
    .setDescription('Toggle AutoPlay mode (automatically queue related tracks)')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    const enabled = queue.toggleAutoplay();
    client.refreshMusicPanel?.(interaction.guildId);
    return interaction.reply(`♾️ AutoPlay is now **${enabled ? 'ON' : 'OFF'}**.`);
  },
};

const vibe = {
  data: new SlashCommandBuilder()
    .setName('vibe')
    .setDescription('Apply an Audio Vibe sound mode')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((opt) =>
      opt
        .setName('mode')
        .setDescription('Choose an audio vibe')
        .setRequired(true)
        .addChoices(
          { name: '🎧 Normal (Clean Original)', value: 'normal' },
          { name: '🔊 Bass Boost', value: 'bassboost' },
          { name: '☕ Lo-Fi', value: 'lofi' },
          { name: '⚡ Nightcore', value: 'nightcore' },
          { name: '🌀 8D Audio', value: '3d' },
          { name: '🌆 Vaporwave', value: 'vaporwave' }
        )
    ),
  async execute(interaction, client) {
    const { queue, error } = validateVoice(interaction, client);
    if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

    const mode = interaction.options.getString('mode', true);
    if (mode === 'normal') {
      queue.filters.clear();
      queue.paused = false;
      client.refreshMusicPanel?.(interaction.guildId);
      return interaction.reply('🎧 Audio Vibe reset to **Normal**.');
    }
    queue.filters.set([mode]);
    queue.paused = false;
    client.refreshMusicPanel?.(interaction.guildId);
    const labels = {
      bassboost: '🔊 Bass Boost',
      lofi: '☕ Lo-Fi',
      nightcore: '⚡ Nightcore',
      '3d': '🌀 8D Audio',
      vaporwave: '🌆 Vaporwave',
    };
    return interaction.reply(`✨ Audio Vibe set to **${labels[mode] || mode}**.`);
  },
};

// ─── Voice & Help ────────────────────────────────────────────────────────────

const join = {
  data: new SlashCommandBuilder()
    .setName('join')
    .setDescription('Make Chandra join your current voice channel')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) {
      return interaction.reply({
        content: '❌ You need to be in a voice channel first.',
        flags: MessageFlags.Ephemeral,
      });
    }
    const botChannel = interaction.guild.members.me?.voice?.channel;
    if (botChannel && botChannel.id === voiceChannel.id) {
      return interaction.reply({
        content: `✅ I'm already in **${voiceChannel.name}**!`,
        flags: MessageFlags.Ephemeral,
      });
    }
    if (botChannel && botChannel.id !== voiceChannel.id) {
      return interaction.reply({
        content: `❌ I'm currently connected to **${botChannel.name}**.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    try {
      await client.distube.voices.join(voiceChannel);
      return interaction.reply(`🔊 Joined **${voiceChannel.name}**!`);
    } catch (err) {
      return interaction.reply({
        content: `❌ Could not join voice channel: \`${err.message}\``,
        flags: MessageFlags.Ephemeral,
      });
    }
  },
};

const leave = {
  data: new SlashCommandBuilder()
    .setName('leave')
    .setDescription('Disconnect Chandra from the voice channel')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const voiceChannel = interaction.member?.voice?.channel;
    const botChannel = interaction.guild.members.me?.voice?.channel;
    if (!botChannel) {
      return interaction.reply({
        content: '❌ I am not in any voice channel.',
        flags: MessageFlags.Ephemeral,
      });
    }
    if (!voiceChannel || voiceChannel.id !== botChannel.id) {
      return interaction.reply({
        content: `❌ Join **${botChannel.name}** to disconnect me.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    const queue = client.distube.getQueue(interaction.guildId);
    if (queue) {
      await queue.stop().catch(() => {});
    }
    client.distube.voices.leave(interaction.guildId);
    return interaction.reply(`👋 Left **${botChannel.name}**.`);
  },
};

const fav = {
  data: new SlashCommandBuilder()
    .setName('fav')
    .setDescription('Save and play your favorite tracks without searching')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((sub) =>
      sub.setName('add').setDescription('Save the currently playing track to your Favorites')
    )
    .addSubcommand((sub) =>
      sub
        .setName('play')
        .setDescription('Play a saved favorite (or queue all favorites if left blank)')
        .addStringOption((opt) =>
          opt
            .setName('track')
            .setDescription('Pick a favorite track (leave blank to play all)')
            .setRequired(false)
            .setAutocomplete(true)
        )
    )
    .addSubcommand((sub) =>
      sub.setName('list').setDescription('View your saved favorite tracks')
    )
    .addSubcommand((sub) =>
      sub
        .setName('remove')
        .setDescription('Remove a track from your Favorites')
        .addStringOption((opt) =>
          opt
            .setName('track')
            .setDescription('Favorite track to remove')
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommand((sub) =>
      sub.setName('clear').setDescription('Clear all your saved favorite tracks')
    ),

  async autocomplete(interaction) {
    const focused = (interaction.options.getFocused() || '').trim().toLowerCase();
    const favs = getFavorites(interaction.user.id);
    const matches = focused
      ? favs.filter((f) => f.name.toLowerCase().includes(focused))
      : favs;
    return interaction.respond(
      matches.slice(0, 25).map((f, idx) => ({
        name: `⭐ ${f.name}${f.duration ? ` [${f.duration}]` : ''}`.slice(0, 100),
        value: f.url.slice(0, 100),
      }))
    );
  },

  async execute(interaction, client) {
    const sub = interaction.options.getSubcommand(true);

    if (sub === 'add') {
      const queue = client.distube.getQueue(interaction.guildId);
      if (!queue || !queue.songs[0]) {
        return interaction.reply({
          content: '❌ Nothing is currently playing to save.',
          flags: MessageFlags.Ephemeral,
        });
      }
      const res = addFavorite(interaction.user.id, queue.songs[0]);
      if (!res.ok) {
        return interaction.reply({
          content:
            res.reason === 'already_exists'
              ? `❤️ **${queue.songs[0].name}** is already in your Favorites!`
              : `⚠️ ${res.reason}`,
          flags: MessageFlags.Ephemeral,
        });
      }
      return interaction.reply({
        content: `❤️ Saved **${res.entry.name}** to your Favorites (${res.count} saved)!`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'list') {
      const favs = getFavorites(interaction.user.id);
      if (!favs.length) {
        return interaction.reply({
          content: '⭐ You have no saved favorites yet. Click **❤️ Favorite** or run `/fav add` while a song is playing!',
          flags: MessageFlags.Ephemeral,
        });
      }
      const lines = favs.map(
        (f, i) => `\`${i + 1}.\` **[${f.name}](${f.url})**${f.duration ? ` \`[${f.duration}]\`` : ''}`
      );
      const embed = new EmbedBuilder()
        .setColor(COLORS.QUEUE)
        .setTitle(`⭐ ${interaction.user.username}'s Favorite Tracks (${favs.length})`)
        .setDescription(lines.join('\n').slice(0, 4000))
        .setFooter({ text: 'Tip: Open /play or /fav play to pick any favorite instantly!' });
      return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }

    if (sub === 'remove') {
      const trackUrl = interaction.options.getString('track', true);
      const res = removeFavorite(interaction.user.id, trackUrl);
      if (!res.ok) {
        return interaction.reply({
          content: '⚠️ Could not find that track in your Favorites.',
          flags: MessageFlags.Ephemeral,
        });
      }
      return interaction.reply({
        content: `🗑️ Removed **${res.removed.name}** from your Favorites.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'clear') {
      const count = clearFavorites(interaction.user.id);
      return interaction.reply({
        content: count > 0 ? `🧹 Cleared **${count}** favorite track(s).` : '⭐ Your Favorites list is already empty.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'play') {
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

      const favs = getFavorites(interaction.user.id);
      if (!favs.length) {
        return interaction.reply({
          content: '⭐ You have no saved favorites yet. Click **❤️ Favorite** or run `/fav add` while a song is playing!',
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

      const trackUrl = interaction.options.getString('track');
      await interaction.deferReply();

      if (trackUrl) {
        const match = favs.find((f) => f.url === trackUrl);
        if (!match && !isSafePublicUrl(trackUrl)) {
          return interaction.editReply('❌ Invalid favorite track.');
        }
        try {
          seedSongMetadataCache(match || { url: trackUrl });
          await client.distube.play(voiceChannel, trackUrl, {
            member: interaction.member,
            textChannel: interaction.channel,
          });
          return interaction.editReply(`⭐ Queued favorite: **${match?.name || trackUrl}**`);
        } catch (err) {
          return interaction.editReply(`❌ Could not play favorite: \`${sanitizeErrorMessage(err)}\``);
        }
      }

      // Play all saved favorites sequentially
      let queued = 0;
      for (const f of favs) {
        try {
          seedSongMetadataCache(f);
          await client.distube.play(voiceChannel, f.url, {
            member: interaction.member,
            textChannel: interaction.channel,
          });
          queued++;
        } catch {
          // Skip unavailable favorite and continue
        }
      }
      return interaction.editReply(
        queued > 0
          ? `⭐ Queued **${queued}** favorite track(s)!`
          : '❌ Could not queue any of your favorites right now.'
      );
    }
  },
};

const mode247 = {
  data: new SlashCommandBuilder()
    .setName('247')
    .setDescription('Toggle 24/7 mode (stay in voice channel even when empty)')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const enabled = toggle247(interaction.guildId);
    client.checkEmptyVc?.(interaction.guild);
    return interaction.reply(
      enabled
        ? '🌙 **24/7 Mode is now ON** — Chandra will stay in the voice channel even when empty.'
        : '🌙 **24/7 Mode is now OFF** — Chandra will auto-leave after 15s when everyone leaves.'
    );
  },
};

const lyrics = {
  data: new SlashCommandBuilder()
    .setName('lyrics')
    .setDescription('Show lyrics for the current track or a search query')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((opt) =>
      opt
        .setName('query')
        .setDescription('Song name (leave blank for currently playing track)')
        .setRequired(false)
    ),
  async execute(interaction, client) {
    const rate = checkRateLimit('lyrics', interaction.user.id, 4, 15_000);
    if (!rate.allowed) {
      return interaction.reply({
        content: `⏳ Slow down! Try again in ${Math.ceil(rate.retryAfterMs / 1000)}s.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    let rawQuery = interaction.options.getString('query');
    const queue = client.distube.getQueue(interaction.guildId);
    if (!rawQuery) {
      if (!queue?.songs?.[0]) {
        return interaction.reply({
          content: '❌ Nothing is currently playing. Provide a song name in `query`!',
          flags: MessageFlags.Ephemeral,
        });
      }
      rawQuery = queue.songs[0].name;
    }

    const cleanQuery = sanitizeQuery(rawQuery)
      .replace(/\|.*$/, '')
      .replace(/\([^)]*(official|video|lyric|lyrical|audio|4k|hd|full)[^)]*\)/gi, '')
      .replace(/\[[^\]]*\]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!cleanQuery) {
      return interaction.reply({
        content: '❌ Please provide a valid song name.',
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const res = await fetch(
        `https://lrclib.net/api/search?q=${encodeURIComponent(cleanQuery)}`,
        {
          headers: { 'User-Agent': 'Chandra-Discord-Bot' },
          signal: AbortSignal.timeout(6000),
        }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const results = await res.json();
      const match = Array.isArray(results)
        ? results.find((r) => r?.plainLyrics || r?.syncedLyrics)
        : null;

      if (!match) {
        return interaction.editReply(`❌ No lyrics found for **${cleanQuery}**.`);
      }

      const rawText =
        match.plainLyrics ||
        String(match.syncedLyrics || '').replace(/\[\d{2}:\d{2}(?:\.\d+)?\]\s*/g, '');

      const body =
        rawText.length > 3850 ? `${rawText.slice(0, 3850)}\n\n*...lyrics truncated*` : rawText;

      const embed = new EmbedBuilder()
        .setColor(COLORS.QUEUE)
        .setTitle(`🎤 ${match.trackName || cleanQuery}`)
        .setDescription(body)
        .setFooter({
          text: `${match.artistName || 'Unknown Artist'}${match.albumName ? `  •  ${match.albumName}` : ''}`,
        });

      return interaction.editReply({ embeds: [embed] });
    } catch (err) {
      return interaction.editReply(`❌ Could not fetch lyrics: \`${sanitizeErrorMessage(err)}\``);
    }
  },
};

const preset = {
  data: new SlashCommandBuilder()
    .setName('preset')
    .setDescription('Shared server playlists anyone can play')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((sub) =>
      sub
        .setName('add')
        .setDescription('Save the currently playing song into a server preset')
        .addStringOption((opt) =>
          opt
            .setName('name')
            .setDescription('Preset name (e.g. TASMAC Night)')
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('play')
        .setDescription('Queue all tracks from a server preset')
        .addStringOption((opt) =>
          opt
            .setName('name')
            .setDescription('Preset name to play')
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('list')
        .setDescription('List server presets or view tracks inside one')
        .addStringOption((opt) =>
          opt
            .setName('name')
            .setDescription('Optional preset name to inspect')
            .setRequired(false)
            .setAutocomplete(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('delete')
        .setDescription('Delete a server preset')
        .addStringOption((opt) =>
          opt
            .setName('name')
            .setDescription('Preset name to delete')
            .setRequired(true)
            .setAutocomplete(true)
        )
    ),

  async autocomplete(interaction) {
    const focused = (interaction.options.getFocused() || '').trim().toLowerCase();
    const all = getPresets(interaction.guildId);
    const filtered = focused
      ? all.filter((p) => p.name.toLowerCase().includes(focused))
      : all;
    return interaction.respond(
      filtered.slice(0, 25).map((p) => ({
        name: `💿 ${p.name} (${p.tracks.length} track${p.tracks.length === 1 ? '' : 's'})`.slice(0, 100),
        value: p.name.slice(0, 40),
      }))
    );
  },

  async execute(interaction, client) {
    const sub = interaction.options.getSubcommand(true);

    if (sub === 'add') {
      const queue = client.distube.getQueue(interaction.guildId);
      if (!queue?.songs?.[0]) {
        return interaction.reply({
          content: '❌ Nothing is currently playing to add to a preset.',
          flags: MessageFlags.Ephemeral,
        });
      }
      const name = interaction.options.getString('name', true);
      const res = addTrackToPreset(interaction.guildId, name, queue.songs[0], interaction.user.id);
      if (!res.ok) {
        return interaction.reply({ content: `⚠️ ${res.reason}`, flags: MessageFlags.Ephemeral });
      }
      return interaction.reply(
        `💿 Added **${queue.songs[0].name}** to server preset **${res.preset.name}** (${res.preset.tracks.length} track(s)).`
      );
    }

    if (sub === 'list') {
      const name = interaction.options.getString('name');
      if (name) {
        const p = getPreset(interaction.guildId, name);
        if (!p) {
          return interaction.reply({
            content: `❌ No server preset named **${name}** found.`,
            flags: MessageFlags.Ephemeral,
          });
        }
        const lines = p.tracks.map(
          (t, i) => `\`${i + 1}.\` **[${t.name}](${t.url})**${t.duration ? ` \`[${t.duration}]\`` : ''}`
        );
        const embed = new EmbedBuilder()
          .setColor(COLORS.QUEUE)
          .setTitle(`💿 Server Preset: ${p.name} (${p.tracks.length} track(s))`)
          .setDescription(lines.join('\n').slice(0, 4000) || '*Empty preset*')
          .setFooter({ text: `Use /preset play name:${p.name} to queue it!` });
        return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      }

      const all = getPresets(interaction.guildId);
      if (!all.length) {
        return interaction.reply({
          content: '💿 No server presets yet! Play a song and run `/preset add <name>` to create one.',
          flags: MessageFlags.Ephemeral,
        });
      }
      const embed = new EmbedBuilder()
        .setColor(COLORS.QUEUE)
        .setTitle(`💿 Server Presets (${all.length})`)
        .setDescription(
          all.map((p, i) => `\`${i + 1}.\` **${p.name}** — ${p.tracks.length} track(s)`).join('\n')
        )
        .setFooter({ text: 'Run /preset play <name> to start listening!' });
      return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }

    if (sub === 'delete') {
      const name = interaction.options.getString('name', true);
      const existing = getPreset(interaction.guildId, name);
      if (!existing) {
        return interaction.reply({
          content: `❌ No server preset named **${name}** found.`,
          flags: MessageFlags.Ephemeral,
        });
      }
      const isAdmin =
        interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ||
        interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels);
      if (!isAdmin && existing.createdBy !== interaction.user.id) {
        return interaction.reply({
          content: '❌ Only the preset creator or a server moderator can delete this preset.',
          flags: MessageFlags.Ephemeral,
        });
      }
      deletePreset(interaction.guildId, name);
      return interaction.reply(`🗑️ Deleted server preset **${existing.name}**.`);
    }

    if (sub === 'play') {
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

      const name = interaction.options.getString('name', true);
      const p = getPreset(interaction.guildId, name);
      if (!p || !p.tracks.length) {
        return interaction.reply({
          content: `❌ No server preset named **${name}** found.`,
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
      let queued = 0;
      for (const t of p.tracks) {
        try {
          seedSongMetadataCache(t);
          await client.distube.play(voiceChannel, t.url, {
            member: interaction.member,
            textChannel: interaction.channel,
          });
          queued++;
        } catch {
          // Skip unavailable track
        }
      }
      return interaction.editReply(
        queued > 0
          ? `💿 Queued **${queued}** track(s) from server preset **${p.name}**!`
          : `❌ Could not queue tracks from **${p.name}** right now.`
      );
    }
  },
};

const sleep = {
  data: new SlashCommandBuilder()
    .setName('sleep')
    .setDescription('Set a sleep timer to auto-stop music and leave VC (0 to cancel)')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((opt) =>
      opt
        .setName('minutes')
        .setDescription('Minutes until Chandra stops and leaves (0 = cancel)')
        .setMinValue(0)
        .setMaxValue(480)
        .setRequired(true)
    ),
  async execute(interaction, client) {
    const minutes = interaction.options.getInteger('minutes', true);
    client.clearSleepTimer?.(interaction.guildId);

    if (minutes === 0) {
      return interaction.reply('⏰ Sleep timer cancelled.');
    }

    const voiceChannel = interaction.member?.voice?.channel;
    const botChannel = interaction.guild.members.me?.voice?.channel;
    if (!botChannel || !voiceChannel || voiceChannel.id !== botChannel.id) {
      return interaction.reply({
        content: '❌ Join the voice channel with Chandra to set a sleep timer.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const delayMs = minutes * 60 * 1000;
    const timer = setTimeout(async () => {
      client.sleepTimers?.delete(interaction.guildId);
      const q = client.distube.getQueue(interaction.guildId);
      const tc = q?.textChannel || interaction.channel;
      try {
        if (q) await q.stop();
      } catch {
        // Ignore stop errors
      }
      try {
        client.distube.voices.leave(interaction.guildId);
      } catch {
        // Ignore leave errors
      }
      tc?.send('🌙 **Sleep timer finished** — stopped playback and left the voice channel. Goodnight!').catch(() => {});
    }, delayMs);
    timer.unref();
    client.sleepTimers?.set(interaction.guildId, timer);

    return interaction.reply(`🌙 Sleep timer set for **${minutes} minute${minutes === 1 ? '' : 's'}**.`);
  },
};

const help = {
  data: new SlashCommandBuilder()
    .setName('help')
    .setDescription('Show all Chandra commands and controls')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, client) {
    const embed = new EmbedBuilder()
      .setColor(COLORS.QUEUE)
      .setAuthor({
        name: `🌙 ${client.user?.username || 'Chandra'} — Command Guide`,
        iconURL: client.user?.displayAvatarURL({ size: 256 }) || undefined,
      })
      .setDescription('All actions work via **slash commands** or the **interactive Music Panel**.')
      .addFields(
        {
          name: '🎵 Playback',
          value: [
            '`/play` — Play or search YouTube / Spotify',
            '`/playnext` — Queue a track to play next',
            '`/pause` • `/resume` — Pause or resume',
            '`/skip` • `/skipto` • `/back` — Navigate tracks',
            '`/replay` • `/seek` • `/forward` • `/rewind` — Seek',
            '`/stop` — Stop playback & clear queue',
          ].join('\n'),
          inline: false,
        },
        {
          name: '📜 Queue',
          value: [
            '`/nowplaying` — Show interactive Music Panel',
            '`/queue` — View upcoming tracks',
            '`/shuffle` • `/clear` — Shuffle or clear upcoming',
            '`/remove` • `/move` — Edit queue order',
          ].join('\n'),
          inline: false,
        },
        {
          name: '✨ Audio & Voice',
          value: [
            '`/vibe` — Normal, Bass Boost, Lo-Fi, Nightcore, 8D, Vaporwave',
            '`/volume` • `/volup` • `/voldown` • `/mute` — Volume controls',
            '`/loop` (`Off` / `Track` / `Queue`) • `/autoplay`',
            '`/join` • `/leave` • `/247` — Voice & 24/7 mode',
            '`/fav` • `/preset` — Personal & server playlists',
            '`/lyrics` • `/sleep` — Lyrics & sleep timer',
          ].join('\n'),
          inline: false,
        }
      )
      .setFooter({ text: 'Built by Mugs • TASMAC of Ascend RP' });

    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
};

module.exports = [
  playnext,
  skip,
  skipto,
  back,
  pause,
  resume,
  stop,
  replay,
  seek,
  forward,
  rewind,
  queueCmd,
  nowplaying,
  shuffle,
  remove,
  move,
  clear,
  volume,
  volup,
  voldown,
  mute,
  loop,
  autoplay,
  vibe,
  join,
  leave,
  mode247,
  lyrics,
  preset,
  sleep,
  fav,
  help,
];
