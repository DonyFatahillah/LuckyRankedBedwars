const { getElo, setElo } = require('../utils/eloManager');
const { updateRankRoles } = require('../utils/EloRank');
const { getPlayerCache, setPlayerCache, deletePlayerCache } = require('../utils/redisClient');
const PlayerModel = require('./PlayerSchema');

class Player {
  /**
   * @param {GuildMember} member
   * @param {Object} data - Player data object
   */
  constructor(member, data = {}) {
    this.member = member;
    this.id = member.id;
    this.discordUsername = member.user.username;
    this.displayName = member.displayName;
    this.elo = isNaN(parseInt(data.elo)) ? 0 : parseInt(data.elo);

    // Load from provided data
    this.discordUsername = data.discordUsername || member.user.username;
    this.ingameUsername = data.ingameUsername || null;
    this.displayUsername = data.displayUsername || null;
    this.wins = data.wins ?? 0;
    this.losses = data.losses ?? 0;
    this.kills = data.kills ?? 0;
    this.deaths = data.deaths ?? 0;
    this.diamonds = data.diamonds ?? 0;
    this.emeralds = data.emeralds ?? 0;
    this.iron = data.iron ?? 0;
    this.gold = data.gold ?? 0;
    this.winstreak = data.winstreak ?? 0;
    this.topKills = data.mvps ?? 0;
    this.bedsBroken = data.bedsBroken ?? 0;
    this.lastIgnUpdate = data.lastIgnUpdate ?? 0;
    this.prefixEnabled = data.prefix ?? true;
    this.recentlyPlayed = data.recentlyPlayed ?? [];
    this.lastPlayedAt = data.lastPlayedAt ?? 0;
    this.isPremium = data.isPremium ?? false;
    this.premium = data.premium ?? null;
    
    this.double_elo = isNaN(parseInt(data.double_elo)) ? 0 : parseInt(data.double_elo);
    this.double_wins = data.double_wins ?? 0;
    this.double_losses = data.double_losses ?? 0;
    this.double_kills = data.double_kills ?? 0;
    this.double_deaths = data.double_deaths ?? 0;
    this.double_diamonds = data.double_diamonds ?? 0;
    this.double_emeralds = data.double_emeralds ?? 0;
    this.double_iron = data.double_iron ?? 0;
    this.double_gold = data.double_gold ?? 0;
    this.double_winstreaks = data.double_winstreaks ?? 0;
    this.double_mvps = data.double_mvps ?? 0;
    this.double_bedsbroken = data.double_bedsbroken ?? 0;

    if (Date.now() - this.lastPlayedAt > 7 * 24 * 60 * 60 * 1000) {
      this.recentlyPlayed = [];
    }
  }

  static async load(member) {
    // 1. Try to get from Redis
    let data = await getPlayerCache(member.id);
    let redisElo = await getElo(member.id);
    
    // 2. If not in Redis, get from Mongo
    if (!data) {
      const doc = await PlayerModel.findOne({ userId: member.id });
      if (doc) {
        data = {
          elo: doc.elo,
          wins: doc.wins,
          losses: doc.losses,
          kills: doc.kills ?? 0,
          deaths: doc.deaths ?? 0,
          diamonds: doc.diamonds ?? 0,
          emeralds: doc.emeralds ?? 0,
          iron: doc.iron ?? 0,
          gold: doc.gold ?? 0,
          winstreak: doc.winstreak,
          mvps: doc.mvps,
          bedsBroken: doc.bedsBroken,
          prefix: doc.prefix,
          recentlyPlayed: doc.recentlyPlayed,
          lastPlayedAt: doc.lastPlayedAt,
          discordUsername: doc.discordUsername,
          ingameUsername: doc.ingameUsername,
          displayUsername: doc.displayUsername,
          lastIgnUpdate: doc.lastIgnUpdate,
          isPremium: doc.isPremium,
          premium: doc.premium,
          double_elo: doc.double_elo ?? 0,
          double_wins: doc.double_wins ?? 0,
          double_losses: doc.double_losses ?? 0,
          double_kills: doc.double_kills ?? 0,
          double_deaths: doc.double_deaths ?? 0,
          double_diamonds: doc.double_diamonds ?? 0,
          double_emeralds: doc.double_emeralds ?? 0,
          double_iron: doc.double_iron ?? 0,
          double_gold: doc.double_gold ?? 0,
          double_winstreaks: doc.double_winstreaks ?? 0,
          double_mvps: doc.double_mvps ?? 0,
          double_bedsbroken: doc.double_bedsbroken ?? 0
        };
      } else {
        // Defaults if no doc found
        data = {
          elo: redisElo,
          wins: 0,
          losses: 0,
          kills: 0,
          deaths: 0,
          diamonds: 0,
          emeralds: 0,
          iron: 0,
          gold: 0,
          winstreak: 0,
          mvps: 0,
          bedsBroken: 0,
          prefix: true,
          recentlyPlayed: [],
          lastPlayedAt: 0,
          discordUsername: member.user.username,
          ingameUsername: null,
          displayUsername: null,
          lastIgnUpdate: 0,
          isPremium: false,
          premium: null,
          double_elo: 0,
          double_wins: 0,
          double_losses: 0,
          double_kills: 0,
          double_deaths: 0,
          double_diamonds: 0,
          double_emeralds: 0,
          double_iron: 0,
          double_gold: 0,
          double_winstreaks: 0,
          double_mvps: 0,
          double_bedsbroken: 0
        };
      }
      // Save to cache for future requests
      await setPlayerCache(member.id, data);
    }

    // Use Redis ELO only if it's a valid non-zero value.
    // If Redis is cold/expired, redisElo will be 0 — in that case keep the
    // DB/cache value so we don't accidentally wipe the player's real ELO.
    if (redisElo > 0) {
      data.elo = redisElo;
    }

    // Real-time Premium synchronization on load
    const premiumRoleId = process.env.PREMIUM_ROLE_ID;
    const pugsRoleId = process.env.PUGS_ROLE_ID;
    const pitsRoleId = process.env.PITS_ROLE_ID;
    const pupsRoleId = process.env.PUPS_ROLE_ID;

    const hasPremium = premiumRoleId ? member.roles.cache.has(premiumRoleId) : false;
    const hasPugs = pugsRoleId ? member.roles.cache.has(pugsRoleId) : false;
    const hasPits = pitsRoleId ? member.roles.cache.has(pitsRoleId) : false;
    const hasPups = pupsRoleId ? member.roles.cache.has(pupsRoleId) : false;

    const isPremium = hasPremium || hasPugs || hasPits || hasPups;
    const premiumData = isPremium ? {
      premium: hasPremium,
      pugs: hasPugs,
      pits: hasPits,
      pups: hasPups
    } : null;

    data.isPremium = isPremium;
    data.premium = premiumData;

    return new Player(member, data);
  }

  get username() {
    return this.ingameUsername || this.discordUsername;
  }

  getWinGain(isDoubles = false) {
    const elo = isDoubles ? this.double_elo : this.elo;
    if (elo < 100) return 35;
    if (elo < 300) return 30;
    if (elo < 500) return 25;
    if (elo < 700) return 20;
    if (elo < 900) return 15;
    if (elo < 1400) return 10;
    return 5;
  }

  getLossPenalty(isDoubles = false) {
    const elo = isDoubles ? this.double_elo : this.elo;
    if (elo < 300) return 10;
    if (elo < 500) return 15;
    if (elo < 700) return 20;
    if (elo < 900) return 30;
    if (elo < 1100) return 35;
    if (elo < 1300) return 40;
    if (elo < 1500) return 50;
    if (elo < 1700) return 55;
    if (elo < 1900) return 65;
    return 70;
  }

  getMvpBonus(isDoubles = false) {
    const elo = isDoubles ? this.double_elo : this.elo;
    if (elo <= 200) return 15;
    if (elo <= 400) return 10;
    return 5;
  }

  addRecentGame(gameId) {
    if (!gameId) return;
    const upper = String(gameId).toUpperCase();
    this.recentlyPlayed = [upper, ...this.recentlyPlayed.filter(id => id !== upper)];
    if (this.recentlyPlayed.length > 5) {
      this.recentlyPlayed.length = 5;
    }
    this.lastPlayedAt = Date.now();
  }

  async win(gameId, isMVP = false, isBedbreaker = false, isDoubles = false) {
    this.addRecentGame(gameId);
    const winGain = this.getWinGain(isDoubles);
    const mvpBonus = isMVP ? this.getMvpBonus(isDoubles) : 0;
    const bedBonus = isBedbreaker ? 5 : 0;
    const eloField = isDoubles ? 'double_elo' : 'elo';
    const winsField = isDoubles ? 'double_wins' : 'wins';
    const streakField = isDoubles ? 'double_winstreaks' : 'winstreak';
    this[eloField] += winGain + mvpBonus + bedBonus;
    this[winsField] += 1;
    this[streakField] += 1;
    await this.save();
  }

  async lose(gameId, isMVP = false, isBedbreaker = false, isDoubles = false) {
    this.addRecentGame(gameId);
    const penalty = this.getLossPenalty(isDoubles);
    const mvpBonus = isMVP ? this.getMvpBonus(isDoubles) : 0;
    const bedBonus = isBedbreaker ? 5 : 0;
    const netChange = mvpBonus + bedBonus - penalty;
    const eloField = isDoubles ? 'double_elo' : 'elo';
    const lossesField = isDoubles ? 'double_losses' : 'losses';
    const streakField = isDoubles ? 'double_winstreaks' : 'winstreak';
    this[eloField] = Math.max(0, this[eloField] + netChange);
    this[lossesField] += 1;
    this[streakField] = 0;
    await this.save();
  }

  // Apply validated per-match counts; the caller persists them with the result.
  addMatchStats(stats, isDoubles = false) {
    const prefix = isDoubles ? 'double_' : '';
    for (const field of ['kills', 'deaths', 'diamonds', 'emeralds', 'iron', 'gold']) {
      const count = stats?.[field];
      if (!Number.isSafeInteger(count) || count < 0) continue;
      this[`${prefix}${field}`] += count;
    }
  }

  async addTopKill(isDoubles = false) {
    if (isDoubles) this.double_mvps += 1;
    else this.topKills += 1;
    await this.save();
  }

  async addBedBroken(isDoubles = false) {
    if (isDoubles) this.double_bedsbroken += 1;
    else this.bedsBroken += 1;
    await this.save();
  }

  async setBedsbroken(amount) {
    if (typeof amount !== 'number' || amount < 0) return;
    this.bedsBroken = amount;
    await this.save();
  }

  async setwin(amount) {
    if (typeof amount !== 'number' || amount < 0) return;
    this.wins = amount;
    await this.save();
  }

  async setmvps(amount) {
    if (typeof amount !== 'number' || amount < 0) return;
    this.topKills = amount;
    await this.save();
  }

  async setlose(amount) {
    if (typeof amount !== 'number' || amount < 0) return;
    this.losses = amount;
    await this.save();
  }

  async setWinstreak(amount) {
    if (typeof amount !== 'number' || amount < 0) return;
    this.winstreak = amount;
    await this.save();
  }

  async setElo(newElo, isDoubles = false) {
    if (isDoubles) this.double_elo = newElo;
    else this.elo = newElo;
    await this.save();
  }

  async setPrefixEnabled(state) {
    this.prefixEnabled = Boolean(state);
    await this.save();
  }

  async setIngameUsername(newName) {
    if (typeof newName !== 'string' || !newName.trim()) return;
    this.ingameUsername = newName.trim();
    this.lastIgnUpdate = Date.now();
    await this.save();
  }

  async setDisplayUsername(newName) {
    this.displayUsername = newName ? newName.trim() : null;
    await this.save();
  }

  getNickname(isDoubles = false) {
    const baseName = this.username; // Uses getter: this.ingameUsername || this.discordUsername
    const displayPart = this.displayUsername ? ` | ${this.displayUsername}` : '';
    const prefix = this.prefixEnabled ? `[${isDoubles ? this.double_elo : this.elo}] ` : '';
    return `${prefix}${baseName}${displayPart}`.substring(0, 32);
  }

  async setNickname() {
    try {
      const { isInDoublesQueue } = require('../utils/isInDoublesQueue');
      const nickname = this.getNickname(await isInDoublesQueue(this.member));
      if (this.member.nickname !== nickname) await this.member.setNickname(nickname);
    } catch (err) {
      console.error(`[Player] Failed to set nickname for ${this.member.id}:`, err);
    }
  }

  async save() {
    await setElo(this.id, this.elo);
    
    // Data to persist
    const data = {
      elo: this.elo,
      wins: this.wins,
      losses: this.losses,
      kills: this.kills,
      deaths: this.deaths,
      diamonds: this.diamonds,
      emeralds: this.emeralds,
      iron: this.iron,
      gold: this.gold,
      winstreak: this.winstreak,
      mvps: this.topKills,
      bedsBroken: this.bedsBroken,
      prefix: this.prefixEnabled,
      recentlyPlayed: this.recentlyPlayed,
      lastPlayedAt: this.lastPlayedAt,
      discordUsername: this.discordUsername,
      ingameUsername: this.ingameUsername,
      displayUsername: this.displayUsername,
      lastIgnUpdate: this.lastIgnUpdate,
      isPremium: this.isPremium,
      premium: this.premium,
      double_elo: this.double_elo,
      double_wins: this.double_wins,
      double_losses: this.double_losses,
      double_kills: this.double_kills,
      double_deaths: this.double_deaths,
      double_diamonds: this.double_diamonds,
      double_emeralds: this.double_emeralds,
      double_iron: this.double_iron,
      double_gold: this.double_gold,
      double_winstreaks: this.double_winstreaks,
      double_mvps: this.double_mvps,
      double_bedsbroken: this.double_bedsbroken
    };

    // Update Redis Cache
    await setPlayerCache(this.id, data);

    // Update MongoDB
    try {
      await PlayerModel.findOneAndUpdate(
        { userId: this.id },
        {
          userId: this.id,
          ...data
        },
        { upsert: true }
      );
    } catch (err) {
      console.error(`[Player-Mongo] Failed to save for ${this.id}:`, err);
    }

    await this.setNickname();
    await updateRankRoles(this.member, this.elo);
  }

  getWLR() {
    if (this.losses === 0) return this.wins === 0 ? 0 : this.wins;
    return (this.wins / this.losses).toFixed(2);
  }

  getStats() {
    return {
      wins: this.wins,
      losses: this.losses,
      kills: this.kills,
      deaths: this.deaths,
      diamonds: this.diamonds,
      emeralds: this.emeralds,
      iron: this.iron,
      gold: this.gold,
      winstreak: this.winstreak,
      topKills: this.topKills,
      bedsBroken: this.bedsBroken,
      wlr: this.getWLR(),
      prefix: this.prefixEnabled,
      recentlyPlayed: this.recentlyPlayed,
      discordUsername: this.discordUsername,
      ingameUsername: this.ingameUsername,
      displayUsername: this.displayUsername,
      lastIgnUpdate: this.lastIgnUpdate,
      isPremium: this.isPremium,
      premium: this.premium,
      double_elo: this.double_elo,
      double_wins: this.double_wins,
      double_losses: this.double_losses,
      double_kills: this.double_kills,
      double_deaths: this.double_deaths,
      double_diamonds: this.double_diamonds,
      double_emeralds: this.double_emeralds,
      double_iron: this.double_iron,
      double_gold: this.double_gold,
      double_winstreaks: this.double_winstreaks,
      double_mvps: this.double_mvps,
      double_bedsbroken: this.double_bedsbroken
    };
  }

  getResultSummary(result) {
    const displayName = this.ingameUsername || this.discordUsername;
    return {
      name: `${result === 'Win' ? '🏆 Win' : '❌ Loss'} - ${displayName}`,
      value: `ELO: \`${this.elo}\` ➝ \`${this.elo}\``, 
      inline: true,
    };
  }
}

module.exports = Player;
