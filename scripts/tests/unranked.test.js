const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../..');
function loadModule(file, mocks = {}) {
  const filename = path.join(root, file);
  const module = { exports: {} };
  const code = fs.readFileSync(filename, 'utf8');
  vm.runInNewContext(`(function(require, module, exports, __dirname) { ${code}\n})`, {
    console: { log() {}, warn() {}, error() {} },
    process: { env: { GUILD_ID: 'guild', WAITING_ROOM_VOICE_ID: 'waiting' } },
    setTimeout, clearTimeout
  }, { filename })((id) => {
    if (Object.hasOwn(mocks, id)) return mocks[id];
    if (id === 'dotenv') return { config() {} };
    if (!id.startsWith('.')) return require(id);
    throw new Error(`Unexpected dependency: ${id} in ${file}`);
  }, module, module.exports, path.dirname(filename));
  return module.exports;
}

const forbidden = () => { throw new Error('Unranked match attempted a persistent write or ranked operation'); };
const policy = loadModule('src/utils/unrankedMatch.js');

test('unranked classification supports stored flags and both doubles layouts', () => {
  assert.equal(policy.isUnrankedMatch({ queueType: '2v2_UR_CROSS' }), true);
  assert.equal(policy.isUnrankedMatch({ queueType: '2v2_UR_SIDE' }), true);
  assert.equal(policy.isUnrankedMatch({ queueType: '2v2', isUnranked: true }), true);
  for (const queueType of ['2v2_CROSS', '2v2_SIDE', '2v2', '3v3', '4v4']) {
    assert.equal(policy.isUnrankedMatch({ queueType }), false);
  }
});

test('unranked active games use expiring Redis state, never Mongo writes', async () => {
  const writes = [];
  const ActiveGame = loadModule('src/models/ActiveGame.js', {
    './ActiveGameSchema': { findOneAndUpdate: forbidden, deleteOne: forbidden },
    '../utils/redisClient': { redis: {
      set: async (...args) => writes.push(args),
      del: async key => writes.push(['delete', key])
    } },
    '../utils/unrankedMatch': policy
  });
  const game = new ActiveGame({ gameId: 'ABC123', queueType: '2v2_UR_SIDE' });
  assert.equal(game.isUnranked, true);
  await game.save();
  assert.equal(writes[0][0], 'game:ABC123');
  assert.equal(writes[0][2], 'EX');
  assert.equal(writes[0][3], 86400);
  await game.delete();
  assert.deepEqual(writes[1], ['delete', 'game:ABC123']);
});

test('ranked active games still persist to Mongo', async () => {
  let saved = 0;
  let deleted = 0;
  const ActiveGame = loadModule('src/models/ActiveGame.js', {
    './ActiveGameSchema': {
      findOneAndUpdate: async () => saved++, deleteOne: async () => deleted++
    },
    '../utils/redisClient': { redis: { set: async () => {}, del: async () => {} } },
    '../utils/unrankedMatch': policy
  });
  const game = new ActiveGame({ gameId: 'ABC123', queueType: '2v2_CROSS' });
  await game.save();
  await game.delete();
  assert.equal(saved, 1);
  assert.equal(deleted, 1);
});

test('unranked match logging is a no-op; ranked logging is preserved', async () => {
  const writes = [];
  const logger = loadModule('src/utils/matchLogger.js', {
    './redisClient': { redis: {
      set: async (...args) => writes.push(args), get: async () => null
    } },
    '../models/MatchLogSchema': { findOneAndUpdate: forbidden },
    './unrankedMatch': policy
  });
  await logger.logMatch('ABC123', ['a', 'b'], ['c', 'd'], { queueType: '2v2_UR_CROSS' });
  await logger.logMatch('ABC124', ['a', 'b'], ['c', 'd'], { queueType: '2v2', isUnranked: true });
  assert.equal(writes.length, 0);
  await logger.logMatch('ABC125', ['a', 'b'], ['c', 'd'], { queueType: '2v2_CROSS' });
  assert.equal(writes.length, 1);
});

function confirmationFixture(match) {
  const cleaned = [];
  const autoConfirm = loadModule('src/utils/autoConfirmMatch.js', {
    '../queue/queueManager': { getActiveGames: async () => match ? [match] : [], deleteActiveGame: forbidden },
    '../models/Player': { load: forbidden },
    '../config/eloQueues': { isAllRankQueue: forbidden },
    './scoreStats': { getMatchStats: forbidden, formatScoreStats: forbidden },
    './EloRank': { getRankByElo: forbidden },
    './matchLogger': { getLogs: forbidden, updateMatchStatus: forbidden, editLogEmbed: forbidden },
    './unrankedMatch': { ...policy, cleanupUnrankedMatch: async (_guild, game) => cleaned.push(game.gameId) }
  });
  return { autoConfirm, cleaned };
}

for (const queueType of ['2v2_UR_CROSS', '2v2_UR_SIDE']) {
  test(`Redis results for ${queueType} cannot reach players, logs, scoring, or auto-void`, async () => {
    const { autoConfirm, cleaned } = confirmationFixture({ gameId: 'ABC123', queueType });
    await autoConfirm({}, {}, 'abc123', {
      queueType: '2v2', winner: 'teamA', winBedbreaker: null,
      players: [{ kills: 100, deaths: 20, diamonds: 99, emeralds: 50 }]
    });
    assert.deepEqual(cleaned, ['ABC123']);
  });
}

test('late or duplicate results without an active game cannot trigger auto-void', async () => {
  const { autoConfirm, cleaned } = confirmationFixture(null);
  await autoConfirm({}, {}, 'abc123', { winBedbreaker: null, queueType: '2v2' });
  assert.equal(cleaned.length, 0);
});

test('actual Redis result listener ignores plugin queueType for unranked scoring policy', async () => {
  const { autoConfirm, cleaned } = confirmationFixture({ gameId: 'ABC123', queueType: '2v2_UR_CROSS' });
  class FakeRedis extends EventEmitter {
    async subscribe() {}
  }
  const bridge = loadModule('src/utils/redisClient.js', {
    ioredis: FakeRedis,
    './autoConfirmMatch': autoConfirm
  });
  await bridge.setupResultListener({ guilds: { fetch: async () => ({}) } });
  const listener = bridge.redisSub.listeners('message')[0];
  await listener('minecraft.results', JSON.stringify({
    matchId: 'ABC123', queueType: '2v2_CROSS', winner: 'teamA', winBedbreaker: null,
    players: { example: { kills: 20 } }
  }));
  assert.deepEqual(cleaned, ['ABC123']);
});

test('cleanup moves voice members, deletes match channels and removes active state', async () => {
  const actions = [];
  const helper = loadModule('src/utils/unrankedMatch.js', {
    '../queue/queueManager': { deleteActiveGame: async id => actions.push(`remove:${id}`) }
  });
  const channel = {
    type: 2,
    members: [{ voice: { setChannel: async () => actions.push('move') } }],
    delete: async () => actions.push('delete-voice')
  };
  const category = {
    children: { cache: new Map([['voice', channel]]) },
    delete: async () => actions.push('delete-category')
  };
  const guild = { channels: { fetch: async id => id === 'category' ? category : {} } };
  await helper.cleanupUnrankedMatch(guild, { gameId: 'ABC123', categoryId: 'category' });
  assert.deepEqual(actions, ['move', 'delete-voice', 'delete-category', 'remove:ABC123']);
});
