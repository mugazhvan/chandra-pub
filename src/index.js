require('dotenv').config();
const path = require('path');
const {
  ActivityType,
  Client,
  Collection,
  Events: DiscordEvents,
  GatewayIntentBits,
  MessageFlags,
  Routes,
} = require('discord.js');
const { generateDependencyReport } = require('@discordjs/voice');
const { DisTube, Events: DisTubeEvents } = require('distube');

const { SmartSpotifyPlugin } = require('./plugins/smartSpotifyPlugin');
const { SmartYouTubePlugin, SmartYtDlpPlugin } = require('./plugins/smartYouTubePlugin');
const { SoundCloudPlugin } = require('@distube/soundcloud');
const { loadJsonCookies, resolveCookiesFile, ensureYtDlp } = require('./plugins/ytdlpHelper');
const { ensureFfmpeg } = require('./plugins/ffmpegHelper');
const { SAFE_ALLOWED_MENTIONS, sanitizeErrorMessage } = require('./utils/security');
const { is247Enabled } = require('./utils/guildStore');
const playCommand = require('./commands/play');
const controlCommands = require('./commands/controls');
const {
  handleMusicButton,
  handleMusicSelect,
  handleFavoritePlaySelect,
} = require('./handlers/buttonHandler');
const {
  createMusicPanel,
  createAddedSongEmbed,
  createAddedPlaylistEmbed,
} = require('./ui/musicPanel');

if (!process.env.DISCORD_TOKEN) {
  console.error('❌ Missing DISCORD_TOKEN. Copy .env.example to .env and fill in your credentials.');
  process.exit(1);
}

const EMPTY_VC_LEAVE_DELAY_MS = 15_000;
const PREFETCH_DELAY_MS = 5000;
const PROGRESS_UPDATE_INTERVAL_MS = 15_000;

async function start() {
  const ffmpegPath = await ensureFfmpeg();
  await ensureYtDlp().catch((err) => console.warn('⚠️ yt-dlp warmup warning:', err.message));

  const client = new Client({
    allowedMentions: SAFE_ALLOWED_MENTIONS,
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
    ],
  });

  client.commands = new Collection();
  for (const cmd of [playCommand, ...controlCommands]) {
    client.commands.set(cmd.data.name, cmd);
  }

  const spotifyOptions =
    process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET
      ? {
          api: {
            clientId: process.env.SPOTIFY_CLIENT_ID,
            clientSecret: process.env.SPOTIFY_CLIENT_SECRET,
          },
        }
      : {};

  const youtubeCookies = loadJsonCookies();
  const cookiesFile = resolveCookiesFile();
  const soundcloudPlugin = new SoundCloudPlugin();

  client.distube = new DisTube(client, {
    ffmpeg: {
      path: ffmpegPath,
      args: {
        input: {
          probesize: 32768,
        },
      },
    },
    customFilters: {
      bassboost:
        'highpass=f=30,volume=0.58,lowshelf=f=95:g=6:t=q:w=0.7,equalizer=f=260:t=q:w=1.2:g=-2,highshelf=f=4500:g=1.5:t=q:w=0.7,alimiter=level_in=1:level_out=1:limit=0.89:attack=7:release=80',
      lofi:
        'asetrate=48000*0.96,aresample=48000,highpass=f=40,equalizer=f=220:t=q:w=1.0:g=2.5,highshelf=f=6000:g=-5.5:t=q:w=0.7,lowpass=f=9500,volume=0.78,alimiter=level_in=1:level_out=1:limit=0.89:attack=7:release=80',
      nightcore:
        'asetrate=48000*1.16,aresample=48000,highpass=f=35,lowshelf=f=110:g=2.5:t=q:w=0.7,highshelf=f=7000:g=-1.5:t=q:w=0.7,volume=0.72,alimiter=level_in=1:level_out=1:limit=0.89:attack=5:release=60',
      vaporwave:
        'asetrate=48000*0.85,aresample=48000,highpass=f=35,highshelf=f=7500:g=-4:t=q:w=0.7,lowpass=f=11500,aecho=0.85:0.78:65|110:0.20|0.12,volume=1.15,alimiter=level_in=1:level_out=1:limit=0.89:attack=7:release=80',
      '3d':
        'highpass=f=35,apulsator=mode=sine:hz=0.12:amount=0.65:width=1.2,aecho=0.85:0.78:50|85:0.16|0.10,volume=1.35,alimiter=level_in=1:level_out=1:limit=0.89:attack=7:release=80',
    },
    emitNewSongOnly: true,
    savePreviousSongs: true,
    plugins: [
      new SmartYouTubePlugin({
        ...(youtubeCookies ? { cookies: youtubeCookies } : {}),
        fallbackPlugin: soundcloudPlugin,
      }),
      new SmartSpotifyPlugin(spotifyOptions),
      soundcloudPlugin,
      new SmartYtDlpPlugin(),
    ],
  });

  // Serialize panel create/delete per guild so PLAY_SONG and FINISH never race
  const activePanels = new Map();
  const panelLocks = new Map();
  const emptyVcTimers = new Map();
  const prefetchTimers = new Map();
  const progressTimers = new Map();
  const activeVcStatusChannels = new Map();
  client.sleepTimers = new Map();
  let presenceTimer = null;

  function stopProgressTicker(guildId) {
    const timer = progressTimers.get(guildId);
    if (timer) {
      clearInterval(timer);
      progressTimers.delete(guildId);
    }
  }

  function startProgressTicker(guildId) {
    stopProgressTicker(guildId);
    const timer = setInterval(() => {
      const queue = client.distube.getQueue(guildId);
      if (!queue || queue.stopped || !queue.songs.length) {
        stopProgressTicker(guildId);
        return;
      }
      if (queue.paused || queue.songs[0]?.isLive) return;
      client.refreshMusicPanel?.(guildId);
    }, PROGRESS_UPDATE_INTERVAL_MS);
    timer.unref();
    progressTimers.set(guildId, timer);
  }

  client.clearSleepTimer = (guildId) => {
    const timer = client.sleepTimers.get(guildId);
    if (timer) {
      clearTimeout(timer);
      client.sleepTimers.delete(guildId);
    }
  };

  async function setVoiceStatus(guildId, channelId, text) {
    if (!channelId) return;
    if (text) {
      activeVcStatusChannels.set(guildId, channelId);
    } else {
      activeVcStatusChannels.delete(guildId);
    }
    const status = text ? String(text).slice(0, 120) : '';
    try {
      await client.rest.put(Routes.channelVoiceStatus(channelId), {
        body: { status },
      });
    } catch {
      // Bot may lack Set Voice Channel Status permission in that channel
    }
  }

  function clearVoiceStatus(guildId) {
    const channelId = activeVcStatusChannels.get(guildId);
    if (!channelId) return;
    setVoiceStatus(guildId, channelId, '');
  }

  function runPanelTask(guildId, task) {
    const prev = panelLocks.get(guildId) || Promise.resolve();
    const next = prev.then(task, task).finally(() => {
      if (panelLocks.get(guildId) === next) {
        panelLocks.delete(guildId);
      }
    });
    panelLocks.set(guildId, next);
    return next;
  }

  async function cleanupPanel(guildId) {
    const oldMsg = activePanels.get(guildId);
    if (!oldMsg) return;
    activePanels.delete(guildId);
    try {
      await oldMsg.delete();
    } catch {
      // Message may already be deleted or missing Manage Messages permission
    }
  }

  client.refreshMusicPanel = (guildId) =>
    runPanelTask(guildId, async () => {
      const panelMsg = activePanels.get(guildId);
      const queue = client.distube.getQueue(guildId);
      if (!panelMsg || !queue || queue.stopped || !queue.songs.length) return;

      const panel = createMusicPanel(queue, queue.songs[0], client.user);
      const channel = panelMsg.channel;

      // If 4+ messages were sent after the panel, delete the old one and repost at the bottom
      let shouldRepost = false;
      if (channel?.lastMessageId && channel.lastMessageId !== panelMsg.id) {
        const recent = await channel.messages.fetch({ limit: 4 }).catch(() => null);
        if (recent && !recent.has(panelMsg.id)) {
          shouldRepost = true;
        }
      }

      if (shouldRepost) {
        await cleanupPanel(guildId);
        try {
          const sent = await channel.send(panel);
          activePanels.set(guildId, sent);
        } catch {
          // Ignore send failure (e.g. missing Send Messages permission)
        }
        return;
      }

      try {
        await panelMsg.edit(panel);
      } catch {
        // Old panel was manually deleted — repost a fresh one
        activePanels.delete(guildId);
        try {
          const sent = await channel.send(panel);
          activePanels.set(guildId, sent);
        } catch {
          // Ignore send failure
        }
      }
    });

  client.setActivePanel = (guildId, msg) =>
    runPanelTask(guildId, async () => {
      await cleanupPanel(guildId);
      if (msg) activePanels.set(guildId, msg);
    });

  function updatePresence() {
    if (!client.user) return;
    clearTimeout(presenceTimer);
    presenceTimer = setTimeout(() => {
      if (!client.user) return;
      const totalServers = client.guilds.cache.size;
      const voices = client.distube.voices.collection;
      const playingServers = [...client.distube.queues.collection.values()].filter(
        (q) => q.songs?.length > 0 && (q.isPlaying() || q.isPaused())
      ).length;

      let listenersInVc = 0;
      for (const voice of voices.values()) {
        const ch = voice.channel;
        if (ch?.members) {
          listenersInVc += ch.members.filter((m) => !m.user.bot).size;
        }
      }

      const serverWord = totalServers === 1 ? 'server' : 'servers';
      const vcWord = listenersInVc === 1 ? 'person in VC' : 'people in VC';
      const statusText = `${playingServers}/${totalServers} ${serverWord} • ${listenersInVc} ${vcWord}`;

      client.user.setPresence({
        activities: [{ name: statusText, type: ActivityType.Listening }],
        status: 'online',
      });
    }, 500);
    presenceTimer.unref();
  }

  function clearEmptyVcTimer(guildId) {
    const timer = emptyVcTimers.get(guildId);
    if (timer) {
      clearTimeout(timer);
      emptyVcTimers.delete(guildId);
    }
  }

  function checkEmptyVc(guild) {
    if (!guild) return;
    const guildId = guild.id;
    if (is247Enabled(guildId)) {
      clearEmptyVcTimer(guildId);
      return;
    }
    const voice = client.distube.voices.get(guildId);
    if (!voice) {
      clearEmptyVcTimer(guildId);
      return;
    }

    const botChannel = guild.members.me?.voice?.channel || voice.channel;
    const humans = botChannel ? botChannel.members.filter((m) => !m.user.bot).size : 0;

    if (humans > 0) {
      clearEmptyVcTimer(guildId);
      return;
    }

    if (emptyVcTimers.has(guildId)) return;

    const timer = setTimeout(async () => {
      emptyVcTimers.delete(guildId);
      const currentVoice = client.distube.voices.get(guildId);
      if (!currentVoice) return;

      const currentChannel = guild.members.me?.voice?.channel || currentVoice.channel;
      const remainingHumans = currentChannel
        ? currentChannel.members.filter((m) => !m.user.bot).size
        : 0;
      if (remainingHumans > 0) return;

      const queue = client.distube.getQueue(guildId);
      const textChannel = queue?.textChannel;
      try {
        if (queue) {
          await queue.stop();
        }
      } catch {
        // Ignore stop errors if queue already ended
      }
      try {
        client.distube.voices.leave(guildId);
      } catch {
        // Ignore leave errors if already disconnected
      }
      await runPanelTask(guildId, () => cleanupPanel(guildId));
      textChannel?.send('👋 Left the voice channel because everyone left.').catch(() => {});
      updatePresence();
    }, EMPTY_VC_LEAVE_DELAY_MS);
    timer.unref();
    emptyVcTimers.set(guildId, timer);
  }

  client.checkEmptyVc = checkEmptyVc;

  function scheduleNextPrefetch(queue) {
    const guildId = queue?.id;
    if (!guildId) return;
    const existing = prefetchTimers.get(guildId);
    if (existing) clearTimeout(existing);

    const nextSong = queue.songs?.[1];
    if (!nextSong) return;
    if (nextSong.stream?.url || nextSong.stream?.song?.stream?.url) return;

    const timer = setTimeout(() => {
      prefetchTimers.delete(guildId);
      const currentQueue = client.distube.getQueue(guildId);
      const target = currentQueue?.songs?.[1];
      if (!target) return;
      if (target.stream?.url || target.stream?.song?.stream?.url) return;
      client.distube.handler.attachStreamInfo(target).catch(() => {});
    }, PREFETCH_DELAY_MS);
    timer.unref();
    prefetchTimers.set(guildId, timer);
  }

  client.once(DiscordEvents.ClientReady, (readyClient) => {
    console.log(`✅ Logged in as ${readyClient.user.tag}`);
    console.log(
      cookiesFile
        ? `🍪 YouTube cookies loaded from ${path.basename(cookiesFile)}`
        : '⚠️ No YouTube cookies loaded (cookies.txt / cookies.json / YOUTUBE_COOKIES not set)'
    );
    console.log(generateDependencyReport());
    updatePresence();
  });

  client.on(DiscordEvents.GuildCreate, updatePresence);
  client.on(DiscordEvents.GuildDelete, updatePresence);

  client.on(DiscordEvents.VoiceStateUpdate, (oldState, newState) => {
    const guild = newState.guild || oldState.guild;
    if (!guild) return;
    checkEmptyVc(guild);
    updatePresence();
  });

  client.on(DiscordEvents.InteractionCreate, async (interaction) => {
    if (interaction.isAutocomplete()) {
      const command = client.commands.get(interaction.commandName);
      if (command?.autocomplete) {
        await command.autocomplete(interaction, client).catch(() => {});
      }
      return;
    }

    if (!interaction.inGuild()) {
      if (interaction.isRepliable()) {
        return interaction.reply({
          content: '❌ Please use my commands inside a server voice channel.',
          flags: MessageFlags.Ephemeral,
        });
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith('music_')) {
      return handleMusicButton(interaction, client);
    }

    if (interaction.isStringSelectMenu() && interaction.customId === 'music_vibe') {
      return handleMusicSelect(interaction, client);
    }

    if (interaction.isStringSelectMenu() && interaction.customId === 'music_fav_play') {
      return handleFavoritePlaySelect(interaction, client);
    }

    if (!interaction.isChatInputCommand()) return;

    const command = client.commands.get(interaction.commandName);
    if (!command) return;

    try {
      await command.execute(interaction, client);
    } catch (err) {
      console.error(`Command /${interaction.commandName} failed:`, err);
      const payload = {
        content: '❌ An unexpected error occurred while running that command.',
        flags: MessageFlags.Ephemeral,
      };
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  });

  client.distube.on(DisTubeEvents.PLAY_SONG, (queue, song) => {
    clearEmptyVcTimer(queue.id);
    checkEmptyVc(queue.textChannel?.guild);
    scheduleNextPrefetch(queue);
    startProgressTicker(queue.id);
    updatePresence();

    const vcId =
      queue.voice?.channel?.id ||
      queue.textChannel?.guild?.members?.me?.voice?.channelId;
    const artist = song.uploader?.name;
    const vcStatus = artist ? `🎶 ${song.name} — ${artist}` : `🎶 ${song.name}`;
    setVoiceStatus(queue.id, vcId, vcStatus);

    if (!queue.textChannel) return;
    runPanelTask(queue.id, async () => {
      await cleanupPanel(queue.id);
      if (queue.stopped || !queue.songs.length) return;
      try {
        const panel = createMusicPanel(queue, song, client.user);
        const sent = await queue.textChannel.send(panel);
        activePanels.set(queue.id, sent);
      } catch (err) {
        console.error('Failed to send Music Panel:', err);
      }
    });
  });

  client.distube.on(DisTubeEvents.ADD_SONG, async (queue, song) => {
    scheduleNextPrefetch(queue);
    if (!queue.textChannel || queue.songs.length <= 1) return;
    client.refreshMusicPanel?.(queue.id);
    try {
      await queue.textChannel.send({
        embeds: [createAddedSongEmbed(queue, song)],
      });
    } catch (err) {
      console.error('Failed to send Add Song embed:', err);
    }
  });

  client.distube.on(DisTubeEvents.ADD_LIST, async (queue, playlist) => {
    scheduleNextPrefetch(queue);
    if (!queue.textChannel) return;
    if (queue.songs.length > 1) {
      client.refreshMusicPanel?.(queue.id);
    }
    try {
      await queue.textChannel.send({
        embeds: [createAddedPlaylistEmbed(playlist)],
      });
    } catch (err) {
      console.error('Failed to send Add Playlist embed:', err);
    }
  });

  client.distube.on(DisTubeEvents.FINISH, (queue) => {
    stopProgressTicker(queue.id);
    clearVoiceStatus(queue.id);
    updatePresence();
    runPanelTask(queue.id, async () => {
      await cleanupPanel(queue.id);
      await queue.textChannel?.send('✅ Queue finished!').catch(() => {});
    });
  });

  client.distube.on(DisTubeEvents.DISCONNECT, (queue) => {
    clearEmptyVcTimer(queue.id);
    stopProgressTicker(queue.id);
    client.clearSleepTimer(queue.id);
    clearVoiceStatus(queue.id);
    const pTimer = prefetchTimers.get(queue.id);
    if (pTimer) {
      clearTimeout(pTimer);
      prefetchTimers.delete(queue.id);
    }
    updatePresence();
    runPanelTask(queue.id, () => cleanupPanel(queue.id));
  });

  client.distube.on(DisTubeEvents.DELETE_QUEUE, (queue) => {
    if (queue?.id) {
      stopProgressTicker(queue.id);
      client.clearSleepTimer(queue.id);
      clearVoiceStatus(queue.id);
    }
    updatePresence();
  });

  client.distube.on(DisTubeEvents.FFMPEG_DEBUG, (debug) => {
    if (/signal=SIGKILL/i.test(debug)) return;
    if (/error|403|404|failed|tls|ssl/i.test(debug) || (/exit: code=/i.test(debug) && !/code=0\b/i.test(debug))) {
      console.log('[FFmpeg]', sanitizeErrorMessage(debug, 300));
    }
  });

  client.distube.on(DisTubeEvents.DEBUG, (debug) => {
    if (/error|disconnect|joining voice|started playing/i.test(debug)) {
      console.log('[DisTube]', debug);
    }
  });

  client.distube.on(DisTubeEvents.ERROR, async (error, queue) => {
    const safeMsg = sanitizeErrorMessage(error);
    console.error('DisTube error:', safeMsg);
    await queue?.textChannel?.send(`❌ Playback error: \`${safeMsg}\``).catch(() => {});

    if (/blocked this server ip|cookies\.txt|cookies\.json/i.test(safeMsg) && queue?.songs?.length > 1) {
      await queue.stop().catch(() => {});
    }
  });

  await client.login(process.env.DISCORD_TOKEN);
}

start().catch((err) => {
  console.error('❌ Fatal startup error:', err);
  process.exit(1);
});
