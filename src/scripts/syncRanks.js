// src/scripts/syncRanks.js
require('dotenv').config();
const { syncPlayerProfiles } = require('../utils/playerProfileSync');

module.exports = async function runRankSync(client, membersArg = null) {
  const guildId = process.env.GUILD_ID;
  if (!guildId) {
    console.error('[Rank Sync] Missing GUILD_ID in .env');
    return;
  }

  const guild = await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) {
    console.error('[Rank Sync] Failed to fetch guild');
    return;
  }

  return syncPlayerProfiles(guild, membersArg);
};
