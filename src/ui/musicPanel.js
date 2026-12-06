const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
} = require('discord.js');
const { RepeatMode } = require('distube');

const COLORS = {
  SPOTIFY: 0x1db954,
  YOUTUBE: 0xff0033,
  SOUNDCLOUD: 0xff5500,
  PAUSED: 0xfee75c,
  QUEUE: 0x5865f2,
  SUCCESS: 0x57f287,
  ERROR: 0xed4245,
};

const VIBES = [
  { value: 'normal', label: 'Normal', emoji: '🎧', description: 'Clean original audio' },
  { value: 'bassboost', label: 'Bass Boost', emoji: '🔊', description: 'Deep punchy low-end' },
  { value: 'lofi', label: 'Lo-Fi', emoji: '☕', description: 'Warm mellow chill' },
  { value: 'nightcore', label: 'Nightcore', emoji: '⚡', description: 'Sped up & pitched' },
  { value: '3d', label: '8D Audio', emoji: '🌀', description: 'Spatial 360° rotation' },
  { value: 'vaporwave', label: 'Vaporwave', emoji: '🌆', description: 'Slowed & dreamy' },
];

/**
 * Build a sleek progress bar string for the currently playing track.
 */
function buildProgressBar(currentSeconds, totalSeconds, length = 13) {
  if (!totalSeconds || totalSeconds <= 0) {
    return '🔴 **LIVE STREAM**';
  }
  const ratio = Math.min(Math.max(currentSeconds / totalSeconds, 0), 1);
  const knobIndex = Math.min(Math.round(ratio * (length - 1)), length - 1);
  let bar = '';
  for (let i = 0; i < length; i++) {
    if (i === knobIndex) bar += '◈';
    else if (i < knobIndex) bar += '▰';
    else bar += '▱';
  }
  return bar;
}

function formatRepeatMode(mode) {
  if (mode === RepeatMode.SONG) return { label: 'Track', emoji: '🔂' };
  if (mode === RepeatMode.QUEUE) return { label: 'Queue', emoji: '🔁' };
  return { label: 'Off', emoji: '➡️' };
}

function detectSource(song) {
  const src = (song.source || '').toLowerCase();
  const url = (song.url || '').toLowerCase();
  if (src.includes('spotify') || url.includes('spotify.com')) {
    return { label: 'Spotify', emoji: '🟢', color: COLORS.SPOTIFY };
  }
  if (src.includes('soundcloud') || url.includes('soundcloud.com')) {
    return { label: 'SoundCloud', emoji: '🟠', color: COLORS.SOUNDCLOUD };
  }
  return { label: 'YouTube', emoji: '🔴', color: COLORS.YOUTUBE };
}

function getActiveVibe(queue) {
  const activeNames = queue.filters?.names || [];
  const matched = VIBES.find((v) => v.value !== 'normal' && activeNames.includes(v.value));
  return matched || VIBES[0];
}

function truncateText(text, maxLen = 58) {
  if (!text) return 'Unknown';
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

/**
 * Create the Now Playing Music Panel with rich visuals, emojis, icon-first buttons, and Audio Vibe dropdown.
 */
function createMusicPanel(queue, song, clientUser) {
  const isPaused = queue.paused;
  const source = detectSource(song);
  const loop = formatRepeatMode(queue.repeatMode);
  const activeVibe = getActiveVibe(queue);
  const upNextCount = Math.max(queue.songs.length - 1, 0);
  const nextSong = queue.songs[1];
  const progressBar = buildProgressBar(queue.currentTime, song.duration);
  const currentFmt = queue.formattedCurrentTime || '0:00';
  const totalFmt = song.isLive ? 'LIVE' : song.formattedDuration || '0:00';
  const artist = song.uploader?.name || 'Unknown';
  const requester = song.user ? `<@${song.user.id}>` : '`AutoPlay`';
  const waveLine = isPaused ? '⏸️  ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄' : '🎶  ▁▂▃▅▇▆▅▃▂▁▂▃▅▆▅▃';

  const embed = new EmbedBuilder()
    .setColor(isPaused ? COLORS.PAUSED : source.color)
    .setAuthor({
      name: `${isPaused ? '⏸️ PAUSED' : '🎶 NOW PLAYING'}  •  ${source.emoji} ${source.label.toUpperCase()}`,
      iconURL: clientUser?.displayAvatarURL({ size: 256 }) || undefined,
    })
    .setTitle(`🎧 ${truncateText(song.name || 'Unknown Track', 90)}`)
    .setURL(song.url || null)
    .setThumbnail(song.thumbnail || clientUser?.displayAvatarURL({ size: 256 }) || null)
    .setDescription(
      [
        `🎤 **Artist:** ${artist}  •  🙋 ${requester}`,
        '',
        `\`${waveLine}\``,
        `⏱️ \`${currentFmt}\`  ${progressBar}  \`${totalFmt}\``,
      ].join('\n')
    )
    .addFields(
      { name: '🔊 Volume', value: `\`${queue.volume}%\``, inline: true },
      { name: '✨ Vibe', value: `${activeVibe.emoji} \`${activeVibe.label}\``, inline: true },
      { name: `${loop.emoji} Loop`, value: `\`${loop.label}\``, inline: true }
    )
    .setFooter({
      text: `${clientUser?.username || 'Chandra'} Music  •  ♾️ AutoPlay: ${queue.autoplay ? 'On' : 'Off'}  •  📜 ${upNextCount} in queue`,
      iconURL:
        song.user?.displayAvatarURL({ size: 128 }) ||
        clientUser?.displayAvatarURL({ size: 128 }) ||
        undefined,
    })
    .setTimestamp();

  if (nextSong) {
    embed.addFields({
      name: `⏭️ Up Next (${upNextCount} queued)`,
      value: `🎵 **[${truncateText(nextSong.name, 55)}](${nextSong.url})** \`[${nextSong.formattedDuration || 'LIVE'}]\``,
      inline: false,
    });
  }

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('music_voldown')
      .setEmoji('🔉')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('music_back')
      .setEmoji('⏮️')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('music_pause')
      .setEmoji(isPaused ? '▶️' : '⏸️')
      .setStyle(isPaused ? ButtonStyle.Success : ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('music_skip')
      .setEmoji('⏭️')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('music_volup')
      .setEmoji('🔊')
      .setStyle(ButtonStyle.Secondary)
  );

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('music_shuffle')
      .setEmoji('🔀')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('music_loop')
      .setEmoji(loop.emoji === '🔂' ? '🔂' : '🔁')
      .setStyle(
        queue.repeatMode !== RepeatMode.DISABLED
          ? ButtonStyle.Success
          : ButtonStyle.Secondary
      ),
    new ButtonBuilder()
      .setCustomId('music_autoplay')
      .setEmoji('♾️')
      .setStyle(queue.autoplay ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('music_queue')
      .setLabel(String(upNextCount))
      .setEmoji('📜')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('music_stop')
      .setEmoji('⏹️')
      .setStyle(ButtonStyle.Danger)
  );

  const vibeMenu = new StringSelectMenuBuilder()
    .setCustomId('music_vibe')
    .setPlaceholder(`${activeVibe.emoji} Audio Vibe: ${activeVibe.label}`)
    .addOptions(
      VIBES.map((v) => ({
        label: v.label,
        value: v.value,
        emoji: v.emoji,
        description: v.description,
        default: v.value === activeVibe.value,
      }))
    );

  const row3 = new ActionRowBuilder().addComponents(vibeMenu);

  const row4 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('music_fav')
      .setLabel('Favorite')
      .setEmoji('❤️')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('music_favs')
      .setLabel('My Favorites')
      .setEmoji('⭐')
      .setStyle(ButtonStyle.Secondary)
  );

  return { embeds: [embed], components: [row1, row2, row3, row4] };
}

/**
 * Ephemeral select menu listing a user's saved favorite tracks for 1-click play.
 */
function createFavoritesMenu(favorites) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId('music_fav_play')
    .setPlaceholder(`⭐ Pick a favorite track (${favorites.length} saved)`)
    .addOptions(
      favorites.slice(0, 25).map((f, idx) => ({
        label: truncateText(f.name, 95),
        value: String(idx),
        emoji: '⭐',
        description: f.duration ? `Duration: ${f.duration}` : 'Saved favorite',
      }))
    );

  return {
    content: '⭐ **Your Favorite Tracks** — pick one to play immediately:',
    components: [new ActionRowBuilder().addComponents(menu)],
  };
}

/**
 * Instant transitional embed shown immediately when Skip or Back is clicked.
 */
function createTransitionEmbed(actionLabel, targetSong, clientUser) {
  const embed = new EmbedBuilder()
    .setColor(COLORS.QUEUE)
    .setAuthor({
      name: actionLabel,
      iconURL: clientUser?.displayAvatarURL({ size: 128 }) || undefined,
    })
    .setDescription(
      targetSong
        ? `🎵 **[${truncateText(targetSong.name, 70)}](${targetSong.url})** \`[${targetSong.formattedDuration || 'LIVE'}]\``
        : '⏳ *Fetching audio stream...*'
    );

  if (targetSong?.thumbnail) {
    embed.setThumbnail(targetSong.thumbnail);
  }

  return { embeds: [embed], components: [] };
}

/**
 * Compact embed when a single song is added to an existing queue.
 */
function createAddedSongEmbed(queue, song) {
  const position = Math.max(queue.songs.length - 1, 1);
  const source = detectSource(song);

  return new EmbedBuilder()
    .setColor(source.color)
    .setAuthor({
      name: `✨ Added to Queue  •  #${position}`,
      iconURL: song.user?.displayAvatarURL({ size: 128 }) || undefined,
    })
    .setDescription(
      `🎵 **[${truncateText(song.name, 75)}](${song.url})**\n⏱️ \`${song.formattedDuration || 'LIVE'}\`  •  ${source.emoji} ${source.label}  •  🎤 ${song.uploader?.name || 'Unknown'}`
    )
    .setThumbnail(song.thumbnail || null);
}

/**
 * Compact embed when a playlist (Spotify/YouTube) is added.
 */
function createAddedPlaylistEmbed(playlist) {
  return new EmbedBuilder()
    .setColor(COLORS.SUCCESS)
    .setAuthor({
      name: '💿 Playlist Added to Queue',
      iconURL: playlist.user?.displayAvatarURL({ size: 128 }) || undefined,
    })
    .setDescription(
      `🎶 **[${truncateText(playlist.name, 75)}](${playlist.url})**\n📀 Queued **${playlist.songs.length}** tracks  •  ⏱️ Total duration: \`${playlist.formattedDuration}\``
    )
    .setThumbnail(playlist.thumbnail || null);
}

/**
 * Embed for viewing the current queue (used by /queue and the Queue button).
 */
function createQueueEmbed(queue, clientUser) {
  const current = queue.songs[0];
  const upcoming = queue.songs.slice(1, 11);
  const remaining = Math.max(queue.songs.length - 11, 0);
  const loop = formatRepeatMode(queue.repeatMode);

  const lines = upcoming.map(
    (s, idx) =>
      `\`${idx + 1}.\` **[${truncateText(s.name, 48)}](${s.url})** \`[${s.formattedDuration || 'LIVE'}]\` — ${
        s.user ? `<@${s.user.id}>` : '`AutoPlay`'
      }`
  );

  const embed = new EmbedBuilder()
    .setColor(COLORS.QUEUE)
    .setAuthor({
      name: '📜 Server Music Queue',
      iconURL: clientUser?.displayAvatarURL({ size: 128 }) || undefined,
    })
    .setThumbnail(current?.thumbnail || null)
    .addFields({
      name: '🎶 Now Playing',
      value: current
        ? `🎧 **[${truncateText(current.name, 65)}](${current.url})** \`[${current.formattedDuration || 'LIVE'}]\``
        : 'Nothing playing',
    })
    .setDescription(
      upcoming.length > 0
        ? `**📋 Up Next:**\n${lines.join('\n')}${
            remaining > 0 ? `\n\n*➕ ...and ${remaining} more track(s)*` : ''
          }`
        : '*No other songs in the queue.*'
    )
    .setFooter({
      text: `📀 ${queue.songs.length} track(s)  •  ⏱️ ${queue.formattedDuration}  •  🔊 ${queue.volume}%  •  ${loop.emoji} Loop: ${loop.label}`,
    });

  return embed;
}

module.exports = {
  COLORS,
  createMusicPanel,
  createTransitionEmbed,
  createAddedSongEmbed,
  createAddedPlaylistEmbed,
  createQueueEmbed,
  createFavoritesMenu,
};
