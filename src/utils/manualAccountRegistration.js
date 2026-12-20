const { createHash } = require('node:crypto');
const PlayerModel = require('../models/PlayerSchema');
const Player = require('../models/Player');
const { redis } = require('./redisClient');
const { updateRankRoles } = require('./EloRank');
const { isInDoublesQueue } = require('./isInDoublesQueue');

// Serialize this panel's repairs, including identity checks, within this bot
// process. Do not read a cached Player and save it over authoritative DB stats.
let registrationQueue = Promise.resolve();

class AccountRegistrationError extends Error {}

// Matches Java UUID.nameUUIDFromBytes for Minecraft's offline player identity.
// This is an identifier, not proof of account ownership or authentication.
function offlineMinecraftUuid(username) {
  const bytes = createHash('md5').update(`OfflinePlayer:${username}`, 'utf8').digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x30;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.toString('hex');
}

function validateAccountInput({ discordId, minecraftUsername, minecraftUuid }) {
  const userId = String(discordId || '').trim();
  const ingameUsername = String(minecraftUsername || '').trim();
  const uuidInput = String(minecraftUuid || '').trim();
  if (!/^[1-9]\d{16,19}$/.test(userId)) {
    throw new AccountRegistrationError('Enter a valid Discord user ID (17–20 digits), not a mention or username.');
  }
  if (!/^[A-Za-z0-9_]{3,16}$/.test(ingameUsername)) {
    throw new AccountRegistrationError('Minecraft usernames must contain 3–16 letters, numbers or underscores. Capitalization is preserved.');
  }
  if (uuidInput && !/^(?:[a-fA-F0-9]{32}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/.test(uuidInput)) {
    throw new AccountRegistrationError('Enter a valid Minecraft UUID (32 hexadecimal characters, with or without standard hyphens), or leave it blank for an offline UUID.');
  }
  const compactUuid = uuidInput ? uuidInput.replace(/-/g, '').toLowerCase() : offlineMinecraftUuid(ingameUsername);
  const minecraftUuidNormalized = [compactUuid.slice(0, 8), compactUuid.slice(8, 12), compactUuid.slice(12, 16), compactUuid.slice(16, 20), compactUuid.slice(20)].join('-');
  return { userId, ingameUsername, minecraftUuid: minecraftUuidNormalized, compactUuid };
}

function getPremiumDefaults(member) {
  const premium = {};
  for (const [name, env] of Object.entries({ premium: 'PREMIUM_ROLE_ID', pugs: 'PUGS_ROLE_ID', pits: 'PITS_ROLE_ID', pups: 'PUPS_ROLE_ID' })) {
    premium[name] = !!process.env[env] && member.roles.cache.has(process.env[env]);
  }
  return { isPremium: Object.values(premium).some(Boolean), premium };
}

async function syncRegisteredMember(member, data) {
  const warnings = [];
  const attempt = async (label, operation) => {
    try {
      await operation();
    } catch (err) {
      warnings.push(label);
      console.error(`[ManualAccount] ${label} failed for ${member.id}:`, err);
    }
  };
  await attempt('Redis/profile cache sync', async () => {
    await redis.set(`elo:${data.userId}`, data.elo);
    await redis.set(`player.cache:${data.userId}`, JSON.stringify(data), 'EX', 3600);
    await redis.publish('data.cache', JSON.stringify({ action: 'invalidate', key: `player.cache:${data.userId}` }));
  });
  await attempt('Verified role sync', async () => {
    const roleId = process.env.VERIFIED_ROLE_ID || '1401289452633985086';
    if (!member.roles.cache.has(roleId)) await member.roles.add(roleId);
  });
  await attempt('Nickname sync', async () => {
    const player = new Player(member, data);
    const nickname = player.getNickname(await isInDoublesQueue(member));
    if (member.nickname !== nickname) await member.setNickname(nickname);
  });
  await attempt('Rank role sync', async () => {
    if (await updateRankRoles(member, data.elo) === false) throw new Error('Rank roles are unconfigured or could not be updated.');
  });
  return warnings;
}

async function registerAccount(guild, input) {
  const { userId, ingameUsername, minecraftUuid, compactUuid } = validateAccountInput(input);
  const member = await guild.members.fetch({ user: userId, force: true }).catch(err => {
    if (err.code === 10007 || err.code === 10013) return null;
    throw err;
  });
  if (!member) throw new AccountRegistrationError('That Discord user is not a member of this server. Ask them to join first.');
  if (member.user.bot) throw new AccountRegistrationError('Bot accounts cannot be registered as players.');

  // Compare identities case-insensitively, including legacy unhyphenated UUIDs.
  // The validated name/UUID alphabet contains no regular expression metacharacters.
  const conflict = await PlayerModel.findOne({
    userId: { $ne: userId },
    $or: [
      { ingameUsername: { $regex: `^${ingameUsername}$`, $options: 'i' } },
      { minecraftUuid: { $regex: `^(?:${minecraftUuid}|${compactUuid})$`, $options: 'i' } }
    ]
  }).lean();
  if (conflict) {
    throw new AccountRegistrationError(`That Minecraft username or UUID is already linked to Discord ID ${conflict.userId}. Resolve the existing link first; no accounts were changed.`);
  }

  // Only linking/Discord identity fields change on repair. Schema defaults fill
  // every statistics field on insert; never copy sample IDs or timestamps.
  const data = await PlayerModel.findOneAndUpdate(
    { userId },
    {
      $set: { discordUsername: member.user.username, ingameUsername, minecraftUuid,
        lastIgnUpdate: Date.now(), linkCode: null, linkExpiry: null },
      $setOnInsert: { elo: 0, ...getPremiumDefaults(member) }
    },
    { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }
  ).lean();
  const warnings = await syncRegisteredMember(member, data);
  return { data, member, warnings };
}

function registerMemberAccount(guild, input) {
  const pending = registrationQueue.then(() => registerAccount(guild, input));
  registrationQueue = pending.catch(() => {});
  return pending;
}

module.exports = { AccountRegistrationError, validateAccountInput, registerMemberAccount };
