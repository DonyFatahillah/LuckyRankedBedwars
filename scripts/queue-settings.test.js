const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const discord = require('discord.js');

function load(relative, mocks = {}, env = {}) {
  const filename = path.join(__dirname, '..', relative);
  const context = {
    module: { exports: {} }, __dirname: path.dirname(filename), process: { env },
    console: { log() {}, error() {} },
    require(name) {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (name === 'path') return path;
      if (name === 'discord.js') return discord;
      if (name === 'dotenv') return { config() {} };
      throw new Error(`Unexpected dependency ${name}`);
    }
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return context.module.exports;
}

function harness({ saved = null, failWrite = false, failRename = false } = {}) {
  const files = new Map();
  if (saved !== null) files.set('queueSettings.json', typeof saved === 'string' ? saved : JSON.stringify(saved));
  const persistence = load('src/utils/queueSettings.js', { fs: {
    existsSync: file => files.has(path.basename(file)),
    readFileSync: file => files.get(path.basename(file)),
    mkdirSync() {},
    writeFileSync: (file, data) => {
      if (failWrite) throw new Error('Disk full');
      files.set(path.basename(file), data);
    },
    renameSync: (from, to) => {
      if (failRename) throw new Error('Access denied');
      files.set(path.basename(to), files.get(path.basename(from)));
      files.delete(path.basename(from));
    }
  } });
  const env = {
    QUEUE_ALL_RANK_4V4_ID: 'vc-4v4',
    QUEUE_ALL_RANK_3V3_ID: 'vc-3v3',
    QUEUE_2V2_UR_SIDE_VOICE_ID: 'vc-ur'
  };
  const queues = load('src/config/eloQueues.js', { '../utils/queueSettings': persistence }, env);
  let logs = 0;
  const command = load('src/commands/admin/settings.js', {
    '../../config/eloQueues': queues,
    '../../utils/queueSettings': persistence,
    '../../utils/staffLogger': { logStaffCommand: async () => { logs++; } }
  });
  async function run({ admin = true, inGuild = true, name = '4v4_ALL', changes = {}, available = true } = {}) {
    let reply;
    const interaction = {
      inGuild: () => inGuild,
      memberPermissions: { has: () => admin },
      user: { id: 'admin' },
      guild: { channels: { fetch: async () => available ? { isVoiceBased: () => true } : null } },
      options: { getString: () => name, getBoolean: field => changes[field] ?? null },
      deferReply: async payload => { assert.deepEqual(Array.from(payload.flags), [64]); },
      reply: async payload => { reply = payload; },
      editReply: async payload => { reply = payload; }
    };
    await command.execute(interaction);
    return reply;
  }
  return { queues, persistence, command, files, run, logs: () => logs };
}

test('every queue has a unique queueName and settings is admin-only with optional booleans', () => {
  const h = harness();
  assert.equal(new Set(h.queues.map(queue => queue.queueName)).size, h.queues.length);
  assert.ok(h.queues.every(queue => typeof queue.queueName === 'string' && queue.queueName.length > 0));
  const data = h.command.data.toJSON();
  assert.equal(data.name, 'settings');
  assert.equal(data.dm_permission, false);
  assert.equal(data.default_member_permissions, String(discord.PermissionFlagsBits.Administrator));
  assert.equal(data.options[0].autocomplete, true);
  assert.equal(data.options[0].required, true);
  assert.deepEqual(data.options.slice(1).map(option => option.name), ['isallowedwithparty', 'isplayerpicking', 'isarenapicking']);
  assert.ok(data.options.slice(1).every(option => option.type === 5 && option.required === false));
});

test('autocomplete lists configured queues by name and filters case-insensitively', async () => {
  const h = harness();
  let choices;
  const interaction = {
    inGuild: () => true, memberPermissions: { has: () => true },
    options: { getFocused: () => '' }, respond: async value => { choices = value; }
  };
  await h.command.autocomplete(interaction);
  assert.deepEqual(Array.from(choices, choice => choice.name), ['4v4_ALL', '3v3_ALL', '2v2_UR_SIDE']);
  interaction.options.getFocused = () => 'UR';
  await h.command.autocomplete(interaction);
  assert.deepEqual(Array.from(choices, choice => choice.value), ['2v2_UR_SIDE']);
  interaction.memberPermissions.has = () => false;
  await h.command.autocomplete(interaction);
  assert.equal(choices.length, 0);
});

test('omitting settings shows current values without writing', async () => {
  const h = harness();
  const reply = await h.run();
  assert.match(reply.content, /Current queue settings/);
  assert.match(reply.embeds[0].toJSON().description, /isAllowedWithParty:\*\* `true`/);
  assert.equal(h.files.size, 0);
  assert.equal(h.logs(), 0);
});

test('false is applied immediately to the shared config and persists by voice channel ID', async () => {
  const h = harness();
  const queue = h.queues.find(queue => queue.queueName === '4v4_ALL');
  const reply = await h.run({ name: '4V4_all', changes: { isallowedwithparty: false, isplayerpicking: false } });
  assert.match(reply.content, /saved and applied/);
  assert.equal(queue.isAllowedWithParty, false);
  assert.equal(h.queues.isPlayerPicking('vc-4v4'), false);
  assert.equal(h.queues.isArenaPicking('vc-4v4'), true, 'omitted values remain unchanged');
  const saved = JSON.parse(h.files.get('queueSettings.json'));
  assert.deepEqual(saved, { 'vc-4v4': { isAllowedWithParty: false, isPlayerPicking: false } });
  assert.equal(h.logs(), 1);
  assert.equal(h.files.has('queueSettings.json.tmp'), false);
  const restarted = harness({ saved });
  assert.equal(restarted.queues.find(queue => queue.queueName === '4v4_ALL').isAllowedWithParty, false);
  assert.equal(restarted.queues.isPlayerPicking('vc-4v4'), false);
});

test('multiple updates preserve other queues and prior settings', async () => {
  const h = harness();
  await h.run({ changes: { isallowedwithparty: false } });
  await h.run({ name: '3v3_ALL', changes: { isarenapicking: false } });
  await h.run({ changes: { isplayerpicking: false } });
  assert.deepEqual(JSON.parse(h.files.get('queueSettings.json')), {
    'vc-4v4': { isAllowedWithParty: false, isPlayerPicking: false },
    'vc-3v3': { isArenaPicking: false }
  });
});

for (const options of [{ admin: false }, { inGuild: false }, { name: 'unknown' }, { name: '3v3_0-600' }, { available: false }]) {
  test(`rejects unauthorized or unavailable settings requests: ${JSON.stringify(options)}`, async () => {
    const h = harness();
    const reply = await h.run({ ...options, changes: { isallowedwithparty: false } });
    assert.match(reply.content, /❌/);
    assert.equal(h.files.size, 0);
    assert.equal(h.queues.find(queue => queue.queueName === '4v4_ALL').isAllowedWithParty, true);
  });
}

for (const options of [{ failWrite: true }, { failRename: true }, { saved: 'invalid-json' }]) {
  test(`persistence failure leaves live settings unchanged: ${JSON.stringify(options)}`, async () => {
    const h = harness(options);
    const before = h.files.get('queueSettings.json');
    const reply = await h.run({ changes: { isallowedwithparty: false } });
    assert.match(reply.content, /No live settings were changed/);
    assert.equal(h.queues.find(queue => queue.queueName === '4v4_ALL').isAllowedWithParty, true);
    assert.equal(h.files.get('queueSettings.json'), before);
  });
}

test('only boolean allowlisted overrides load and unsupported updates are rejected', () => {
  const h = harness({ saved: { 'vc-4v4': {
    isAllowedWithParty: false, isPlayerPicking: 'false', minElo: 9000, voiceChannelId: 'other'
  } } });
  const queue = h.queues.find(queue => queue.queueName === '4v4_ALL');
  assert.equal(queue.isAllowedWithParty, false);
  assert.equal(queue.isPlayerPicking, true);
  assert.equal(queue.minElo, 0);
  assert.equal(queue.voiceChannelId, 'vc-4v4');
  for (const changes of [{ minElo: 10 }, { isAllowedWithParty: 'false' }, {}]) {
    assert.throws(() => h.persistence.updateQueueSettings(queue, changes), /supported boolean/);
  }
});
