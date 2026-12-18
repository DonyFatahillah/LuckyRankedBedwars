const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const PlayerModel = require('../../models/PlayerSchema');
const { redis } = require('../../utils/redisClient');
const { getActiveGames } = require('../../queue/queueManager');
const { syncPlayerProfiles } = require('../../utils/playerProfileSync');

// Only gameplay statistics: preserve linked accounts, names, prefix preference,
// premium settings, UUIDs, and link/IGN-update metadata.
const RESET_STATS = {
  elo: 0, wins: 0, losses: 0, kills: 0, deaths: 0,
  diamonds: 0, emeralds: 0, iron: 0, gold: 0,
  winstreak: 0, mvps: 0, bedsBroken: 0,
  double_elo: 0, double_wins: 0, double_losses: 0,
  double_kills: 0, double_deaths: 0,
  double_diamonds: 0, double_emeralds: 0, double_iron: 0, double_gold: 0,
  double_winstreaks: 0, double_mvps: 0, double_bedsbroken: 0,
  recentlyPlayed: [], lastPlayedAt: 0
};
let resetting = false;

async function clearStatCaches() {
  // SCAN avoids blocking Redis. Never delete active games or historical logs.
  for (const pattern of ['player.cache:*', 'elo:*']) {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      cursor = next;
      if (keys.length) {
        await redis.del(...keys);
        for (const key of keys) {
          if (key.startsWith('player.cache:')) {
            await redis.publish('data.cache', JSON.stringify({ action: 'invalidate', key }));
          }
        }
      }
    } while (cursor !== '0');
  }
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('statsresetall')
    .setDescription('Reset ALL normal/doubles statistics and sync Discord profiles')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false),

  async execute(interaction) {
    await interaction.deferReply({ ephemeral: true });
    if (!interaction.guild) {
      return interaction.editReply({ content: '❌ This command must be used in a server.' });
    }
    if (resetting) {
      return interaction.editReply({ content: '⚠️ A statistics reset is already in progress.' });
    }

    resetting = true;
    let databaseReset = false;
    try {
      const activeGames = await getActiveGames();
      if (activeGames.length) {
        return interaction.editReply({ content: '⚠️ Finish or void all active matches before resetting statistics.' });
      }

      await PlayerModel.updateMany({}, { $set: RESET_STATS });
      databaseReset = true;
      let cacheClearFailed = false;
      try {
        await clearStatCaches();
      } catch (err) {
        cacheClearFailed = true;
        console.error('[StatsResetAll] Redis clear failed:', err);
      }

      await interaction.editReply({ content: '⏳ Normal and doubles stats reset. Refreshing Redis, rank roles, and Elo prefixes...' });
      const result = await syncPlayerProfiles(interaction.guild);
      const warnings = [];
      if (cacheClearFailed || result.cacheFailed) warnings.push('Some Redis updates failed; check the bot logs and retry synchronization before starting matches.');
      if (result.nicknameFailed || result.roleFailed) warnings.push('Some nicknames or rank roles could not be updated. Check the bot’s Manage Nicknames/Manage Roles permissions and role hierarchy.');

      await interaction.editReply({ content:
        `✅ All normal and doubles statistics have been reset to 0. Synced ${result.synced} verified Discord profiles; skipped ${result.skipped} absent, bot, or unverified accounts. Account details and match history logs were preserved.` +
        (warnings.length ? `\n⚠️ ${warnings.join('\n⚠️ ')}` : '')
      });
    } catch (err) {
      console.error('[StatsResetAll] Error:', err);
      await interaction.editReply({ content: databaseReset
        ? '⚠️ Statistics were reset, but profile/cache synchronization failed. Check the logs; startup sync will retry on the next restart.'
        : '❌ Failed to reset statistics.'
      });
    } finally {
      resetting = false;
    }
  }
};
