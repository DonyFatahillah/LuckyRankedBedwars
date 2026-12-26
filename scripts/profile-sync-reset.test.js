const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const discord = require('discord.js');

function load(relative, mocks = {}, env = {}) {
  const filename = path.join(__dirname, '..', relative);
  const context = {
    module: { exports: {} }, process: { env },
    console: { log() {}, warn() {}, error() {} },
    require(name) {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (name === 'discord.js') return discord;
      if (name === 'dotenv') return { config() {} };
      throw new Error(`Unexpected dependency ${name}`);
    }
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return context.module.exports;
}

const ENV = { GUILD_ID: 'guild', VERIFIED_ROLE_ID: 'verified', IRON_ROLE_ID: 'iron', GOLD_ROLE_ID: 'gold' };

function member(id, roles = ['verified', 'gold'], nickname = '[999] OldName') {
  const calls = { nicks: [], adds: [], removes: [] };
  const cache = new Set(roles);
  return {
    id, user: { username: `Discord${id}`, bot: false }, nickname, calls,
    roles: {
      cache,
      remove: async ids => { calls.removes.push(ids); ids.forEach(role => cache.delete(role)); },
      add: async id => { calls.adds.push(id); cache.add(id); }
    },
    async setNickname(value) { calls.nicks.push(value); this.nickname = value; }
  };
}

function syncHarness(players, members) {
  const cache = new Map([['elo:1', '999'], ['player.cache:1', JSON.stringify({ elo: 999, kills: 999, ingameUsername: 'Stale' })]]);
  const events = [];
  const Player = load('src/models/Player.js', {
    '../utils/eloManager': {}, '../utils/EloRank': {}, '../utils/redisClient': {}, './PlayerSchema': {}
  });
  const ranks = load('src/utils/EloRank.js', {}, ENV);
  const sync = load('src/utils/playerProfileSync.js', {
    '../models/PlayerSchema': { find: () => ({ lean: async () => players }) },
    '../models/Player': Player,
    './EloRank': ranks,
    './isInDoublesQueue': { isInDoublesQueue: async member => member.voice?.channelId === 'doubles' },
    './redisClient': { redis: {
      set: async (key, value) => { cache.set(key, String(value)); },
      publish: async (...args) => { events.push(args); }
    } }
  }, ENV).syncPlayerProfiles;
  const guild = { members: { fetch: async () => members } };
  return { sync: () => sync(guild), cache, events };
}

test('profile sync uses MongoDB for zero Elo, current names and all cached stats without saving to DB', async () => {
  const m = member('1', ['verified', 'iron', 'gold']);
  const data = { userId: '1', elo: 0, ingameUsername: 'FreshIGN', displayUsername: 'Tag', double_elo: 500, kills: 0 };
  const before = JSON.stringify(data);
  const h = syncHarness([data], new Map([['1', m]]));
  const result = await h.sync();
  assert.equal(m.nickname, '[0] FreshIGN | Tag');
  assert.deepEqual(m.calls.removes.map(ids => Array.from(ids)), [['gold']]);
  assert.deepEqual(m.calls.adds, []);
  assert.equal(h.cache.get('elo:1'), '0');
  const cached = JSON.parse(h.cache.get('player.cache:1'));
  assert.equal(cached.kills, 0);
  assert.equal(cached.double_elo, 500);
  assert.equal(cached.ingameUsername, 'FreshIGN');
  assert.equal(JSON.stringify(data), before);
  assert.equal(result.synced, 1);
  assert.equal(result.cacheFailed + result.roleFailed + result.nicknameFailed, 0);
  assert.equal(h.events[0][0], 'data.cache');
});

test('profile sync keeps the doubles prefix while connected and restores normal Elo after leaving', async () => {
  const m = member('1');
  m.voice = { channelId: 'doubles' };
  const h = syncHarness([{ userId: '1', elo: 900, double_elo: 125, ingameUsername: 'Steve' }], new Map([['1', m]]));
  await h.sync();
  assert.equal(m.nickname, '[125] Steve');
  m.voice.channelId = null;
  await h.sync();
  assert.equal(m.nickname, '[900] Steve');
});

test('sync respects prefix opt-out, legacy prefix default, fallback names and 32-character limit', async () => {
  const members = new Map(['1', '2', '3'].map(id => [id, member(id)]));
  const h = syncHarness([
    { userId: '1', elo: 300, prefix: false, ingameUsername: 'Hidden' },
    { userId: '2', elo: 300 },
    { userId: '3', elo: 300, ingameUsername: 'A'.repeat(30), displayUsername: 'LongTag' }
  ], members);
  await h.sync();
  assert.equal(members.get('1').nickname, 'Hidden');
  assert.equal(members.get('2').nickname, '[300] Discord2');
  assert.equal(members.get('3').nickname.length, 32);
  const counts = [...members.values()].map(m => m.calls.nicks.length);
  await h.sync();
  assert.deepEqual([...members.values()].map(m => m.calls.nicks.length), counts);
});

test('sync repairs caches for absent/unverified players without granting them rank roles', async () => {
  const m = member('1', []);
  const h = syncHarness([{ userId: '1', elo: 0 }, { userId: '2', elo: 0 }], new Map([['1', m]]));
  const result = await h.sync();
  assert.equal(result.skipped, 2);
  assert.equal(h.cache.get('elo:2'), '0');
  assert.deepEqual(m.calls.nicks, []);
  assert.deepEqual(m.calls.adds, []);
});

test('sync continues after nickname or role failures and reports partial success', async () => {
  const first = member('1');
  first.setNickname = async () => { throw new Error('Missing permission'); };
  first.roles.remove = async () => { throw new Error('Hierarchy'); };
  const second = member('2');
  const h = syncHarness([{ userId: '1', elo: 0 }, { userId: '2', elo: 0 }], new Map([['1', first], ['2', second]]));
  const result = await h.sync();
  assert.equal(result.nicknameFailed, 1);
  assert.equal(result.roleFailed, 1);
  assert.equal(second.nickname, '[0] Discord2');
  assert.ok(second.roles.cache.has('iron'));
});

test('rank sync wrapper invokes authoritative profile sync with prefetched members', async () => {
  const members = new Map();
  const guild = {};
  let args;
  const syncRanks = load('src/scripts/syncRanks.js', {
    '../utils/playerProfileSync': { syncPlayerProfiles: async (...values) => { args = values; return 'done'; } }
  }, ENV);
  assert.equal(await syncRanks({ guilds: { fetch: async () => guild } }, members), 'done');
  assert.equal(args[0], guild);
  assert.equal(args[1], members);
});

function resetHarness({ active = [], redisFails = false, syncFails = false, dbFails = false } = {}) {
  const players = [{
    userId: '1', elo: 900, kills: 400, double_elo: 500, double_kills: 100,
    ingameUsername: 'Test', minecraftUuid: 'uuid', prefix: false, isPremium: true,
    lastIgnUpdate: 1234, linkCode: 'keep', displayUsername: 'Tag'
  }];
  const calls = { update: [], scans: [], deleted: [], sync: [], replies: [], publish: [] };
  const redis = {
    scan: async (cursor, match, pattern) => {
      calls.scans.push([cursor, pattern]);
      if (redisFails) throw new Error('Redis unavailable');
      if (cursor === '0') return ['42', [pattern.replace('*', '1')]];
      return ['0', [pattern.replace('*', '2')]];
    },
    del: async (...keys) => { calls.deleted.push(...keys); },
    publish: async (...args) => { calls.publish.push(args); }
  };
  const command = load('src/commands/admin/statsresetall.js', {
    '../../models/PlayerSchema': { updateMany: async (filter, update) => {
      if (dbFails) throw new Error('DB unavailable');
      calls.update.push(update);
      Object.assign(players[0], update.$set);
    } },
    '../../utils/redisClient': { redis },
    '../../queue/queueManager': { getActiveGames: async () => active },
    '../../utils/playerProfileSync': { syncPlayerProfiles: async guild => {
      calls.sync.push(guild);
      if (syncFails) throw new Error('Discord unavailable');
      return { synced: 1, skipped: 0, cacheFailed: 0, nicknameFailed: 0, roleFailed: 0 };
    } }
  });
  const interaction = {
    guild: {}, deferReply: async () => {}, editReply: async payload => { calls.replies.push(payload.content); }
  };
  return { command, calls, players, run: () => command.execute(interaction) };
}

test('statsresetall resets every current gameplay field and preserves account metadata', async () => {
  let schemaFields;
  load('src/models/PlayerSchema.js', { mongoose: {
    Schema: class { constructor(fields) { schemaFields = fields; } }, model: () => ({})
  } });
  const h = resetHarness();
  await h.run();
  const fields = h.calls.update[0].$set;
  const numericStats = Object.keys(schemaFields).filter(key =>
    schemaFields[key].type?.name === 'Number' && key !== 'lastIgnUpdate');
  for (const key of numericStats) assert.equal(fields[key], 0, key);
  assert.equal(fields.recentlyPlayed.length, 0);
  assert.equal(Object.keys(fields).length, numericStats.length + 1);
  const player = h.players[0];
  assert.equal(player.minecraftUuid, 'uuid');
  assert.equal(player.ingameUsername, 'Test');
  assert.equal(player.prefix, false);
  assert.equal(player.isPremium, true);
  assert.equal(player.lastIgnUpdate, 1234);
  assert.equal(player.linkCode, 'keep');
  assert.equal(player.displayUsername, 'Tag');
  assert.deepEqual(h.calls.deleted.sort(), ['elo:1', 'elo:2', 'player.cache:1', 'player.cache:2']);
  assert.equal(h.calls.publish.length, 2);
  assert.equal(h.calls.sync.length, 1);
  assert.match(h.calls.replies.at(-1), /^All normal and doubles statistics have been reset to 0/);
  assert.ok(h.calls.scans.every(args => ['elo:*', 'player.cache:*'].includes(args[1])));
});

test('statsresetall refuses active games without writing anything', async () => {
  const h = resetHarness({ active: [{ gameId: 'ABC' }] });
  await h.run();
  assert.equal(h.calls.update.length, 0);
  assert.equal(h.calls.deleted.length, 0);
  assert.equal(h.calls.sync.length, 0);
  assert.match(h.calls.replies.at(-1), /Finish or void/);
});

test('statsresetall reports cache failures but still attempts authoritative sync', async () => {
  const h = resetHarness({ redisFails: true });
  await h.run();
  assert.equal(h.calls.sync.length, 1);
  assert.match(h.calls.replies.at(-1), /Redis updates failed/);
});

test('statsresetall distinguishes reset success from sync failure and releases its lock', async () => {
  const h = resetHarness({ syncFails: true });
  await h.run();
  assert.match(h.calls.replies.at(-1), /Statistics were reset, but/);
  await h.run();
  assert.equal(h.calls.update.length, 2);
});

test('statsresetall stops on DB failure before clearing caches or syncing', async () => {
  const h = resetHarness({ dbFails: true });
  await h.run();
  assert.equal(h.calls.deleted.length, 0);
  assert.equal(h.calls.sync.length, 0);
  assert.match(h.calls.replies.at(-1), /Failed to reset/);
});
