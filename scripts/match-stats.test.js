const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const scoreStats = require('../src/utils/scoreStats');

const FIELDS = ['kills', 'deaths', 'diamonds', 'emeralds', 'iron', 'gold'];
const COUNTS = { kills: 8, deaths: 3, diamonds: 6, emeralds: 4, iron: 250, gold: 32 };

function load(relative, mocks) {
  const filename = path.join(__dirname, '..', relative);
  const context = {
    module: { exports: {} }, process: { env: {} },
    console: { log() {}, warn() {}, error(...args) { throw new Error(args.map(String).join(' ')); } },
    require(name) {
      if (Object.prototype.hasOwnProperty.call(mocks, name)) return mocks[name];
      if (name === 'dotenv') return { config() {} };
      throw new Error(`Unexpected dependency: ${name}`);
    }
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return context.module.exports;
}

function createHarness(mode, payloadMode = mode) {
  const cache = new Map();
  const mongo = new Map();
  const writes = [];
  const completed = { deleted: [], statuses: [], embeds: [] };
  const members = new Map(['Alice', 'Bob'].map((name, i) => [String(i), {
    id: String(i), user: { username: name }, displayName: name,
    roles: { cache: new Set() }, setNickname: async () => {}
  }]));
  for (const [id, member] of members) {
    mongo.set(id, {
      ingameUsername: member.user.username, elo: 900, wins: 2, losses: 1, winstreak: 2,
      mvps: 7, bedsBroken: 4, double_elo: 100, double_wins: 3, double_losses: 2,
      double_winstreaks: 1, double_mvps: 5, double_bedsbroken: 8,
      ...Object.fromEntries(FIELDS.flatMap(field => [[field, 10], [`double_${field}`, 100]]))
    });
  }
  const Player = load('src/models/Player.js', {
    '../utils/eloManager': { getElo: async () => 0, setElo: async () => {} },
    '../utils/EloRank': { updateRankRoles: async () => {} },
    '../utils/isInDoublesQueue': { isInDoublesQueue: async () => false },
    '../utils/redisClient': {
      getPlayerCache: async id => cache.get(id),
      setPlayerCache: async (id, data) => { cache.set(id, data); },
      deletePlayerCache: async () => {}
    },
    './PlayerSchema': {
      findOne: async ({ userId }) => mongo.get(userId),
      findOneAndUpdate: async ({ userId }, data) => {
        mongo.set(userId, data);
        writes.push({ userId, data });
      }
    }
  });
  const autoConfirm = load('src/utils/autoConfirmMatch.js', {
    '../queue/queueManager': {
      getActiveGames: async () => ['ABC', 'DEF'].map(gameId => ({
        gameId, teamA: ['0'], teamB: ['1'], queueType: mode
      })),
      deleteActiveGame: id => { completed.deleted.push(id); }
    },
    '../models/Player': Player,
    './unrankedMatch': {
      isUnrankedMatch: require('../src/utils/unrankedMatch').isUnrankedMatch,
      cleanupUnrankedMatch: async (guild, match) => { completed.deleted.push(match.gameId); }
    },
    '../config/eloQueues': { isAllRankQueue: () => false },
    './scoreStats': scoreStats,
    './EloRank': {},
    './matchLogger': {
      getLogs: () => ({}),
      updateMatchStatus: (...args) => { completed.statuses.push(args); },
      editLogEmbed: async (...args) => { completed.embeds.push(args); }
    }
  });
  const guild = {
    id: 'guild', members: { fetch: async id => members.get(id) },
    channels: { fetch: async () => null }
  };
  const prefix = String(payloadMode).startsWith('2v2') ? 'doubles_' : '';
  const players = ['Alice', 'Bob'].map((ign, i) => ({
    ign, team: i === 0 ? 'teamA' : 'teamB',
    ...Object.fromEntries(FIELDS.map(field => [`${prefix}${field}`, COUNTS[field]]))
  }));
  return {
    Player, members, cache, mongo, writes, players, completed,
    confirm: (gameId = 'ABC', reports = players, topKiller = ['Alice']) => autoConfirm({}, guild, gameId, {
      winner: 'teamA', topKiller, winBedbreaker: 'Alice', loseBedbreaker: null,
      queueType: payloadMode, players: reports
    })
  };
}

for (const mode of ['3v3', '4v4', '2v2', '2v2_SIDE', '2v2_CROSS']) {
  test(`${mode} accumulates all six counts for winners and losers in MongoDB and Redis`, async () => {
    const harness = createHarness(mode);
    await harness.confirm();
    await harness.confirm('DEF');
    const doubles = mode.startsWith('2v2');
    for (const id of ['0', '1']) {
      for (const data of [harness.mongo.get(id), harness.cache.get(id)]) {
        for (const field of FIELDS) {
          assert.equal(data[field], 10 + (doubles ? 0 : COUNTS[field] * 2), field);
          assert.equal(data[`double_${field}`], 100 + (doubles ? COUNTS[field] * 2 : 0), `double_${field}`);
        }
      }
    }
    // Stats are already present when win()/lose() perform their first save,
    // and additional MVP/bedbreaker/final saves do not increment them again.
    for (const id of ['0', '1']) {
      const first = harness.writes.find(write => write.userId === id).data;
      const field = doubles ? 'double_kills' : 'kills';
      assert.equal(first[field], (doubles ? 100 : 10) + COUNTS.kills);
    }
    for (const data of [harness.mongo.get('0'), harness.cache.get('0')]) {
      assert.equal(data.wins, doubles ? 2 : 4);
      assert.equal(data.winstreak, doubles ? 2 : 4);
      assert.equal(data.elo, doubles ? 900 : 940);
      assert.equal(data.mvps, doubles ? 7 : 9);
      assert.equal(data.double_mvps, doubles ? 7 : 5);
      assert.equal(data.bedsBroken, doubles ? 4 : 6);
      assert.equal(data.double_elo, doubles ? 200 : 100);
      assert.equal(data.double_wins, doubles ? 5 : 3);
      assert.equal(data.double_winstreaks, doubles ? 3 : 1);
      assert.equal(data.double_bedsbroken, doubles ? 10 : 8);
    }
    for (const data of [harness.mongo.get('1'), harness.cache.get('1')]) {
      assert.equal(data.mvps, 7);
      assert.equal(data.double_mvps, 5);
      assert.equal(data.losses, doubles ? 1 : 3);
      assert.equal(data.winstreak, doubles ? 2 : 0);
      assert.equal(data.elo, doubles ? 900 : 835);
      assert.equal(data.double_elo, doubles ? 80 : 100);
      assert.equal(data.double_losses, doubles ? 4 : 2);
      assert.equal(data.double_winstreaks, doubles ? 0 : 1);
    }
  });
}

for (const mode of ['2v2_UR_SIDE', '2v2_UR_CROSS']) {
  test(`${mode} confirms and cleans up without saving ranked stats or Elo`, async () => {
    const harness = createHarness(mode);
    const before = JSON.stringify([...harness.mongo]);
    await harness.confirm();
    await harness.confirm('DEF');
    assert.equal(harness.writes.length, 0);
    assert.equal(JSON.stringify([...harness.mongo]), before);
    assert.deepEqual(harness.completed.deleted, ['ABC', 'DEF']);
    assert.deepEqual(harness.completed.statuses, []);
    assert.equal(harness.completed.embeds.length, 0);
  });
}

test('active unranked type wins over ranked payload', async () => {
  for (const [mode, payload] of [['2v2_UR_SIDE', '2v2_SIDE'], ['2v2_UR_CROSS', '2v2_CROSS']]) {
    const harness = createHarness(mode, payload);
    await harness.confirm();
    assert.equal(harness.writes.length, 0);
    assert.equal(harness.completed.deleted.length, 1);
  }
});

test('active match mode takes precedence, with payload mode as fallback', async () => {
  for (const mode of ['2v2_SIDE', undefined]) {
    const harness = createHarness(mode, '2v2_CROSS');
    await harness.confirm();
    assert.equal(harness.mongo.get('0').double_kills, 108);
    assert.equal(harness.mongo.get('0').kills, 10);
  }
});

test('missing, duplicate, wrong-team, and unmatched reports preserve existing counts', async () => {
  for (const reports of [undefined, [], [{ ign: 'Nobody', kills: 9 }],
    [{ ign: 'Alice', team: 'teamB', kills: 9 }], [{ ign: 'Alice', kills: 9 }, { ign: 'alice', kills: 9 }]]) {
    const harness = createHarness('4v4');
    // null represents an absent players payload (undefined uses the helper default).
    await harness.confirm('ABC', reports ?? null);
    for (const field of FIELDS) {
      assert.equal(harness.mongo.get('0')[field], 10);
      assert.equal(harness.mongo.get('0')[`double_${field}`], 100);
    }
  }
});

test('invalid counts are ignored individually; zero and case-insensitive IGN are accepted', async () => {
  for (const invalid of [null, -1, 1.5, '8', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const harness = createHarness('4v4');
    await harness.confirm('ABC', [{ ign: 'aLiCe', team: 'teamA', kills: invalid, deaths: 0, iron: 250 }]);
    const data = harness.mongo.get('0');
    assert.equal(data.kills, 10);
    assert.equal(data.deaths, 10);
    assert.equal(data.iron, 260);
    assert.equal(data.gold, 10);
  }
});

test('doubles never falls back to regular payload counts', async () => {
  const harness = createHarness('2v2_SIDE');
  await harness.confirm('ABC', [{ ign: 'Alice', team: 'teamA', ...COUNTS }]);
  for (const field of FIELDS) {
    assert.equal(harness.mongo.get('0')[field], 10);
    assert.equal(harness.mongo.get('0')[`double_${field}`], 100);
  }
});

test('doubles bonuses use doubles Elo tiers and losses cannot go below zero', async () => {
  const { Player, members } = createHarness('2v2');
  for (const [elo, gain, penalty, bonus] of [
    [0, 35, 10, 15], [200, 30, 10, 15], [400, 25, 15, 10], [900, 10, 35, 5]
  ]) {
    const player = new Player(members.get('0'), { elo: 1500, double_elo: elo });
    player.save = async () => {};
    assert.equal(player.getWinGain(true), gain);
    assert.equal(player.getLossPenalty(true), penalty);
    assert.equal(player.getMvpBonus(true), bonus);
    await player.lose('ABC', false, false, true);
    assert.equal(player.double_elo, Math.max(0, elo - penalty));
    assert.equal(player.elo, 1500);
    assert.equal(player.losses, 0);
  }
});

test('incoming plain 2v2 queueType selects doubles when the active type is absent', async () => {
  const harness = createHarness(undefined, '2v2');
  await harness.confirm();
  assert.equal(harness.mongo.get('0').double_elo, 150);
  assert.equal(harness.mongo.get('0').elo, 900);
  assert.equal(harness.mongo.get('1').double_elo, 90);
});

test('doubles MVPs count tied top killers on both teams', async () => {
  const harness = createHarness('2v2_SIDE');
  await harness.confirm('ABC', harness.players, ['Alice', 'Bob']);
  for (const id of ['0', '1']) {
    for (const data of [harness.mongo.get(id), harness.cache.get(id)]) {
      assert.equal(data.double_mvps, 6);
      assert.equal(data.mvps, 7);
    }
  }
});

test('legacy and new players default doubles MVPs to zero and expose them in stats', async () => {
  const { Player, members, mongo, cache } = createHarness('2v2');
  const member = members.get('0');
  mongo.get('0').double_mvps = undefined;
  let player = await Player.load(member);
  assert.equal(player.double_mvps, 0);
  assert.equal(player.getStats().double_mvps, 0);
  await player.addTopKill(true);
  assert.equal(mongo.get('0').double_mvps, 1);
  assert.equal(cache.get('0').double_mvps, 1);
  assert.equal((await Player.load(member)).double_mvps, 1);
  mongo.delete('0');
  cache.delete('0');
  player = await Player.load(member);
  assert.equal(player.double_mvps, 0);
  assert.equal(cache.get('0').double_mvps, 0);
});

test('legacy players accumulate counts starting at zero', () => {
  const { Player, members } = createHarness('4v4');
  const player = new Player(members.get('0'));
  player.addMatchStats(COUNTS);
  player.addMatchStats(COUNTS, true);
  for (const field of FIELDS) {
    assert.equal(player[field], COUNTS[field]);
    assert.equal(player[`double_${field}`], COUNTS[field]);
  }
});
