const { ChannelType } = require('discord.js');

// Always classify using bot-owned match metadata, not the plugin's result payload.
function isUnrankedMatch(match) {
  return match?.isUnranked === true || /^2v2_UR(?:_|$)/i.test(String(match?.queueType || ''));
}

async function cleanupUnrankedMatch(guild, match) {
  const { deleteActiveGame } = require('../queue/queueManager');
  const category = await guild.channels.fetch(match.categoryId).catch(() => null);
  if (category) {
    const waitingRoomId = process.env.WAITING_ROOM_VOICE_ID;
    const waitingRoom = waitingRoomId ? await guild.channels.fetch(waitingRoomId).catch(() => null) : null;
    const children = [...category.children.cache.values()];
    for (const channel of children) {
      if (channel.type === ChannelType.GuildVoice && waitingRoom) {
        await Promise.all(channel.members.map(member => member.voice.setChannel(waitingRoom).catch(() => {})));
      }
    }
    await Promise.all(children.map(channel => channel.delete().catch(() => {})));
    await category.delete().catch(() => {});
  }
  await deleteActiveGame(match.gameId);
}

module.exports = { isUnrankedMatch, cleanupUnrankedMatch };
