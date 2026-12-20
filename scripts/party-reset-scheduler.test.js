const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const at = value => Date.parse(value);
const previousSlot = at('2026-12-19T20:00:00Z');
const resetSlot = at('2026-12-20T20:00:00Z'); // December 21, 03:00 Jakarta
const defaults = { enabled: true, time: '03:00', lastProcessedSlot: previousSlot };

function harness({ saved, files = new Map(), reset = async () => 2, now = resetSlot } = {}) {
  if (saved !== undefined) files.set('partyResetSettings.json', typeof saved === 'string' ? saved : JSON.stringify(saved));
  const calls = { resets: 0, errors: [], intervals: [], logs: [], failWrite: false, failRename: false };
  const filename = path.join(__dirname, '../src/utils/partyResetScheduler.js');
  const mocks = {
    path,
    fs: {
      existsSync: file => files.has(path.basename(file)),
      readFileSync: file => files.get(path.basename(file)),
      mkdirSync() {},
      writeFileSync(file, data) {
        if (calls.failWrite) throw new Error('Disk full');
        files.set(path.basename(file), data);
      },
      renameSync(from, to) {
        if (calls.failRename) throw new Error('Access denied');
        files.set(path.basename(to), files.get(path.basename(from)));
        files.delete(path.basename(from));
      }
    },
    './partySystem': { resetAllParties: async () => { calls.resets++; return reset(); } }
  };
  const context = {
    module: { exports: {} }, __dirname: path.dirname(filename), Date: { now: () => now },
    console: { log: (...args) => calls.logs.push(args), error: (...args) => calls.errors.push(args) },
    setInterval: (callback, ms) => { calls.intervals.push({ callback, ms }); return calls.intervals.length; },
    require(name) {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      throw new Error(`Unexpected dependency ${name}`);
    }
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return { scheduler: context.module.exports, calls, files,
    saved: () => JSON.parse(files.get('partyResetSettings.json')) };
}

test('defaults to enabled 03:00 Jakarta; first check establishes a baseline without a reset', async () => {
  const h = harness();
  const settings = h.scheduler.getPartyResetSettings();
  assert.equal(settings.enabled, true);
  assert.equal(settings.time, '03:00');
  assert.equal(settings.timezone, 'Asia/Jakarta (GMT+7)');
  await h.scheduler.checkPartyReset(resetSlot - 1);
  assert.deepEqual(h.saved(), defaults);
  await h.scheduler.checkPartyReset(resetSlot);
  assert.equal(h.calls.resets, 1);
  assert.equal(h.saved().lastProcessedSlot, resetSlot);
  assert.equal(h.files.has('partyResetSettings.json.tmp'), false);
});

test('03:00 Jakarta is 20:00 UTC on the previous day, resetting only once per day', async () => {
  const h = harness({ saved: defaults });
  await h.scheduler.checkPartyReset(resetSlot - 1);
  assert.equal(h.calls.resets, 0);
  await h.scheduler.checkPartyReset(resetSlot);
  await h.scheduler.checkPartyReset(resetSlot + 30000);
  await h.scheduler.checkPartyReset(resetSlot + 86399999);
  assert.equal(h.calls.resets, 1);
  await h.scheduler.checkPartyReset(resetSlot + 86400000);
  assert.equal(h.calls.resets, 2);
});

for (const [time, utc] of [
  ['00:00', '2027-01-01T17:00:00Z'],
  ['23:59', '2027-01-01T16:59:00Z'],
  ['04:30', '2026-12-20T21:30:00Z']
]) {
  test(`custom Jakarta time ${time} handles UTC date boundaries`, async () => {
    const slot = at(utc);
    const h = harness({ saved: { ...defaults, time, lastProcessedSlot: slot - 86400000 } });
    await h.scheduler.checkPartyReset(slot - 1);
    assert.equal(h.calls.resets, 0);
    await h.scheduler.checkPartyReset(slot);
    assert.equal(h.calls.resets, 1);
    assert.equal(h.saved().lastProcessedSlot, slot);
  });
}

test('restart catches up once for missed days and does not repeat a completed slot', async () => {
  const h = harness({ saved: { ...defaults, lastProcessedSlot: resetSlot - 5 * 86400000 } });
  await h.scheduler.checkPartyReset(resetSlot + 60000);
  assert.equal(h.calls.resets, 1);
  const restarted = harness({ files: h.files });
  await restarted.scheduler.checkPartyReset(resetSlot + 120000);
  assert.equal(restarted.calls.resets, 0);
});

test('disabled schedules survive restart; enabling waits until the next occurrence', async () => {
  const h = harness({ saved: { ...defaults, enabled: false } });
  await h.scheduler.checkPartyReset(resetSlot);
  assert.equal(h.calls.resets, 0);
  h.scheduler.updatePartyResetSettings({ enabled: true }, resetSlot + 60000);
  const restarted = harness({ files: h.files });
  await restarted.scheduler.checkPartyReset(resetSlot + 120000);
  assert.equal(restarted.calls.resets, 0);
  await restarted.scheduler.checkPartyReset(resetSlot + 86400000);
  assert.equal(restarted.calls.resets, 1);
});

test('changing a schedule is immediate but not retroactive, and persists', async () => {
  const h = harness({ saved: defaults });
  const now = at('2026-12-20T21:00:00Z'); // 04:00 Jakarta
  h.scheduler.updatePartyResetSettings({ time: '02:00' }, now);
  assert.equal(h.saved().lastProcessedSlot, at('2026-12-20T19:00:00Z'));
  await h.scheduler.checkPartyReset(now);
  assert.equal(h.calls.resets, 0);
  const restarted = harness({ files: h.files });
  assert.equal(restarted.scheduler.getPartyResetSettings().time, '02:00');
  await restarted.scheduler.checkPartyReset(at('2026-12-21T19:00:00Z'));
  assert.equal(restarted.calls.resets, 1);
});

test('unchanged settings do not skip an overdue reset', async () => {
  const h = harness({ saved: defaults });
  h.scheduler.updatePartyResetSettings({ enabled: true, time: '03:00' }, resetSlot);
  await h.scheduler.checkPartyReset(resetSlot);
  assert.equal(h.calls.resets, 1);
});

for (const changes of [{}, { time: '3:00' }, { time: '24:00' }, { time: '03:60' },
  { time: '03:00\n' }, { time: 300 }, { enabled: 'false' }, { timezone: 'UTC' }]) {
  test(`invalid settings are rejected without mutation: ${JSON.stringify(changes)}`, () => {
    const h = harness({ saved: defaults });
    assert.throws(() => h.scheduler.updatePartyResetSettings(changes), /HH:mm/);
    assert.deepEqual(h.saved(), defaults);
  });
}

for (const saved of ['invalid-json', 'null', '[]', { ...defaults, enabled: 'true' },
  { ...defaults, time: '25:00' }, { ...defaults, lastProcessedSlot: 'yesterday' }]) {
  test(`malformed files fail closed: ${JSON.stringify(saved)}`, async () => {
    const h = harness({ saved });
    assert.throws(() => h.scheduler.getPartyResetSettings());
    await h.scheduler.checkPartyReset(resetSlot);
    assert.equal(h.calls.resets, 0);
    assert.equal(h.calls.errors.length, 1);
  });
}

for (const fail of ['failWrite', 'failRename']) {
  test(`failed admin save leaves live/persisted settings unchanged: ${fail}`, () => {
    const h = harness({ saved: defaults });
    h.calls[fail] = true;
    assert.throws(() => h.scheduler.updatePartyResetSettings({ time: '05:00' }, resetSlot));
    assert.equal(h.scheduler.getPartyResetSettings().time, '03:00');
    assert.deepEqual(h.saved(), defaults);
  });
}

test('failed reset is logged and retried without advancing the checkpoint', async () => {
  let fail = true;
  const h = harness({ saved: defaults, reset: async () => {
    if (fail) throw new Error('Redis unavailable');
    return 1;
  } });
  await h.scheduler.checkPartyReset(resetSlot);
  assert.equal(h.calls.errors.length, 1);
  assert.deepEqual(h.saved(), defaults);
  fail = false;
  await h.scheduler.checkPartyReset(resetSlot + 30000);
  assert.equal(h.calls.resets, 2);
  assert.equal(h.saved().lastProcessedSlot, resetSlot);
});

test('checkpoint write failures retry persistence, not party deletion', async () => {
  const h = harness({ saved: defaults });
  h.calls.failRename = true;
  await h.scheduler.checkPartyReset(resetSlot);
  await h.scheduler.checkPartyReset(resetSlot + 30000);
  assert.equal(h.calls.resets, 1);
  assert.deepEqual(h.saved(), defaults);
  h.calls.failRename = false;
  await h.scheduler.checkPartyReset(resetSlot + 60000);
  assert.equal(h.calls.resets, 1);
  assert.equal(h.saved().lastProcessedSlot, resetSlot);
});

test('slow resets cannot overlap and concurrent admin updates are preserved', async () => {
  let finish;
  const h = harness({ saved: defaults, reset: () => new Promise(resolve => { finish = resolve; }) });
  const running = h.scheduler.checkPartyReset(resetSlot);
  await h.scheduler.checkPartyReset(resetSlot + 30000);
  assert.equal(h.calls.resets, 1);
  h.scheduler.updatePartyResetSettings({ enabled: false, time: '05:00' }, resetSlot);
  finish(2);
  await running;
  assert.equal(h.saved().enabled, false);
  assert.equal(h.saved().time, '05:00');
  await h.scheduler.checkPartyReset(resetSlot + 60000);
  assert.equal(h.calls.resets, 1);
});

test('unchanged admin updates during reset do not cause a second deletion', async () => {
  let finish;
  const h = harness({ saved: defaults, reset: () => new Promise(resolve => { finish = resolve; }) });
  const running = h.scheduler.checkPartyReset(resetSlot);
  h.scheduler.updatePartyResetSettings({ time: '03:00' }, resetSlot);
  finish(2);
  await running;
  await h.scheduler.checkPartyReset(resetSlot + 30000);
  assert.equal(h.calls.resets, 1);
  assert.equal(h.saved().lastProcessedSlot, resetSlot);
});

test('scheduler starts one 30-second timer even with concurrent starts', async () => {
  const h = harness({ saved: defaults });
  await Promise.all([h.scheduler.startPartyResetScheduler(), h.scheduler.startPartyResetScheduler()]);
  await h.scheduler.startPartyResetScheduler();
  assert.equal(h.calls.resets, 1);
  assert.equal(h.calls.intervals.length, 1);
  assert.equal(h.calls.intervals[0].ms, 30000);
  h.calls.intervals[0].callback();
  assert.equal(h.calls.resets, 1);
});

test('maintenance starts reset scheduler before other startup cleanup', async () => {
  const order = [];
  const filename = path.join(__dirname, '../src/tasks/maintenance.js');
  const mocks = {
    '../utils/partyResetScheduler': { startPartyResetScheduler: async () => { order.push('reset'); } },
    '../utils/punishmentManager': { cleanupExpiredPunishments: async () => { order.push('punishments'); } },
    '../queue/queueManager': { checkAllQueueChannelsOnStartup: async () => { order.push('queues'); } }
  };
  const context = { module: { exports: {} }, console: { log() {} }, setInterval() {}, require: name => mocks[name] };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  await context.module.exports.execute({});
  assert.deepEqual(order, ['reset', 'punishments', 'queues']);
});
