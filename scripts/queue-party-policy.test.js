const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const discord = require('discord.js');
const yaml = require('js-yaml');

function load(relative, mocks = {}, env = {}) {
  const filename = path.join(__dirname, '..', relative);
  const context = {
    module: { exports: {} }, __dirname: path.dirname(filename), process: { env },
    console: { log() {}, warn() {}, error(...args) { throw new Error(args.map(String).join(' ')); } },
    setTimeout() {},
    require(name) {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (name === 'discord.js') return discord;
      if (name === 'js-yaml') return yaml;
      if (name === 'path') return path;
      if (name === 'dotenv') return { config() {} };
      if (name === '../utils/queueSettings') return { applyQueueSettings() {} };
      throw new Error(`Unexpected dependency ${name}`);
    }
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return context.module.exports;
}

function harness({ allowed = false, minElo = 0, status = 'online', soloParty = false } = {}) {
  const moves = [], messages = [], checks = [];
  const queue = { voiceChannelId: 'queue', type: '2v2', minElo, maxElo: Infinity, isAllowedWithParty: allowed };
  const waiting = { id: 'waiting' };
  const guild = { id: 'guild', channels: { cache: new Map([['waiting', waiting]]) } };
  const members = ['leader', 'follower', 'solo'].map(id => ({
    id, user: { username: id }, displayName: id, guild,
    roles: { cache: new Set() },
    voice: { channelId: 'queue', setChannel: async channel => { moves.push([id, channel.id || channel]); } },
    send: async message => { messages.push([id, message]); }
  }));
  const party = {
    leaderId: 'leader', members: soloParty ? ['leader'] : ['leader', 'follower'], autowarp: true,
    isLeader: id => id === 'leader'
  };
  const partySystem = {
    getPartyByUser: id => party.members.includes(id) ? party : null,
    getPartyByLeader: id => id === party.leaderId ? party : null
  };
  const channel = { id: 'queue', members: new Map(members.map(m => [m.id, m])) };
  guild.members = { fetch: async id => members.find(m => m.id === id), cache: new Map(members.map(m => [m.id, m])) };
  const Player = { load: async member => ({ ingameUsername: member.id, elo: 1000 }) };
  const manager = load('src/queue/queueManager.js', {
    fs: { readFileSync: () => '{}' }, '../utils/mapPicker': {}, '../models/ActiveGameSchema': {},
    '../utils/matchLogger': {}, '../models/Player': Player,
    '../utils/partySystem': partySystem,
    '../utils/redisClient': {
      redis: { set: async () => {} },
      getPlayerOnlineStatus: async id => { checks.push(id); return { status }; },
      publishPlayerOnline: async () => {}
    },
    '../utils/voiceJoinTracker': {}, '../config/eloQueues': [queue], '../models/ActiveGame': {}
  }, { WAITING_ROOM_VOICE_ID: 'waiting' });
  return { manager, moves, messages, checks, queue, guild, channel, members, partySystem, Player };
}

test('every configured queue has an explicit party policy, retaining the 600+ defaults', () => {
  const queues = load('src/config/eloQueues.js');
  for (const queue of queues) {
    assert.equal(typeof queue.isAllowedWithParty, 'boolean');
    assert.equal(queue.isAllowedWithParty, queue.minElo < 600);
  }
});

for (const status of ['online', 'offline', 'check']) {
  test(`solo-only queues eject party leaders and followers before ${status} checks`, async () => {
    const h = harness({ status });
    const result = await h.manager.validateQueueMembers(h.guild, h.channel, h.queue, { wait: false });
    assert.deepEqual(h.moves.slice(0, 2), [['leader', 'waiting'], ['follower', 'waiting']]);
    assert.equal(h.moves.length, status === 'offline' ? 3 : 2);
    assert.equal(h.messages.length, status === 'offline' ? 3 : 2);
    assert.match(h.messages[0][1], /Parties are not allowed in this queue/);
    assert.doesNotMatch(h.messages[0][1], /600/);
    assert.ok(h.checks.every(id => id === 'solo'));
    assert.deepEqual(Array.from(result, m => m.id), status === 'online' ? ['solo'] : []);
  });
}

test('a one-member party is still excluded from solo-only queues', async () => {
  const h = harness({ soloParty: true });
  const result = await h.manager.validateQueueMembers(h.guild, h.channel, h.queue, { wait: false });
  assert.deepEqual(h.moves, [['leader', 'waiting']]);
  assert.deepEqual(Array.from(result, m => m.id), ['follower', 'solo']);
});

for (const minElo of [0, 600]) {
  test(`explicit true allows parties regardless of the ${minElo} Elo minimum`, async () => {
    const h = harness({ allowed: true, minElo });
    const result = await h.manager.validateQueueMembers(h.guild, h.channel, h.queue, { wait: false });
    assert.equal(result.length, 3);
    assert.deepEqual(h.moves, []);
  });
}

test('omitted policy keeps unconfigured queues backward compatible', async () => {
  const h = harness();
  delete h.queue.isAllowedWithParty;
  const result = await h.manager.validateQueueMembers(h.guild, h.channel, h.queue, { wait: false });
  assert.equal(result.length, 3);
});

function voiceHandler(h) {
  return load('src/events/voiceStateUpdate.js', {
    '../queue/queue1v1': {}, '../queue/queue2v2': {}, '../queue/queue3v3': {}, '../queue/queue4v4': {},
    '../queue/queueManager': h.manager, '../models/Player': h.Player,
    '../config/eloQueues': [h.queue], '../utils/partySystem': h.partySystem,
    '../utils/voiceJoinTracker': { trackJoin() {}, trackLeave() {} }, '../utils/redisClient': {}
  }, { WAITING_ROOM_VOICE_ID: 'waiting' });
}

for (const id of ['leader', 'follower']) {
  test(`voice join rejects ${id} before party following or queue processing`, async () => {
    const h = harness();
    const member = h.members.find(m => m.id === id);
    await voiceHandler(h).execute({ channelId: null }, {
      channelId: 'queue', channel: h.channel, member, guild: h.guild
    });
    assert.deepEqual(h.moves, [[id, 'waiting']]);
    assert.equal(h.checks.length, 0);
  });
}

test('main voice handler does not follow a leader back into a restricted queue', async () => {
  const h = harness();
  const member = h.members[1];
  member.voice.channelId = 'waiting';
  await voiceHandler(h).execute({ channelId: 'queue' }, {
    channelId: 'waiting', channel: { id: 'waiting' }, member, guild: h.guild
  });
  assert.deepEqual(h.moves, []);
});

for (const allowed of [true, false]) {
  for (const id of ['leader', 'follower']) {
    test(`autowarp ${id} respects isAllowedWithParty=${allowed}`, async () => {
      const h = harness({ allowed });
      for (const member of h.members) member.voice.channel = { id: 'queue' };
      const event = load('src/events/voiceAutoFollow.js', {
        '../utils/partySystem': h.partySystem, '../config/eloQueues': [h.queue]
      });
      const member = h.members.find(m => m.id === id);
      // For followers, simulate leaving while the leader remains in queue.
      if (id === 'follower') member.voice.channelId = 'elsewhere';
      await event.execute({ channelId: null }, {
        id, member, guild: h.guild, channelId: id === 'leader' ? 'queue' : 'elsewhere'
      });
      assert.equal(h.moves.length, allowed ? 1 : 0);
    });
  }
}
