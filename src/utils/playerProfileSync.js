const PlayerModel = require('../models/PlayerSchema');
const Player = require('../models/Player');
const { redis } = require('./redisClient');
const { updateRankRoles } = require('./EloRank');
const { isInDoublesQueue } = require('./isInDoublesQueue');

// MongoDB is authoritative here: never load a stale Player cache and save it
// back over a reset, newer username, or doubles statistics.
async function syncPlayerProfiles(guild, membersArg = null) {
  const players = await PlayerModel.find({}).lean();
  const members = membersArg || await guild.members.fetch({ withPresences: false });
  const verifiedRoleId = process.env.VERIFIED_ROLE_ID || '1401289452633985086';
  const result = { total: players.length, synced: 0, skipped: 0, cacheFailed: 0, nicknameFailed: 0, roleFailed: 0 };

  // Sequential Discord updates let discord.js handle rate limits without a burst.
  for (const data of players) {
    try {
      const elo = Number.isFinite(data.elo) ? data.elo : 0;
      await redis.set(`elo:${data.userId}`, elo);
      await redis.set(`player.cache:${data.userId}`, JSON.stringify({ ...data, elo }), 'EX', 3600);
      await redis.publish('data.cache', JSON.stringify({ action: 'invalidate', key: `player.cache:${data.userId}` }));
    } catch (err) {
      result.cacheFailed++;
      console.error(`[Profile Sync] Failed to refresh cache for ${data.userId}:`, err.message);
    }

    const member = members.get(data.userId);
    if (!member || member.user.bot || !member.roles.cache.has(verifiedRoleId)) {
      result.skipped++;
      continue;
    }

    const player = new Player(member, data);
    try {
      const nickname = player.getNickname(await isInDoublesQueue(member));
      if (member.nickname !== nickname) await member.setNickname(nickname);
    } catch (err) {
      result.nicknameFailed++;
      console.error(`[Profile Sync] Failed to update nickname for ${data.userId}:`, err.message);
    }

    try {
      if (await updateRankRoles(member, player.elo) === false) result.roleFailed++;
    } catch (err) {
      result.roleFailed++;
      console.error(`[Profile Sync] Failed to update rank roles for ${data.userId}:`, err.message);
    }
    result.synced++;
  }

  console.log(`[Profile Sync] Processed ${result.total} players; synced ${result.synced} verified profiles, skipped ${result.skipped}. Failures: cache=${result.cacheFailed}, nickname=${result.nicknameFailed}, roles=${result.roleFailed}.`);
  return result;
}

module.exports = { syncPlayerProfiles };
