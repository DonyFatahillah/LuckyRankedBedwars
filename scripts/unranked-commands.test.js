const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const discord = require('discord.js');

function harness(command, queueType, fallback = false) {
  const calls = { mutations: [], statuses: [], embeds: [], deleted: [], messages: [], replies: [] };
  const members = new Map(['Alice', 'Bob'].map((name, i) => [String(i), {
    id: String(i), displayName: name, user: { username: name }
  }]));
  const players = new Map([...members].map(([id, member]) => {
    const player = { username: member.displayName, elo: 500 };
    for (const method of ['win', 'lose', 'save', 'addTopKill', 'addBedBroken', 'addRecentGame', 'setElo']) {
      player[method] = async () => { calls.mutations.push(method); };
    }
    player.getWinGain = () => 25;
    player.getLossPenalty = () => 10;
    player.getMvpBonus = () => 5;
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
    '../../utils/scoreImage': { generateScoreImage: async () => ({ name: 'score.png' }) }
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
        for (const player of players.values()) assert.equal(player.elo, 500);
        assert.equal(calls.messages.length, 1);
        assert.equal(calls.embeds.length, 3);
        assert.match(calls.replies[0].content, /✅/);
        if (command !== 'editconfirm') {
          assert.equal(calls.statuses[0][1], command === 'void' ? 'void' : 'confirmed');
        }
      });
    }
  }
}

test('ranked manual confirmation still awards wins, losses, MVPs, beds, and history', async () => {
  const { calls, run } = harness('confirm', '2v2_SIDE');
  await run();
  for (const method of ['win', 'lose', 'addTopKill', 'addBedBroken', 'addRecentGame', 'save']) {
    assert.ok(calls.mutations.includes(method), method);
  }
});

test('ranked confirmed void still reverses Elo', async () => {
  const { calls, run } = harness('void', '2v2_SIDE');
  await run();
  assert.deepEqual(calls.mutations, ['setElo', 'setElo']);
});
