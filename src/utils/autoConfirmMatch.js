const { getActiveGames, deleteActiveGame } = require('../queue/queueManager');
const Player = require('../models/Player');
const { isAllRankQueue } = require('../config/eloQueues');
const { getMatchStats, formatScoreStats } = require('./scoreStats');
const { getRankByElo } = require('./EloRank');
const { getLogs, updateMatchStatus, editLogEmbed } = require('./matchLogger');
const { isUnrankedMatch, cleanupUnrankedMatch } = require('./unrankedMatch');
require('dotenv').config();

const STAFF_CHANNEL_ID = process.env.STAFF_VERIFY_CHANNEL_ID;
const MATCH_LOGS_ID = process.env.MATCH_LOGS_ID;
const VERIFY_MATCH_CHANNEL_ID = process.env.VERIFY_MATCH_CHANNEL_ID;
const SCORING_CHANNEL_ID = process.env.SCORING_CHANNEL_ID;

module.exports = async function autoConfirmMatch(client, guild, gameId, options) {
  gameId = String(gameId).toUpperCase();
  const { winner, winBedbreaker, loseBedbreaker, topKiller } = options;
  const activeGames = await getActiveGames();
  const match = activeGames.find(g => g.gameId === gameId);
  if (!match) {
    console.warn(`[autoConfirmMatch] No active match found with ID ${gameId}`);
    return;
  }

  // Ignore every result field for unranked matches, including missing bedbreakers
  // or a plugin that reports a ranked queueType. Only clean up temporary state.
  if (isUnrankedMatch(match)) {
    await cleanupUnrankedMatch(guild, match);
    console.log(`[autoConfirmMatch] Unranked game ${gameId} finished; no result data saved.`);
    return;
  }

  // --- VOID IF winBedbreaker is missing ---
  if (!winBedbreaker || winBedbreaker === 'null') {
    console.warn(`[autoConfirmMatch] Match ${gameId} has winBedbreaker=null. Triggering auto-void.`);
    const voidCommand = require('../commands/admin/void');
    
    // Simulate interaction for void command
    const fakeInteraction = {
      client,
      guild,
      user: { id: client.user.id, username: 'Auto-System' },
      options: {
        getString: (name) => {
          if (name === 'gameid') return gameId;
          if (name === 'reason') return 'Automatic Void: winBedbreaker was null.';
          return null;
        }
      },
      deferReply: async () => {},
      editReply: async (content) => console.log(`[Auto-Void] Result: ${content.content || content}`),
      followUp: async (content) => console.log(`[Auto-Void] Follow-up: ${content.content || content}`)
    };

    await voidCommand.execute(fakeInteraction).catch(err => {
      console.error(`[Auto-Void] Failed to execute void command for ${gameId}:`, err);
    });
    return;
  }

  console.log(`[autoConfirmMatch] Processing game ${gameId}`);
  
  // Normalize team data to match the expected format
  const teams = [match.teamA, match.teamB];
  if (!teams[0] || !teams[1]) {
    console.error(`[autoConfirmMatch] Match ${gameId} is missing team data. TeamA:`, match.teamA, "TeamB:", match.teamB);
    return;
  }

  const isAllRank = isAllRankQueue(match.voiceChannelId);
  const queueType = match.queueType || options.queueType;
  const isDoubles = String(queueType || '').startsWith('2v2');
  const isUnranked = String(queueType || '').startsWith('2v2_UR_');
  const scoringChannel = await guild.channels.fetch(SCORING_CHANNEL_ID).catch(() => null);
  const allPlayerIds = [...teams[0], ...teams[1]];
  
  // Fetch members in parallel
  const memberMap = new Map();
  await Promise.all(allPlayerIds.map(async id => {
    const member = await guild.members.fetch(id).catch(() => null);
    if (member) memberMap.set(id, member);
  }));

  // --- Determine winner from bedbreaker if needed ---
  let winnerTeam = ({ teamA: 'team1', teamB: 'team2', team1: 'team1', team2: 'team2' })[winner];
  if (winner && !winnerTeam) {
    console.warn(`[autoConfirmMatch] Invalid winner for ${gameId}: ${winner}`);
    return;
  }
  if (!winnerTeam && winBedbreaker) {
    let bedbreakerPlayerId = null;
    
    // We need to check players' usernames, which requires loading them.
    // Let's do this in parallel too.
    const players = await Promise.all(allPlayerIds.map(async id => {
      const m = memberMap.get(id);
      if (!m) return null;
      return { id, player: await Player.load(m) };
    }));

    const found = players.find(p => p?.player.username.toLowerCase() === winBedbreaker.toLowerCase());
    if (found) {
      winnerTeam = teams[0].includes(found.id) ? 'team1' : 'team2';
    } else {
      console.warn(`[AutoConfirm] WinBedbreaker ${winBedbreaker} not found in either team for ${gameId}`);
      winnerTeam = 'team1'; // fallback
    }
  }

  const winners = winnerTeam === 'team1' ? teams[0] : teams[1];
  const losers = winnerTeam === 'team1' ? teams[1] : teams[0];

  // --- ELO and stat updates (Parallel) ---
  const results = [];
  let mvpUsernames = [];
  let winBedUsername = winBedbreaker;
  let loseBedUsername = loseBedbreaker;

  await Promise.all(allPlayerIds.map(async id => {
    const member = memberMap.get(id);
    if (!member) return;

    try {
      const player = await Player.load(member);
      const oldElo = isDoubles ? player.double_elo : player.elo;

      const isWinner = winners.includes(id);
      const uname = player.username.toLowerCase();

      const isTopKiller = Array.isArray(topKiller) 
        ? topKiller.map(tk => tk?.toLowerCase()).includes(uname)
        : uname === topKiller?.toLowerCase();
      const isWinBreaker = uname === winBedbreaker?.toLowerCase();
      const isLoseBreaker = loseBedbreaker && uname === loseBedbreaker?.toLowerCase();

      if (isTopKiller) mvpUsernames.push(player.username);
      if (isWinBreaker) winBedUsername = player.username;
      if (isLoseBreaker) loseBedUsername = player.username;

      const matchStats = getMatchStats(options.players, player.ingameUsername || player.username,
        queueType, teams[0].includes(id) ? 'teamA' : 'teamB');
      if (!isUnranked) {
        player.addMatchStats(matchStats, isDoubles);

        if (isWinner) {
          await player.win(gameId, isTopKiller, isWinBreaker, isDoubles);
        } else {
          await player.lose(gameId, isAllRank ? false : isTopKiller, isLoseBreaker, isDoubles);
        }

        // Doubles MVPs receive the Elo bonus, but have no separate stored counter.
        if (isTopKiller && !isDoubles) await player.addTopKill();
        if (isWinBreaker || isLoseBreaker) await player.addBedBroken(isDoubles);

        await player.addRecentGame(gameId);
        await player.save();
      }

      results.push({
        username: player.username,
        nickname: player.username,
        name: player.username,
        result: isWinner ? '🏆 Win' : '❌ Loss',
        oldElo,
        newElo: isDoubles ? player.double_elo : player.elo,
        ...matchStats
      });
    } catch (err) {
      console.error(`[autoConfirmMatch] Error processing ${id}: ${err.stack}`);
    }
  }));

  // --- Scoring summary embed ---
  if (scoringChannel) {
    try {
      const formatPlayerLine = p => {
        const stats = formatScoreStats(p);
        const change = p.newElo - p.oldElo;
        const rank = getRankByElo(p.newElo).name;
        return `**${p.username}** — K: ${stats.kills} | D: ${stats.deaths} | K/D: ${stats.kd} | Diamonds: ${stats.diamonds} | Emeralds: ${stats.emeralds}\n${rank} • Elo: ${p.oldElo} → ${p.newElo} (${change >= 0 ? '+' : ''}${change})`;
      };
      const winnerLines = results
        .filter(p => p.result.includes('Win'))
        .map(formatPlayerLine).join('\n\n');

      const loserLines = results
        .filter(p => p.result.includes('Loss'))
        .map(formatPlayerLine).join('\n\n');

      const embedData = {
          title: `📊 Game #${gameId} — ${isUnranked ? 'Unranked Results (no ranked stats changed)' : 'ELO Summary'}`,
          description: [
            `⭐ **MVP:** **${mvpUsernames.length > 0 ? mvpUsernames.join(', ') : (Array.isArray(topKiller) ? topKiller.join(', ') : topKiller)}**`,
            `🔨 **Winning Bedbreaker:** **${winBedUsername}**`,
            loseBedUsername && loseBedUsername !== 'null' ? `🔨 **Losing Bedbreaker:** **${loseBedUsername}**` : null,
            `🏅 **Winner:** **${winnerTeam.toUpperCase()}**`,
            ``,
            `__**Winning Team:**__\n${winnerLines}`,
            ``,
            `__**Losing Team:**__\n${loserLines}`
          ].filter(Boolean).join('\n'),
          color: 0x3498db,
          timestamp: new Date()
      };

      let attachment = null;
      try {
        const { generateScoreImage } = require('./scoreImage');
        const finalMvps = mvpUsernames.length > 0 ? mvpUsernames : (Array.isArray(topKiller) ? topKiller : [topKiller]);
        const finalWinBreakers = winBedUsername ? [winBedUsername] : [];
        const finalLoseBreakers = (loseBedUsername && loseBedUsername !== 'null') ? [loseBedUsername] : [];
        
        attachment = await generateScoreImage(gameId, winnerTeam, results, finalMvps, finalWinBreakers, finalLoseBreakers, match.map);
      } catch (imgErr) {
        console.error(`[autoConfirmMatch] Failed to generate score image for game ${gameId}:`, imgErr);
      }

      if (attachment) {
        await scoringChannel.send({
          content: `${isUnranked ? 'Unranked • No ranked Elo or stats changed.\n' : ''}${allPlayerIds.map(id => `<@${id}>`).join(' ')}`,
          files: [attachment]
        });
      } else {
        await scoringChannel.send({
          content: `${isUnranked ? 'Unranked • No ranked Elo or stats changed.\n' : ''}${allPlayerIds.map(id => `<@${id}>`).join(' ')}`,
          embeds: [embedData]
        });
      }
    } catch (err) {
      console.error(`[autoConfirmMatch] Failed to send scoring summary: ${err.message}`);
    }
  }

  // --- Cleanup match channels (Parallel) ---
  try {
    const category = await guild.channels.fetch(match.categoryId).catch(() => null);
    if (category) {
      const waitingRoomId = process.env.WAITING_ROOM_VOICE_ID;
      const waitingRoom = waitingRoomId ? await guild.channels.fetch(waitingRoomId).catch(() => null) : null;

      const children = category.children.cache;
      
      // Move any players left in voice channels to waiting room in parallel
      const voiceChannels = children.filter(c => c.type === 2); // 2 is GuildVoice
      await Promise.all(voiceChannels.map(async vc => {
        if (waitingRoom) {
          await Promise.all(vc.members.map(m => m.voice.setChannel(waitingRoom).catch(() => {})));
        }
      }));

      // Small delay to ensure moves are processed before deletion
      await new Promise(resolve => setTimeout(resolve, 1000));

      // Delete channels and category in parallel
      await Promise.all(children.map(ch => ch.delete().catch(() => {})));
      await category.delete().catch(() => {});
    }
  } catch (err) {
    console.error(`[autoConfirmMatch] Cleanup error: ${err.message}`);
  }

  // --- Update logs and match state ---
  try {
    deleteActiveGame(gameId);
    updateMatchStatus(gameId, 'confirmed', winnerTeam);
  } catch (err) {
    console.error(`[autoConfirmMatch] Failed to delete/update match: ${err.stack}`);
  }

  const logs = getLogs();
  const logEntry = logs[gameId];
  const confirmedBy = '[AUTO-CONFIRM]';
  const finalMvpStr = mvpUsernames.length > 0 ? mvpUsernames.join(', ') : (Array.isArray(topKiller) ? topKiller.join(', ') : topKiller);
  const logUpdateOptions = {
    mvp: finalMvpStr,
    topKiller: finalMvpStr,
    bedbreaker: winBedUsername,
    confirmedBy
  };
  if (loseBedUsername) logUpdateOptions.loseBedbreaker = loseBedUsername;

  // Edit log embeds in parallel
  const logChannels = [STAFF_CHANNEL_ID, MATCH_LOGS_ID, VERIFY_MATCH_CHANNEL_ID];
  await Promise.all(logChannels.map(channelId => 
    editLogEmbed(client, guild.id, gameId, channelId, 'confirmed', logUpdateOptions)
      .catch(err => console.warn(`[autoConfirmMatch] Failed to edit embed in ${channelId}: ${err.message}`))
  ));

  // --- Update legacy match message text (if any) ---
  if (logEntry?.messageId) {
    try {
      const msg = await guild.channels.fetch(STAFF_CHANNEL_ID)
        .then(ch => ch.messages.fetch(logEntry.messageId));
      if (msg?.content) {
        const updated = msg.content.replace(
          /📝 \*\*Status:\*\* .*/i,
          `📝 **Status:** Confirmed\nConfirmed by ${confirmedBy}`
        );
        await msg.edit({ content: updated });
      }
    } catch {}
  }

  console.log(`[autoConfirmMatch] ✅ Game ${gameId} auto-confirmed successfully`);
};
