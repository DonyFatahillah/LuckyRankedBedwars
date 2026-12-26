const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const discord = require('discord.js');
const PlayerModel = require('../src/models/PlayerSchema');

function load(relative, mocks, env = {}) {
  const filename = path.join(__dirname, '..', relative);
  const context = {
    module: { exports: {} }, __dirname: path.dirname(filename), process: { env },
    console: { log() {}, error() {} },
    require(name) {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      throw new Error(`Unexpected dependency: ${name}`);
    }
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return context.module.exports;
}

const userId = '942069510423343105';
const uuid = '792675b4-7829-30d8-b81e-0e924c9e87b0';
const input = { discordId: userId, minecraftUsername: 'Molfordan', minecraftUuid: uuid };
const env = { VERIFIED_ROLE_ID: 'verified', PREMIUM_ROLE_ID: 'premium', PITS_ROLE_ID: 'pits' };

function harness({ existing = [], bot = false, missing = false, fail = null } = {}) {
  const docs = new Map(existing.map(data => [data.userId, new PlayerModel(data).toObject()]));
  const calls = { writes: [], queries: [], nicknames: [], roles: [], ranks: [], redis: [], published: [], fetches: [] };
  const member = { id: userId, user: { username: 'scioss.', bot }, roles: {
    cache: new Set(['pits']), add: async id => {
      if (fail === 'verified') throw new Error('Role hierarchy');
      calls.roles.push(id);
    }
  }, setNickname: async value => {
    if (fail === 'nickname') throw new Error('Cannot rename');
    calls.nicknames.push(value);
  } };
  const guild = { members: { fetch: async request => {
    calls.fetches.push(request);
    if (fail === 'member') throw new Error('Discord unavailable');
    if (missing) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
    return member;
  } } };
  const schema = {
    findOne(query) {
      calls.queries.push(query);
      return { lean: async () => [...docs.values()].find(data => data.userId !== query.userId.$ne &&
        query.$or.some(branch => Object.entries(branch).some(([field, rule]) =>
          new RegExp(rule.$regex, rule.$options).test(data[field] || '')))) || null };
    },
    findOneAndUpdate(query, update, options) {
      calls.writes.push({ query, update, options });
      return { lean: async () => {
        if (fail === 'mongo') throw new Error('Mongo unavailable');
        const existing = docs.get(query.userId);
        const data = existing ? { ...existing, ...update.$set }
          : new PlayerModel({ userId: query.userId, ...update.$setOnInsert, ...update.$set }).toObject();
        docs.set(query.userId, data);
        return data;
      } };
    }
  };
  class Player {
    constructor(member, data) { this.data = data; }
    getNickname(doubles) { return `[${doubles ? this.data.double_elo : this.data.elo}] ${this.data.ingameUsername}`; }
  }
  const service = load('src/utils/manualAccountRegistration.js', {
    'node:crypto': require('node:crypto'),
    '../models/PlayerSchema': schema, '../models/Player': Player,
    './redisClient': { redis: {
      set: async (...args) => { if (fail === 'redis') throw new Error('Redis unavailable'); calls.redis.push(args); },
      publish: async (...args) => { calls.published.push(args); }
    } },
    './EloRank': { updateRankRoles: async (member, elo) => { calls.ranks.push(elo); return fail !== 'rank'; } },
    './isInDoublesQueue': { isInDoublesQueue: async () => fail === 'doubles' }
  }, env);
  return { service, guild, member, docs, calls };
}

test('creates a complete PlayerStats document with the supplied identity and schema defaults', async () => {
  const h = harness();
  const { data, warnings } = await h.service.registerMemberAccount(h.guild, input);
  assert.equal(data.userId, userId);
  assert.equal(data.discordUsername, 'scioss.');
  assert.equal(data.ingameUsername, 'Molfordan');
  assert.equal(data.minecraftUuid, uuid);
  assert.equal(data.elo, 0);
  assert.equal(data.isPremium, true);
  assert.deepEqual(data.premium, { premium: false, pugs: false, pits: true, pups: false });
  assert.equal(data.prefix, true);
  assert.equal(data.displayUsername, null);
  assert.equal(data.linkCode, null);
  assert.equal(data.linkExpiry, null);
  assert.ok(data._id);
  assert.ok(data.lastIgnUpdate > 0);
  for (const field of ['wins', 'losses', 'kills', 'deaths', 'diamonds', 'emeralds', 'iron', 'gold',
    'winstreak', 'mvps', 'bedsBroken', 'lastPlayedAt', 'double_elo', 'double_wins', 'double_losses',
    'double_kills', 'double_deaths', 'double_diamonds', 'double_emeralds', 'double_iron', 'double_gold',
    'double_winstreaks', 'double_mvps', 'double_bedsbroken']) assert.equal(data[field], 0, field);
  assert.equal(data.recentlyPlayed.length, 0);
  assert.equal(warnings.length, 0);
  assert.equal(h.calls.writes[0].options.upsert, true);
  assert.equal(h.calls.writes[0].options.setDefaultsOnInsert, true);
  assert.equal(h.calls.writes[0].options.runValidators, true);
  assert.deepEqual({ ...h.calls.fetches[0] }, { user: userId, force: true });
  assert.deepEqual(h.calls.roles, ['verified']);
  assert.deepEqual(h.calls.nicknames, ['[0] Molfordan']);
  assert.deepEqual(h.calls.ranks, [0]);
  assert.equal(h.calls.redis[0][0], `elo:${userId}`);
  assert.equal(h.calls.redis[0][1], 0);
  assert.equal(JSON.parse(h.calls.redis[1][1]).minecraftUuid, uuid);
  assert.equal(h.calls.published[0][0], 'data.cache');
});

test('repairs are idempotent and preserve stats, premium, prefix, and display names', async () => {
  const existing = { userId, elo: 947, wins: 72, kills: 99, double_elo: 456, double_mvps: 11,
    displayUsername: 'AdminAbuse', prefix: false, isPremium: false,
    premium: { premium: false, pugs: false, pits: false, pups: false },
    ingameUsername: 'OldName', minecraftUuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', linkCode: '123456', linkExpiry: new Date() };
  const h = harness({ existing: [existing] });
  const id = String(h.docs.get(userId)._id);
  await h.service.registerMemberAccount(h.guild, input);
  const { data } = await h.service.registerMemberAccount(h.guild, input);
  for (const field of ['elo', 'wins', 'kills', 'double_elo', 'double_mvps', 'displayUsername', 'prefix', 'isPremium']) {
    assert.equal(data[field], existing[field], field);
  }
  assert.deepEqual(data.premium, existing.premium);
  assert.equal(String(data._id), id);
  assert.equal(data.ingameUsername, 'Molfordan');
  assert.equal(data.linkCode, null);
  assert.equal(data.linkExpiry, null);
  assert.equal(h.docs.size, 1);
  assert.deepEqual(h.calls.ranks, [947, 947]);
  assert.equal(h.calls.writes[0].update.$set.elo, undefined);
});

for (const minecraftUuid of [undefined, null, '', '   ']) {
  test(`blank UUID generates and persists the Minecraft offline identity: ${JSON.stringify(minecraftUuid)}`, async () => {
    const h = harness();
    const { data } = await h.service.registerMemberAccount(h.guild, { ...input, minecraftUuid });
    assert.equal(data.minecraftUuid, uuid);
    assert.equal(data.ingameUsername, 'Molfordan');
    assert.equal(data.elo, 0);
    assert.equal(JSON.parse(h.calls.redis[1][1]).minecraftUuid, uuid);
  });
}

test('offline UUID matches known Java-compatible values and depends on username case', () => {
  const h = harness();
  assert.equal(h.service.validateAccountInput({ ...input, minecraftUsername: 'Notch', minecraftUuid: '' }).minecraftUuid,
    'b50ad385-829d-3141-a216-7e7d7539ba7f');
  assert.equal(h.service.validateAccountInput({ ...input, minecraftUsername: 'notch', minecraftUuid: '' }).minecraftUuid,
    '42653081-a90e-3475-b3d6-3550cdb43f8e');
});

test('blank UUID on repair replaces the old UUID without resetting stats', async () => {
  const h = harness({ existing: [{ userId, elo: 947, wins: 72, minecraftUuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }] });
  const { data } = await h.service.registerMemberAccount(h.guild, { ...input, minecraftUuid: '' });
  assert.equal(data.minecraftUuid, uuid);
  assert.equal(data.elo, 947);
  assert.equal(data.wins, 72);
});

test('generated offline UUID is checked for conflicting account links', async () => {
  const h = harness({ existing: [{ userId: '111111111111111111', minecraftUuid: uuid }] });
  await assert.rejects(h.service.registerMemberAccount(h.guild, { ...input, minecraftUuid: '' }), /already linked/);
  assert.equal(h.calls.writes.length, 0);
});

test('normalizes UUID formats without changing Minecraft username capitalization', () => {
  const h = harness();
  const parsed = h.service.validateAccountInput({ ...input, minecraftUsername: ' CaSe_Name ', minecraftUuid: uuid.replace(/-/g, '').toUpperCase() });
  assert.equal(parsed.ingameUsername, 'CaSe_Name');
  assert.equal(parsed.minecraftUuid, uuid);
});

for (const bad of [
  { discordId: '<@942069510423343105>' }, { discordId: 'not-an-id' }, { discordId: '1' },
  { minecraftUsername: 'ab' }, { minecraftUsername: 'a'.repeat(17) }, { minecraftUsername: 'bad.name' },
  { minecraftUsername: '.*' }, { minecraftUuid: 'bad-uuid' }, { minecraftUuid: 'z'.repeat(32) },
  { minecraftUuid: '792675b47829-30d8-b81e-0e924c9e87b0' }
]) {
  test(`invalid input is rejected before any lookup or write: ${JSON.stringify(bad)}`, async () => {
    const h = harness();
    await assert.rejects(h.service.registerMemberAccount(h.guild, { ...input, ...bad }), h.service.AccountRegistrationError);
    assert.equal(h.calls.fetches.length, 0);
    assert.equal(h.calls.writes.length, 0);
  });
}

for (const other of [
  { ingameUsername: 'molfordan' }, { minecraftUuid: uuid }, { minecraftUuid: uuid.replace(/-/g, '').toUpperCase() }
]) {
  test(`rejects another Discord account with matching Minecraft identity: ${JSON.stringify(other)}`, async () => {
    const h = harness({ existing: [{ userId: '111111111111111111', ...other }] });
    await assert.rejects(h.service.registerMemberAccount(h.guild, input), /already linked/);
    assert.equal(h.calls.writes.length, 0);
    assert.equal(h.calls.redis.length, 0);
    assert.equal(h.calls.roles.length, 0);
  });
}

for (const options of [{ bot: true }, { missing: true }, { fail: 'member' }]) {
  test(`requires a human guild member, but no presence/online status: ${JSON.stringify(options)}`, async () => {
    const h = harness(options);
    await assert.rejects(h.service.registerMemberAccount(h.guild, input));
    assert.equal(h.calls.writes.length, 0);
  });
}

test('Mongo errors do not trigger cache, role, or nickname updates', async () => {
  const h = harness({ fail: 'mongo' });
  await assert.rejects(h.service.registerMemberAccount(h.guild, input), /Mongo unavailable/);
  assert.equal(h.calls.redis.length, 0);
  assert.equal(h.calls.roles.length, 0);
  assert.equal(h.calls.nicknames.length, 0);
});

for (const fail of ['redis', 'verified', 'nickname', 'rank']) {
  test(`reports ${fail} sync failures after saving; remaining sync steps continue`, async () => {
    const h = harness({ fail });
    const { warnings } = await h.service.registerMemberAccount(h.guild, input);
    assert.equal(warnings.length, 1);
    assert.equal(h.docs.get(userId).minecraftUuid, uuid);
    assert.equal(h.calls.ranks.length, 1);
  });
}

test('nickname sync uses doubles Elo when the member is in a doubles channel', async () => {
  const h = harness({ fail: 'doubles', existing: [{ userId, elo: 800, double_elo: 350 }] });
  await h.service.registerMemberAccount(h.guild, input);
  assert.deepEqual(h.calls.nicknames, ['[350] Molfordan']);
});

test('serialized submissions see preceding identity writes; a failed request does not block the next', async () => {
  const h = harness();
  await assert.rejects(h.service.registerMemberAccount(h.guild, { ...input, minecraftUuid: 'invalid' }));
  const results = await Promise.allSettled([
    h.service.registerMemberAccount(h.guild, input),
    h.service.registerMemberAccount(h.guild, { ...input, discordId: '111111111111111111' })
  ]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal(h.calls.writes.length, 1);
});

function panelHarness({ pages = [[]], channelExists = true, fail = null, warnings = [] } = {}) {
  const calls = { sent: [], fetches: [], replies: [], edits: [], panelEdits: [], modals: [], registrations: [], audits: [] };
  const service = {
    AccountRegistrationError: class AccountRegistrationError extends Error {},
    registerMemberAccount: async (guild, data) => {
      calls.registrations.push(data);
      if (fail === 'validation') throw new service.AccountRegistrationError('Identity conflict');
      if (fail === 'register') throw new Error('Mongo offline');
      return { data: { userId, ingameUsername: 'Molfordan', minecraftUuid: uuid }, warnings };
    }
  };
  const panel = load('src/utils/manualAccountPanel.js', {
    'discord.js': discord, './manualAccountRegistration': service
  }, { STAFF_CMD_LOGS_CHANNEL_ID: 'audit' });
  let page = 0;
  const channel = { guild: {}, isTextBased: () => true, messages: { fetch: async options => {
    calls.fetches.push(options);
    if (fail === 'history') throw new Error('Missing history access');
    return new discord.Collection((pages[page++] || []).map(message => [message.id, {
      ...message, edit: async payload => { calls.panelEdits.push(payload); }
    }]));
  } }, send: async payload => { calls.sent.push(payload); return payload; } };
  const client = { user: { id: 'bot' }, channels: { fetch: async id => {
    assert.equal(id, panel.CHANNEL_ID);
    if (fail === 'missing') throw Object.assign(new Error('Unknown Channel'), { code: 10003 });
    return channelExists ? channel : null;
  } } };
  function interaction({ type = 'button', admin = true, freshAdmin = true, guild = true, channelId = panel.CHANNEL_ID, author = 'bot', customId } = {}) {
    const result = {
      client, channelId, user: { id: 'admin' }, customId: customId || (type === 'button' ? panel.BUTTON_ID : panel.MODAL_ID),
      inGuild: () => guild, isButton: () => type === 'button', isModalSubmit: () => type === 'modal',
      memberPermissions: { has: () => admin },
      guild: {
        members: { fetch: async () => ({ permissions: { has: () => freshAdmin } }) },
        channels: { fetch: async () => ({ isTextBased: () => true, send: async payload => {
          if (fail === 'audit') throw new Error('Missing audit permission');
          calls.audits.push(payload);
        } }) }
      },
      message: { author: { id: author } },
      fields: { getTextInputValue: name => input[name] },
      showModal: async modal => { calls.modals.push(modal); },
      deferReply: async payload => { assert.deepEqual(Array.from(payload.flags), [64]); result.deferred = true; },
      reply: async payload => { calls.replies.push(payload); },
      editReply: async payload => { calls.edits.push(payload); }
    };
    return result;
  }
  return { panel, client, channel, calls, interaction };
}

const message = (id, author = 'someone', customId) => ({ id, author: { id: author },
  components: customId ? [{ components: [{ customId }] }] : [] });

test('startup posts an actionable embed when no registration panel exists', async () => {
  const h = panelHarness();
  await h.panel.ensureManualAccountPanel(h.client);
  assert.equal(h.calls.sent.length, 1);
  const payload = h.calls.sent[0];
  assert.match(payload.embeds[0].toJSON().description, /case-sensitive/);
  assert.equal(payload.components[0].toJSON().components[0].custom_id, h.panel.BUTTON_ID);
});

test('startup reuses this bot panel even when it is older than the latest 100 messages', async () => {
  const h = panelHarness({ pages: [Array.from({ length: 100 }, (_, i) => message(String(1000 - i))),
    [message('800', 'bot', 'manual-account:open')]] });
  await h.panel.ensureManualAccountPanel(h.client);
  assert.equal(h.calls.sent.length, 0);
  assert.equal(h.calls.fetches.length, 2);
  assert.equal(h.calls.fetches[1].before, '901');
  assert.equal(h.calls.panelEdits.length, 1);
  assert.match(h.calls.panelEdits[0].embeds[0].toJSON().description, /UUID \(optional\)/);
});

test('another bot panel or unrelated own message does not suppress registration setup', async () => {
  const h = panelHarness({ pages: [[message('1', 'otherbot', 'manual-account:open'), message('2', 'bot')]] });
  await h.panel.ensureManualAccountPanel(h.client);
  assert.equal(h.calls.sent.length, 1);
});

for (const options of [{ channelExists: false }, { fail: 'missing' }, { fail: 'history' }]) {
  test(`missing channel/history access never crashes startup: ${JSON.stringify(options)}`, async () => {
    const h = panelHarness(options);
    await h.panel.ensureManualAccountPanel(h.client);
    assert.equal(h.calls.sent.length, 0);
  });
}

test('admin button opens a three-field modal with optional UUID and required Discord ID/name', async () => {
  const h = panelHarness();
  await h.panel.handleManualAccountInteraction(h.interaction());
  const modal = h.calls.modals[0].toJSON();
  assert.equal(modal.custom_id, h.panel.MODAL_ID);
  assert.deepEqual(modal.components.map(row => row.components[0].custom_id), ['discordId', 'minecraftUsername', 'minecraftUuid']);
  assert.deepEqual(modal.components.map(row => row.components[0].required), [true, true, false]);
  assert.match(modal.components[2].components[0].placeholder, /offline UUID/);
  assert.equal(h.calls.registrations.length, 0);
});

for (const type of ['button', 'modal']) {
  for (const options of [{ admin: false }, { freshAdmin: false }, { guild: false }, { channelId: 'another-channel' }]) {
    test(`rejects ${type} requests outside the authorized scope: ${JSON.stringify(options)}`, async () => {
      const h = panelHarness();
      await h.panel.handleManualAccountInteraction(h.interaction({ type, ...options }));
      assert.equal(h.calls.registrations.length, 0);
      assert.equal(h.calls.modals.length, 0);
      assert.match(h.calls.replies[0].content, /^(Only server administrators|Administrator permission is required)/);
      assert.deepEqual(Array.from(h.calls.replies[0].flags), [64]);
    });
  }
}

test('ignores unrelated components and rejects buttons not authored by this bot', async () => {
  const h = panelHarness();
  await h.panel.handleManualAccountInteraction(h.interaction({ customId: 'another-feature' }));
  assert.equal(h.calls.replies.length, 0);
  await h.panel.handleManualAccountInteraction(h.interaction({ author: 'another-bot' }));
  assert.equal(h.calls.modals.length, 0);
  assert.match(h.calls.replies[0].content, /Use the panel posted by this bot/);
});

test('modal submission registers the supplied identity and returns an ephemeral result with a staff audit', async () => {
  const h = panelHarness();
  await h.panel.handleManualAccountInteraction(h.interaction({ type: 'modal' }));
  assert.deepEqual({ ...h.calls.registrations[0] }, input);
  assert.match(h.calls.edits[0].content, /Account saved/);
  assert.equal(h.calls.audits.length, 1);
  const audit = h.calls.audits[0].embeds[0].toJSON();
  assert.ok(audit.fields.some(field => field.value === userId));
  assert.ok(audit.fields.some(field => field.value === uuid));
});

test('partial sync failure is explicitly reported as saved, not a database failure', async () => {
  const h = panelHarness({ warnings: ['Nickname sync'] });
  await h.panel.handleManualAccountInteraction(h.interaction({ type: 'modal' }));
  assert.match(h.calls.edits[0].content, /Saved to MongoDB.*Nickname sync/);
});

for (const fail of ['register', 'validation', 'audit']) {
  test(`contains ${fail} failures and replies safely`, async () => {
    const h = panelHarness({ fail });
    await h.panel.handleManualAccountInteraction(h.interaction({ type: 'modal' }));
    assert.equal(h.calls.edits.length, 1);
    assert.match(h.calls.edits[0].content, fail === 'audit' ? /Account saved/ : fail === 'validation' ? /Identity conflict/ : /Could not complete/);
  });
}
