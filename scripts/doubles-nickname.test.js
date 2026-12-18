const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function load(relative, mocks = {}, env = {}) {
  const filename = path.join(__dirname, '..', relative);
  const context = {
    module: { exports: {} }, process: { env },
    console: { error(...args) { throw new Error(args.map(String).join(' ')); } },
    require(name) {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      throw new Error(`Unexpected dependency ${name}`);
    }
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return context.module.exports;
}

function harness() {
  const games = [];
  let lookups = 0;
  const { isInDoublesQueue } = load('src/utils/isInDoublesQueue.js', {
    '../config/eloQueues': [
      { type: '2v2', voiceChannelId: 'ranked' },
      { type: '2v2', voiceChannelId: 'unranked', isUnranked: true },
      { type: '4v4', voiceChannelId: 'normal' },
      { type: '2v2' }
    ],
    '../queue/queueManager': { getActiveGames: async () => { lookups++; return games; } }
  }, { QUEUE_2V2_TEST_ID: 'test', QUEUE_2V2_UR_SIDE_VOICE_ID: 'ur-side' });
  const member = {
    id: 'player', guild: { id: 'guild' }, user: { username: 'Discord', bot: false },
    roles: { cache: new Set(['verified']) }, voice: { channelId: null, channel: null },
    async setNickname(nickname) { this.nickname = nickname; }
  };
  function move(channelId, parentId = null) {
    member.voice = { channelId, channel: channelId ? { id: channelId, parentId } : null };
  }
  return { isInDoublesQueue, member, move, games, lookups: () => lookups };
}

for (const channel of ['ranked', 'unranked', 'test', 'ur-side']) {
  test(`detects doubles queue ${channel} without querying games`, async () => {
    const h = harness();
    h.move(channel);
    assert.equal(await h.isInDoublesQueue(h.member), true);
    assert.equal(h.lookups(), 0);
  });
}

for (const queueType of ['2v2', '2v2_SIDE', '2v2_CROSS', '2v2_UR_SIDE', '2v2_UR_CROSS']) {
  test(`detects ${queueType} game VCs and waiting room, but not stale membership`, async () => {
    const h = harness();
    h.games.push(null, {
      queueType, players: ['player'], categoryId: 'game-category',
      voiceAId: 'team-a', voiceBId: 'team-b'
    });
    for (const channel of ['team-a', 'team-b']) {
      h.move(channel);
      assert.equal(await h.isInDoublesQueue(h.member), true);
    }
    h.move('waiting-room', 'game-category');
    assert.equal(await h.isInDoublesQueue(h.member), true);
    for (const channel of [null, 'lobby', 'normal']) {
      h.move(channel);
      assert.equal(await h.isInDoublesQueue(h.member), false);
    }
  });
}

test('does not treat spectators, other guilds, or normal games as doubles', async () => {
  const h = harness();
  h.move('team', 'category');
  for (const game of [
    { queueType: '4v4', players: ['player'] },
    { queueType: '2v2', players: ['other'] },
    { queueType: '2v2', players: ['player'], guildId: 'other-guild' }
  ]) {
    assert.equal(await h.isInDoublesQueue(h.member, [{ ...game, voiceAId: 'team', categoryId: 'category' }]), false);
  }
  assert.equal(await h.isInDoublesQueue(h.member, [{ queueType: '2v2', teamA: ['player'], voiceAId: 'team' }]), true);
  assert.equal(h.lookups(), 0, 'accepts prefetched games');
});

test('uses current voice state if the player disconnects during a game lookup', async () => {
  const member = { id: 'player', voice: { channelId: 'team' } };
  const { isInDoublesQueue } = load('src/utils/isInDoublesQueue.js', {
    '../config/eloQueues': [],
    '../queue/queueManager': { getActiveGames: async () => {
      member.voice = { channelId: null };
      return [{ queueType: '2v2', players: ['player'], voiceAId: 'team' }];
    } }
  });
  assert.equal(await isInDoublesQueue(member), false);
});

function playerHarness(h) {
  const Player = load('src/models/Player.js', {
    '../utils/eloManager': {}, '../utils/EloRank': {}, '../utils/redisClient': {}, './PlayerSchema': {},
    '../utils/isInDoublesQueue': { isInDoublesQueue: h.isInDoublesQueue }
  });
  return new Player(h.member, { elo: 900, double_elo: 125, ingameUsername: 'Steve', displayUsername: 'Tag' });
}

test('nickname switches for queue, game, disconnect, and updates to doubles Elo', async () => {
  const h = harness();
  const player = playerHarness(h);
  const event = load('src/events/voiceNicknameUpdate.js', {
    '../models/Player': { load: async () => player }
  }, { VERIFIED_ROLE_ID: 'verified' });
  const move = async (channel, category = null) => {
    const oldId = h.member.voice.channelId;
    h.move(channel, category);
    await event.execute({ channelId: oldId }, { channelId: channel, member: h.member, guild: h.member.guild });
  };
  await move('ranked');
  assert.equal(h.member.nickname, '[125] Steve | Tag');
  h.games.push({ queueType: '2v2_SIDE', players: ['player'], categoryId: 'category', voiceAId: 'team' });
  await move('waiting-room', 'category');
  assert.equal(h.member.nickname, '[125] Steve | Tag');
  await move('team', 'category');
  player.double_elo = 175;
  await player.setNickname();
  assert.equal(h.member.nickname, '[175] Steve | Tag', 'ordinary Player saves use current voice mode');
  await move(null);
  assert.equal(h.member.nickname, '[900] Steve | Tag');
  await move('unranked');
  assert.equal(h.member.nickname, '[175] Steve | Tag');
  await move('normal');
  assert.equal(h.member.nickname, '[900] Steve | Tag');
});

test('nickname preserves opt-out, zero doubles Elo, name fallback, and length limit', async () => {
  const h = harness();
  h.move('ranked');
  const player = playerHarness(h);
  player.double_elo = 0;
  await player.setNickname();
  assert.equal(h.member.nickname, '[0] Steve | Tag');
  player.prefixEnabled = false;
  await player.setNickname();
  assert.equal(h.member.nickname, 'Steve | Tag');
  player.ingameUsername = null;
  assert.equal(player.getNickname(true), 'Discord | Tag');
  player.prefixEnabled = true;
  player.ingameUsername = 'A'.repeat(40);
  assert.equal(player.getNickname(true).length, 32);
});

test('voice nickname handler ignores mute changes, bots, and unverified members', async () => {
  let calls = 0;
  const event = load('src/events/voiceNicknameUpdate.js', {
    '../models/Player': { load: async () => { calls++; } }
  }, { VERIFIED_ROLE_ID: 'verified' });
  const h = harness();
  const state = { channelId: 'ranked', member: h.member, guild: h.member.guild };
  await event.execute({ channelId: 'ranked' }, state);
  h.member.user.bot = true;
  await event.execute({ channelId: null }, state);
  h.member.user.bot = false;
  h.member.roles.cache.clear();
  await event.execute({ channelId: null }, state);
  assert.equal(calls, 0);
});

test('rapid voice moves serialize nickname writes and leave the final normal prefix', async () => {
  const h = harness();
  const player = playerHarness(h);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  let writes = 0;
  h.member.setNickname = async nickname => {
    if (++writes === 1) { started(); await gate; }
    h.member.nickname = nickname;
  };
  const event = load('src/events/voiceNicknameUpdate.js', {
    '../models/Player': { load: async () => player }
  }, { VERIFIED_ROLE_ID: 'verified' });
  h.move('ranked');
  const first = event.execute({ channelId: null }, { channelId: 'ranked', member: h.member, guild: h.member.guild });
  await ready;
  h.move(null);
  const second = event.execute({ channelId: 'ranked' }, { channelId: null, member: h.member, guild: h.member.guild });
  release();
  await Promise.all([first, second]);
  assert.equal(h.member.nickname, '[900] Steve | Tag');
});
