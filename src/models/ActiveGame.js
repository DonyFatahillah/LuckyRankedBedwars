const ActiveGameModel = require('./ActiveGameSchema');
const { redis } = require('../utils/redisClient');
const { isUnrankedMatch } = require('../utils/unrankedMatch');

class ActiveGame {
  constructor(data) {
    this.gameId = data.gameId;
    this.channelId = data.channelId;
    this.categoryId = data.categoryId;
    this.queueType = data.queueType;
    this.isUnranked = isUnrankedMatch(data);
    this.players = data.players || [];
    this.teamA = data.teamA || [];
    this.teamB = data.teamB || [];
    this.map = data.map;
    this.voiceAId = data.voiceAId;
    this.voiceBId = data.voiceBId;
    this.startedAt = data.startedAt || Date.now();
    this.submitted = data.submitted || false;
    this.submittingTeam = data.submittingTeam || null;
    this.pickingPhase = data.pickingPhase || false;
    this.pickingTurn = data.pickingTurn || null;
    this.unpickedPlayers = data.unpickedPlayers || [];
    this.isPlayerPicking = data.isPlayerPicking || false;
    this.isArenaPicking = data.isArenaPicking || false;
    this.captainIds = data.captainIds || [];
    this.channelId = data.channelId || data.textChannelId;
    this.textChannelId = data.textChannelId || data.channelId;
    this.status = data.status || 'pending';
    this.rules = data.rules || {};
    this.isPartyMatch = data.isPartyMatch || false;
  }

  static async load(gameId) {
    // 1. Try Redis
    let data = await redis.get(`game:${gameId}`);
    if (data) return new ActiveGame(JSON.parse(data));

    // 2. Try MongoDB
    const doc = await ActiveGameModel.findOne({ gameId });
    if (doc) {
      const game = new ActiveGame(doc);
      await game.cache();
      return game;
    }
    return null;
  }

  async cache() {
    if (isUnrankedMatch(this)) {
      await redis.set(`game:${this.gameId}`, JSON.stringify(this), 'EX', 24 * 60 * 60);
    } else {
      await redis.set(`game:${this.gameId}`, JSON.stringify(this));
    }
  }

  async save() {
    await this.cache();
    // Unranked games only need temporary Redis state for voting and cleanup.
    if (isUnrankedMatch(this)) return;
    await ActiveGameModel.findOneAndUpdate(
      { gameId: this.gameId },
      { ...this },
      { upsert: true }
    );
  }

  async delete() {
    await redis.del(`game:${this.gameId}`);
    if (!isUnrankedMatch(this)) {
      await ActiveGameModel.deleteOne({ gameId: this.gameId });
    }
  }

  setSubmitted(team) {
    this.submitted = true;
    this.submittingTeam = team;
  }
}

module.exports = ActiveGame;
