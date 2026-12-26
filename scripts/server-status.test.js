const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

async function setup({ env = { BOT_STATUS_CHANNEL_ID: 'bot-status', STATUS_CHANNEL_ID: 'other-status' }, sendable = true } = {}) {
  const subscriptions = [], fetched = [], sent = [], warnings = [], errors = [];
  class FakeRedis extends EventEmitter {
    async subscribe(...channels) { subscriptions.push(...channels); }
  }
  const filename = path.join(__dirname, '../src/utils/redisClient.js');
  const mocks = { ioredis: FakeRedis, path, dotenv: { config() {} } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, __dirname: path.dirname(filename), process: { env },
    console: { log() {}, warn: (...args) => warnings.push(args), error: (...args) => errors.push(args) },
    require: name => mocks[name]
  }, { filename });
  const { setupResultListener, redisSub } = module.exports;
  await setupResultListener({ channels: { fetch: async id => {
    fetched.push(id);
    return { isSendable: () => sendable, send: async text => sent.push(text) };
  } } });
  return { receive: redisSub.listeners('message')[0], subscriptions, fetched, sent, warnings, errors };
}

test('Redis server.status forwards exact online and offline messages to BOT_STATUS_CHANNEL_ID', async () => {
  const { receive, subscriptions, fetched, sent, errors } = await setup();
  assert.ok(subscriptions.includes('server.status'));
  for (const status of ['online', 'offline']) {
    await receive('server.status', JSON.stringify({ server_status: status }));
  }
  assert.deepEqual(fetched, ['bot-status', 'bot-status']);
  assert.deepEqual(sent, ['Ranked Bedwars Game is online!', 'Ranked Bedwars Game is offline!']);
  assert.deepEqual(errors, []);
});

test('ignores unsupported status payloads, malformed JSON, and unrelated channels', async () => {
  const { receive, fetched, sent, errors } = await setup();
  for (const message of ['{}', 'null', '{"server_status":"starting"}', 'not JSON']) {
    await receive('server.status', message);
  }
  await receive('unrelated', '{"server_status":"online"}');
  assert.deepEqual(fetched, []);
  assert.deepEqual(sent, []);
  assert.equal(errors.length, 1);
});

test('does not send if the status channel is missing from configuration or cannot receive messages', async () => {
  for (const options of [{ env: { STATUS_CHANNEL_ID: 'other-status' } }, { sendable: false }]) {
    const { receive, fetched, sent, warnings, errors } = await setup(options);
    await receive('server.status', '{"server_status":"online"}');
    assert.deepEqual(fetched, options.env ? [] : ['bot-status']);
    assert.deepEqual(sent, []);
    assert.equal(warnings.length, 1);
    assert.deepEqual(errors, []);
  }
});
