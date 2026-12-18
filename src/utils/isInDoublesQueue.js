const eloQueues = require('../config/eloQueues');

/**
 * True only while the member is connected to a doubles queue or their own
 * doubles match voice channel (including the map-voting waiting room).
 * Match participation alone must not keep the doubles prefix after leaving VC.
 */
async function isInDoublesQueue(member, activeGames = null) {
  const isQueue = channelId => !!channelId && (
    eloQueues.some(queue => queue.voiceChannelId === channelId && /^2v2(?:_|$)/i.test(queue.type)) ||
    Object.entries(process.env).some(([key, value]) =>
      key.includes('QUEUE') && /2V2/i.test(key) && value === channelId
    )
  );

  if (!member?.voice?.channelId) return false;
  if (isQueue(member.voice.channelId)) return true;

  // Lazy import avoids the Player -> queueManager -> Player dependency cycle.
  const games = activeGames ?? await require('../queue/queueManager').getActiveGames();
  const { channelId, channel } = member.voice;
  if (!channelId) return false;
  if (isQueue(channelId)) return true;

  return games.some(game => {
    if (!game || !/^2v2(?:_|$)/i.test(game.queueType || '')) return false;
    const participants = [game.players, game.teamA, game.teamB, game.team1, game.team2]
      .flatMap(team => Array.isArray(team) ? team : []);
    if (!participants.includes(member.id)) return false;
    if (game.guildId && game.guildId !== member.guild?.id) return false;
    return game.voiceAId === channelId || game.voiceBId === channelId ||
      (!!game.categoryId && (channel?.parentId || channel?.parent?.id) === game.categoryId);
  });
}

module.exports = { isInDoublesQueue };
