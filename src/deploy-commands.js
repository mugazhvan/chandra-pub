require('dotenv').config();
const { REST, Routes } = require('discord.js');
const playCommand = require('./commands/play');
const controlCommands = require('./commands/controls');

const token = process.env.DISCORD_TOKEN;
const clientId = process.env.CLIENT_ID;
const useGlobal = process.argv.includes('--global');
const guildIds = (process.env.GUILD_ID || '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);

if (!token || !clientId) {
  console.error('❌ Missing DISCORD_TOKEN or CLIENT_ID in .env');
  process.exit(1);
}

const commands = [playCommand, ...controlCommands].map((c) => c.data.toJSON());
const rest = new REST({ version: '10' }).setToken(token);

async function clearStaleGuildCommands() {
  const guilds = await rest.get(Routes.userGuilds()).catch(() => []);
  for (const g of guilds) {
    const existing = await rest.get(Routes.applicationGuildCommands(clientId, g.id)).catch(() => []);
    if (Array.isArray(existing) && existing.length > 0) {
      await rest.put(Routes.applicationGuildCommands(clientId, g.id), { body: [] });
      console.log(`🧹 Cleared ${existing.length} old guild command(s) from "${g.name}" (${g.id}) to avoid duplicates.`);
    }
  }
}

(async () => {
  try {
    console.log(`🔄 Deploying ${commands.length} slash command(s)...`);

    if (!useGlobal && guildIds.length > 0) {
      for (const gid of guildIds) {
        await rest.put(Routes.applicationGuildCommands(clientId, gid), {
          body: commands,
        });
        console.log(`✅ Deployed ${commands.length} guild command(s) to server ${gid} (instant).`);
      }
    } else {
      await rest.put(Routes.applicationCommands(clientId), {
        body: commands,
      });
      console.log(`✅ Deployed ${commands.length} global command(s) across all servers!`);
      await clearStaleGuildCommands();
    }
  } catch (err) {
    console.error('❌ Failed to deploy commands:', err);
    process.exit(1);
  }
})();
