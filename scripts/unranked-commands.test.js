const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const discord = require('discord.js');

function harness(command, queueType, fallback = false) {
  const calls = { mutations: [], statuses: [], embeds: [], deleted: [], messages: [], replies: [], images: [] };
  const playerFile = path.join(__dirname, '../src/models/Player.js');
  const playerContext = { module: { exports: {} }, require: () => ({}) };
  vm.runInNewContext(fs.readFileSync(playerFile, 'utf8'), playerContext, { filename: playerFile });
  const Player = playerContext.module.exports;
  const members = new Map(['Alice', 'Bob'].map((name, i) => [String(i), {
    id: String(i), displayName: name, user: { username: name }
  }]));
  const players = new Map([...members].map(([id, member]) => {
    const player = new Player(member, {
      elo: 500, double_elo: 100, mvps: 7, double_mvps: 5, bedsBroken: 4, double_bedsbroken: 8
    });
    for (const method of ['win', 'lose', 'save', 'addTopKill', 'addBedBroken', 'addRecentGame', 'setElo']) {
      const original = player[method];
      player[method] = function (...args) {
        calls.mutations.push(method);
        if (method !== 'save') return original.apply(this, args);
      };
    }
    return [id, player];
  }));
  const match = {
    gameId: 'ABC', queueType, teamA: ['0'], teamB: ['1'], team1: ['0'], team2: ['1'],
    status: command === 'confirm' ? 'pending' : 'confirmed', winner: 'team1',
    // A stale snapshot must never overwrite current Elo when editing unranked results.
    players: { '0': { oldElo: 100 }, '1': { oldElo: 200 } }
  };
  const mocks = {
    'discord.js': discord,
    dotenv: { config() {} },
    '../../utils/staffLogger': { logStaffCommand: async () => {} },
    '../../models/Player': { load: async member => players.get(member.id) },
    '../../models/PlayerSchema': {},
    '../../utils/unrankedMatch': {
      isUnrankedMatch: require('../src/utils/unrankedMatch').isUnrankedMatch,
      cleanupUnrankedMatch: async (guild, match) => { calls.deleted.push(match.gameId); }
    },
    '../../models/ActiveGame': { load: async () => null },
    '../../queue/queueManager': {
      getActiveGames: async () => fallback ? [] : [match],
      deleteActiveGame: id => { calls.deleted.push(id); }
    },
    '../../config/eloQueues': { isAllRankQueue: () => true },
    '../../utils/matchLogger': {
      getLogs: async () => ({ ABC: match }), getMatchLog: async () => match,
      updateMatchStatus: async (...args) => { calls.statuses.push(args); },
      editLogEmbed: async (...args) => { calls.embeds.push(args); }
    },
    '../../utils/redisClient': {},
    '../../utils/scoreImage': { generateScoreImage: async (...args) => {
      calls.images.push(args);
      return { name: 'score.png' };
    } }
  };
  const relative = command === 'confirm' ? 'misc/confirm' : `admin/${command}`;
  const filename = path.join(__dirname, `../src/commands/${relative}.js`);
  const context = {
    module: { exports: {} }, process: { env: { STAFF_VERIFY_CHANNEL_ID: 'staff', SCORING_CHANNEL_ID: 'score' } },
    console: { log() {}, warn() {}, error(...args) { throw new Error(args.map(String).join(' ')); } },
    require(name) {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      throw new Error(`Unexpected dependency ${name}`);
    }
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  const values = { gameid: 'ABC', winner: 'team1', mvp: 'Alice', winbedbreaker: 'Alice', losebedbreaker: 'Bob' };
  const interaction = {
    channelId: 'staff', client: {}, user: { id: 'staff-user' },
    guild: {
      id: 'guild', members: { fetch: async id => members.get(id) },
      channels: { fetch: async id => id === 'score' ? { send: async payload => { calls.messages.push(payload); } } : null }
    },
    options: { getString: name => values[name] ?? null },
    deferReply: async () => {}, editReply: async payload => { calls.replies.push(payload); }
  };
  return { calls, players, run: () => context.module.exports.execute(interaction) };
}

for (const queueType of ['2v2_UR_SIDE', '2v2_UR_CROSS']) {
  for (const command of ['confirm', 'editconfirm', 'void']) {
    for (const fallback of command === 'confirm' ? [false, true] : [false]) {
      test(`${command} preserves ranked stats for ${queueType}${fallback ? ' from pending logs' : ''}`, async () => {
        const { calls, players, run } = harness(command, queueType, fallback);
        await run();
        assert.deepEqual(calls.mutations, []);
        for (const player of players.values()) {
          assert.equal(player.elo, 500);
          assert.equal(player.double_elo, 100);
          assert.equal(player.double_mvps, 5);
        }
        assert.match(calls.replies[0].content, /Unranked/);
        if (command !== 'confirm') {
          assert.equal(calls.messages.length, 1);
          assert.equal(calls.embeds.length, 3);
          if (command === 'void') assert.equal(calls.statuses[0][1], 'void');
        } else {
          assert.equal(calls.messages.length, 0);
          assert.equal(calls.embeds.length, 0);
          assert.deepEqual(calls.statuses, []);
          assert.deepEqual(calls.deleted, ['ABC']);
        }
      });
    }
  }
}

test('ranked manual confirmation still awards wins, losses, MVPs, beds, and history', async () => {
  const { calls, run } = harness('confirm', '4v4');
  await run();
  for (const method of ['win', 'lose', 'addTopKill', 'addBedBroken', 'addRecentGame', 'save']) {
    assert.ok(calls.mutations.includes(method), method);
  }
});

for (const queueType of ['2v2', '2v2_SIDE', '2v2_CROSS']) {
  for (const command of ['confirm', 'editconfirm', 'void']) {
    for (const fallback of command === 'confirm' ? [false, true] : [false]) {
      test(`${command} routes ${queueType} Elo and results only to doubles${fallback ? ' from logs' : ''}`, async () => {
        const { calls, players, run } = harness(command, queueType, fallback);
        await run();
        assert.match(calls.replies[0].content, {
          confirm: /^Match #ABC has been scored and closed/,
          editconfirm: /^Match #ABC confirmation updated/,
          void: /^Match ABC has been voided/
        }[command]);
        for (const player of players.values()) {
          assert.equal(player.elo, 500);
          assert.equal(player.wins, 0);
          assert.equal(player.losses, 0);
          assert.equal(player.winstreak, 0);
          assert.equal(player.topKills, 7);
          assert.equal(player.bedsBroken, 4);
        }
        const winner = players.get('0');
        const loser = players.get('1');
        assert.equal(winner.double_elo, command === 'void' ? 70 : 150);
        assert.equal(loser.double_elo, command === 'void' ? 110 : command === 'editconfirm' ? 195 : 95);
        assert.equal(winner.double_wins, command === 'void' ? 0 : 1);
        assert.equal(loser.double_losses, command === 'void' ? 0 : 1);
        if (command === 'confirm') {
          assert.equal(winner.double_mvps, 6);
          assert.equal(loser.double_mvps, 5);
          assert.equal(winner.double_bedsbroken, 9);
          assert.equal(loser.double_bedsbroken, 9);
          assert.equal(winner.double_winstreaks, 1);
          assert.equal(calls.images[0][2].find(result => result.name === 'Alice').oldElo, 100);
        }
      });
    }
  }
}

test('ranked confirmed void still reverses Elo', async () => {
  const { calls, run } = harness('void', '2v2_SIDE');
  await run();
  assert.equal(calls.mutations.filter(method => method === 'setElo').length, 2);
});
