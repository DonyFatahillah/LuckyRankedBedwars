const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const discord = require('discord.js');

function load(relative, mocks) {
  const filename = path.join(__dirname, '..', relative);
  const context = {
    module: { exports: {} }, __dirname: path.dirname(filename), process: { env: {} },
    console: { log() {}, error() {} },
    require(name) {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (name === 'discord.js') return discord;
      if (name === 'dotenv') return { config() {} };
      throw new Error(`Unexpected dependency: ${name}`);
    }
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return context.module.exports;
}

function harness(initialFiles = {}) {
  // A case-sensitive map reproduces Linux even when these tests run on Windows.
  const files = new Map(Object.entries(initialFiles).map(([name, value]) => [name, JSON.stringify(value)]));
  const limits = load('src/utils/partyLimit.js', {
    path,
    fs: {
      existsSync: file => files.has(path.basename(file)),
      readFileSync: file => files.get(path.basename(file)),
      writeFileSync: (file, data) => { files.set(path.basename(file), data); }
    }
  });
  const cache = new Map();
  const mongo = [];
  const redis = {
    keys: async () => [...cache.keys()],
    get: async key => cache.get(key),
    set: async (key, value) => { cache.set(key, value); },
    del: async key => { cache.delete(key); }
  };
  const PartyModel = {
    findOneAndUpdate: async (query, data) => { mongo.push(data); },
    deleteOne: async () => {}
  };
  const Party = load('src/models/Party.js', {
    './PartySchema': PartyModel, '../utils/redisClient': { redis }
  });
  const system = load('src/utils/partySystem.js', {
    './redisClient': { redis }, '../models/Party': Party,
    '../models/PartySchema': PartyModel, './partyLimit': limits,
    './partyModeManager': { isPartyMatch: async () => true }
  });
  const command = load('src/commands/party/party.js', {
    '../../utils/partyLimit': limits,
    '../../models/Player': { load: async member => ({ username: member.id }) },
    '../../utils/partySystem': system,
    '../../utils/partyModeManager': { isPartyMatch: async () => true }
  });
  async function run(sub, { id = 'leader', number = null, admin = true, user = null } = {}) {
    let reply;
    await command.execute({
      user: { id, username: id },
      member: { permissions: { has: () => admin } },
      guild: { members: { fetch: async id => ({
        id, user: { bot: false }, roles: { cache: new Set(['1401289452633985086']) }
      }) } },
      options: { getSubcommand: () => sub, getInteger: () => number, getUser: () => user },
      deferReply: async () => {}, editReply: async payload => { reply = payload; },
      followUp: async () => {}
    });
    return reply;
  }
  return { files, limits, cache, mongo, redis, PartyModel, Party, system, run };
}

test('/party setlimit 2 makes newly created parties show 1/2 on case-sensitive hosts', async () => {
  const h = harness({ 'partylimit.json': { limit: 4 } });
  const result = await h.run('setlimit', { number: 2 });
  assert.match(result.content, /limit set to \*\*2\*\*/);
  assert.equal(JSON.parse(h.files.get('partyLimit.json')).limit, 2);
  const reply = await h.run('create');
  assert.match(reply.embeds[0].toJSON().description, /Members \[1\/2\]/);
  assert.equal(h.system.getPartyByLeader('leader').maxMembers, 2);
  assert.equal(JSON.parse(h.cache.get('party:leader')).maxMembers, 2);
});

test('setlimit updates existing parties, info, and future creations', async () => {
  const h = harness({ 'partyLimit.json': { limit: 4 } });
  await h.run('create');
  await h.run('setlimit', { number: 2 });
  const reply = await h.run('info');
  assert.match(reply.embeds[0].toJSON().description, /Members \[1\/2\]/);
  assert.equal(JSON.parse(h.cache.get('party:leader')).maxMembers, 2);
  const next = await h.run('create', { id: 'next' });
  assert.match(next.embeds[0].toJSON().description, /Members \[1\/2\]/);
});

test('automatic party creation during an invite uses the global limit', async () => {
  const h = harness({ 'partyLimit.json': { limit: 2 } });
  await h.run('invite', { user: { id: 'guest', send: async () => {} } });
  assert.equal(h.system.getPartyByLeader('leader').maxMembers, 2);
});

test('restored parties are capped at the global limit and smaller custom slots are preserved', async () => {
  const h = harness({ 'partyLimit.json': { limit: 2 } });
  h.cache.set('party:old', JSON.stringify({ leaderId: 'old', members: ['old'], maxMembers: 4 }));
  h.cache.set('party:small', JSON.stringify({ leaderId: 'small', members: ['small'], maxMembers: 1 }));
  await h.system.loadParties();
  assert.equal(h.system.getPartyByLeader('old').maxMembers, 2);
  assert.equal(JSON.parse(h.cache.get('party:old')).maxMembers, 2);
  assert.equal(h.system.getPartyByLeader('small').maxMembers, 1);
});

test('uses a consistent default, validates saved limits, and supports the legacy filename', () => {
  assert.equal(harness().limits.getGlobalPartyLimit(), 2);
  for (const limit of [0, -1, 1.5, '4', null]) {
    assert.equal(harness({ 'partyLimit.json': { limit } }).limits.getGlobalPartyLimit(), 2);
  }
  assert.equal(harness({ 'partylimit.json': { limit: 3 } }).limits.getGlobalPartyLimit(), 3);
  assert.equal(harness({ 'partyLimit.json': { limit: 2 }, 'partylimit.json': { limit: 4 } }).limits.getGlobalPartyLimit(), 2);
  const h = harness();
  for (const limit of [0, -1, 1.5, '4', null]) {
    assert.throws(() => h.limits.setGlobalPartyLimit(limit), /positive integer/);
  }
  assert.equal(h.files.size, 0);
});

test('a new module load reads the persisted canonical setting', async () => {
  const h = harness();
  await h.run('setlimit', { number: 3 });
  const restarted = harness(Object.fromEntries([...h.files].map(([name, value]) => [name, JSON.parse(value)])));
  assert.equal((await restarted.system.createParty('new')).maxMembers, 3);
});

test('slot changes respect the global limit and reject invalid or undersized values', async () => {
  const h = harness({ 'partyLimit.json': { limit: 2 } });
  await h.run('create');
  for (const number of [0, -1, 3, 1.5]) {
    assert.match((await h.run('slot', { number })).content, number === 3 ? /current global limit/ : /Slot count must be/);
    assert.equal(h.system.getPartyByLeader('leader').maxMembers, 2);
  }
  h.limits.setGlobalPartyLimit(3);
  assert.equal((await h.run('slot', { number: 3 })).content, 'Party slot count set to **3**.');
  const party = h.system.getPartyByLeader('leader');
  party.members.push('guest');
  assert.match((await h.run('slot', { number: 1 })).content, /current member count/);
});

test('only admins can change the limit; lowering it never removes existing members', async () => {
  const h = harness({ 'partyLimit.json': { limit: 4 } });
  await h.run('create');
  assert.match((await h.run('setlimit', { number: 2, admin: false })).content, /Only admins/);
  assert.equal(h.limits.getGlobalPartyLimit(), 4);
  const party = h.system.getPartyByLeader('leader');
  party.members.push('second', 'third');
  await h.run('setlimit', { number: 2 });
  assert.equal(party.members.length, 3);
  assert.equal(party.maxMembers, 2);
  assert.equal(await h.system.inviteToParty('leader', 'fourth'), false);
});

test('daily reset removes parties and invitations from memory, Redis and Mongo without changing party mode', async () => {
  const h = harness();
  const deleted = [];
  h.PartyModel.deleteOne = async query => { deleted.push(query.leaderId); };
  await h.system.createParty('first');
  await h.system.inviteToParty('first', 'guest');
  await h.system.createParty('second');
  h.cache.set('party:mode', 'true');
  assert.equal(await h.system.resetAllParties(), 2);
  assert.equal(h.system.listParties().length, 0);
  assert.equal(h.cache.has('party:first'), false);
  assert.equal(h.cache.has('party:second'), false);
  assert.equal(h.cache.get('party:mode'), 'true');
  assert.deepEqual(deleted, ['first', 'second']);
  assert.equal(await h.system.acceptInvite('guest', 'first'), false);
  await h.system.loadParties();
  assert.equal(h.system.listParties().length, 0);
  assert.equal(await h.system.resetAllParties(), 0);
});

for (const store of ['redis', 'mongo']) {
  test(`daily reset retries ${store} failures without deleting parties created after the reset began`, async () => {
    const h = harness();
    await h.system.createParty('first');
    await h.system.createParty('second');
    let fail = true;
    if (store === 'redis') {
      const del = h.redis.del;
      h.redis.del = async key => {
        if (fail && key === 'party:second') throw new Error('Redis unavailable');
        return del(key);
      };
    } else {
      h.PartyModel.deleteOne = async query => {
        if (fail && query.leaderId === 'second') throw new Error('Mongo unavailable');
      };
    }
    await assert.rejects(h.system.resetAllParties(), /unavailable/);
    assert.equal(h.system.getPartyByLeader('first'), undefined);
    assert.ok(h.system.getPartyByLeader('second'));
    await h.system.createParty('new');
    fail = false;
    assert.equal(await h.system.resetAllParties(), 1);
    assert.equal(h.system.getPartyByLeader('second'), undefined);
    assert.ok(h.system.getPartyByLeader('new'));
    assert.ok(h.cache.has('party:new'));
  });
}

test('daily reset skips a replacement party created before its snapshot entry is processed', async () => {
  const h = harness();
  await h.system.createParty('first');
  await h.system.createParty('second');
  h.PartyModel.deleteOne = async query => {
    if (query.leaderId === 'first') {
      await h.system.disbandParty('second');
      await h.system.createParty('second');
    }
  };
  assert.equal(await h.system.resetAllParties(), 1);
  assert.ok(h.system.getPartyByLeader('second'));
  assert.ok(h.cache.has('party:second'));
});

test('daily reset restores persistence if a party is replaced while deletion is awaited', async () => {
  const h = harness();
  await h.system.createParty('leader');
  let replace = true;
  h.PartyModel.deleteOne = async () => {
    if (replace) {
      replace = false;
      await h.system.disbandParty('leader');
      await h.system.createParty('leader');
      h.cache.delete('party:leader'); // Simulate the old deletion completing last.
    }
  };
  await h.system.resetAllParties();
  assert.ok(h.system.getPartyByLeader('leader'));
  assert.ok(h.cache.has('party:leader'));
});

test('pending invites cannot overfill a party, including after a limit reduction', async () => {
  const h = harness({ 'partyLimit.json': { limit: 3 } });
  const party = await h.system.createParty('leader');
  assert.equal(await h.system.inviteToParty('leader', 'first'), true);
  assert.equal(await h.system.inviteToParty('leader', 'second'), true);
  await h.run('setlimit', { number: 2 });
  assert.equal(await h.system.acceptInvite('first', 'leader'), true);
  assert.equal(await h.system.acceptInvite('second', 'leader'), false);
  assert.equal(party.members.length, 2);
  assert.equal(await h.system.inviteToParty('leader', 'third'), false);
});
