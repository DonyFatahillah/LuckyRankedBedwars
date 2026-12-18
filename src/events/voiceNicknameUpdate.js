const Player = require('../models/Player');

// Serialize nickname requests per member. Each job reads the latest voice state,
// so a slow queue join cannot overwrite the nickname after a quick disconnect.
const pending = new Map();

module.exports = {
  name: 'voiceStateUpdate',

  async execute(oldState, newState) {
    const member = newState.member;
    if (oldState.channelId === newState.channelId || !member || member.user.bot) return;
    const verifiedRoleId = process.env.VERIFIED_ROLE_ID || '1401289452633985086';
    if (!member.roles.cache.has(verifiedRoleId)) return;

    const key = `${newState.guild.id}:${member.id}`;
    const job = (pending.get(key) || Promise.resolve()).catch(() => {}).then(async () => {
      const player = await Player.load(member);
      await player.setNickname();
    });
    pending.set(key, job);
    try {
      await job;
    } catch (err) {
      console.error(`[Voice Nickname] Failed to sync ${member.id}:`, err);
    } finally {
      if (pending.get(key) === job) pending.delete(key);
    }
  }
};
