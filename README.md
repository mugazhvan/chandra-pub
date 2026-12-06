<div align="center">

# 🌙 Chandra

**High-Fidelity Discord Music Bot for YouTube, Spotify & SoundCloud**

[![Add to Discord](https://img.shields.io/badge/Add%20Chandra%20to%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white)](https://discord.com/oauth2/authorize?client_id=1576194269448773654)
[![Discord.js](https://img.shields.io/badge/discord.js-v14-5865F2?style=for-the-badge&logo=discord&logoColor=white)](https://discord.js.org/)
[![DisTube](https://img.shields.io/badge/DisTube-v5-FF0033?style=for-the-badge&logo=youtube&logoColor=white)](https://distube.js.org/)
[![License](https://img.shields.io/badge/License-MIT-57F287?style=for-the-badge)](./LICENSE)

*Built for **TASMAC of Ascend RP** by **Mugs** — engineered for crisp audio, instant controls, and zero-friction listening.*

[Invite Bot](https://discord.com/oauth2/authorize?client_id=1576194269448773654) • [Features](#-features) • [Audio Vibes](#-audio-vibes) • [Commands](#-slash-commands-33) • [Self-Hosting](#-self-hosting)

</div>

---

## ✨ Features

| Feature | What it does |
| :--- | :--- |
| **🎵 Multi-Source Streaming** | Play tracks, albums, and playlists from **YouTube**, **Spotify**, and **SoundCloud** — with automatic cookie-free SoundCloud fallback if YouTube blocks a datacenter IP. |
| **🎛️ Sticky Live Music Panel** | Real-time 15s progress bar, waveform display, instant `<50ms` button ACKs, and automatic reposting at the bottom of the channel when buried by chat. |
| **⚡ RAM-Cached EQ Switching** | Streams are cached in memory (`Range`-capable) so switching Audio Vibes, seeking, or replaying happens without re-downloading or spiking CPU. |
| **⭐ Zero-Search Favorites** | Save unlimited tracks with **❤️ Favorite** or `/fav add`. Open `/play` or click **⭐ My Favorites** to launch your saved tracks without typing a search. |
| **💿 Shared Server Presets** | Curate server-wide playlists with `/preset add <name>` that anyone in the server can queue with `/preset play`. |
| **🌙 24/7 Mode, Lyrics & Sleep** | Keep Chandra in a voice channel 24/7 (`/247`), pull live lyrics (`/lyrics`), set an auto-leave timer (`/sleep`), and auto-update **Voice Channel Status** with the playing song. |
| **🛡️ Hardened Security** | SSRF & private-IP blocking, CLI flag injection guards, proxy/token redaction, per-user rate limits, and global `allowedMentions` ping protection. |

---

## 🖥️ Interactive Player Preview

```text
🎶 NOW PLAYING  •  🔴 YOUTUBE
🎧 Midnight City — M83
🎤 Artist: M83  •  🙋 @Listener

🎶  ▁▂▃▅▇▆▅▃▂▁▂▃▅▆▅▃
⏱️ 01:42  ▰▰▰▰▰◈▱▱▱▱▱▱▱  04:03

🔊 Volume: 80%    ✨ Vibe: 🌀 8D Audio    ➡️ Loop: Off
⏭️ Up Next (2 queued): 🎵 After Hours [06:01]

[ 🔉 ] [ ⏮️ ] [ ⏸️ ] [ ⏭️ ] [ 🔊 ]
[ 🔀 ] [ 🔁 ] [ ♾️ ] [ 📜 2 ] [ ⏹️ ]
[ 🌀 Audio Vibe: 8D Audio                      ▾ ]
[ ❤️ Favorite ] [ ⭐ My Favorites ]
```

---

## ✨ Audio Vibes (`/vibe`)

Studio-tuned FFmpeg filter chains with pre-boost headroom and `-1 dBFS` peak limiting (`alimiter`) so tracks never clip or distort:

| Mode | Effect |
| :--- | :--- |
| 🎧 **Normal** | Clean, untouched original audio |
| 🔊 **Bass Boost** | Tight sub-30Hz cut, smooth `95Hz` low-shelf punch, `260Hz` mud cleanup & vocal clarity |
| ☕ **Lo-Fi** | Gentle `0.96x` slowdown with warm analog `6kHz` roll-off |
| ⚡ **Nightcore** | Energetic `1.16x` speed/pitch with kick punch & sibilance control |
| 🌀 **8D Audio** | Smooth 360° spatial orbit (`apulsator`) with subtle room depth |
| 🌆 **Vaporwave** | Dreamy `0.85x` slowed pitch with soft dual-tap ambient echo |

---

## 📜 Slash Commands (33)

<details open>
<summary><b>🎵 Playback & Seeking (12)</b></summary>

| Command | Description |
| :--- | :--- |
| `/play <query>` | Play or search YouTube / Spotify / SoundCloud (with live autocomplete & Favorites) |
| `/playnext <query>` | Queue a track to play immediately after the current song |
| `/pause` / `/resume` | Pause or resume playback |
| `/skip` / `/skipto <pos>` | Skip current track or jump directly to a queued track number |
| `/back` | Play the previous track in history |
| `/replay` | Restart the current song from `0:00` |
| `/seek <time>` | Jump to a timestamp (e.g. `1:30` or `90`) |
| `/forward [sec]` / `/rewind [sec]` | Seek forward or backward (default `15s`) |
| `/stop` | Stop playback and clear the queue |

</details>

<details>
<summary><b>📋 Queue & Playlists (8)</b></summary>

| Command | Description |
| :--- | :--- |
| `/nowplaying` | Show or move the interactive Music Panel to the bottom |
| `/queue` | View upcoming tracks in the queue |
| `/shuffle` | Shuffle all upcoming tracks |
| `/remove <pos>` | Remove a specific track from the queue |
| `/move <from> <to>` | Reorder an upcoming track in the queue |
| `/clear` | Clear upcoming tracks without stopping the current song |
| `/fav <add\|play\|list\|remove\|clear>` | Save and play unlimited personal favorite tracks |
| `/preset <add\|play\|list\|delete>` | Create and play shared server playlists |

</details>

<details>
<summary><b>🔊 Audio, Voice & Extras (13)</b></summary>

| Command | Description |
| :--- | :--- |
| `/vibe <mode>` | Switch Audio Vibe (`Normal`, `Bass Boost`, `Lo-Fi`, `Nightcore`, `8D Audio`, `Vaporwave`) |
| `/volume <0-100>` | Set exact playback volume |
| `/volup` / `/voldown` | Adjust volume by ±10% |
| `/mute` | Toggle mute/unmute (remembers previous volume) |
| `/loop <off\|song\|queue>` | Set repeat mode |
| `/autoplay` | Toggle AutoPlay for continuous related tracks |
| `/247` | Toggle 24/7 mode (stay in VC even when empty) |
| `/lyrics [query]` | Fetch lyrics for the current track or any song |
| `/sleep <minutes>` | Auto-stop and leave VC after a timer (`0` to cancel) |
| `/join` / `/leave` | Connect or disconnect from your voice channel |
| `/help` | Show the in-Discord command guide |

</details>

---

## 🚀 Self-Hosting

### Prerequisites
- **Node.js** `v20+` (tested on `v24`)
- A Discord Application & Bot Token from the [Discord Developer Portal](https://discord.com/developers/applications)

### Setup
```bash
# 1. Clone the repository
git clone https://github.com/mugazhvan/chandra-pub.git
cd chandra-pub

# 2. Install dependencies
npm install

# 3. Configure environment variables
cp .env.example .env
```

Edit `.env` with your credentials:
- `DISCORD_TOKEN` — Your bot token
- `CLIENT_ID` — Your application client ID
- `GUILD_ID` — Leave blank for global commands, or set server ID(s) for instant testing
- `SPOTIFY_CLIENT_ID` & `SPOTIFY_CLIENT_SECRET` *(optional)* — Recommended for large Spotify playlists
- `YTDLP_PROXY` *(optional)* — Residential/ISP proxy URL if hosting on a datacenter IP

```bash
# 4. Deploy slash commands & start the bot
npm run deploy
npm start
```

---

## 📄 Legal & License

- [Terms of Service](https://mugazhvan.github.io/chandra-legal/terms.html) • [Privacy Policy](https://mugazhvan.github.io/chandra-legal/privacy.html)
- Licensed under the [MIT License](./LICENSE) — Built by **Mugs**.
