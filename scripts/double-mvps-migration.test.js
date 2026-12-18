const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('doubles migration backfills MVPs once and preserves existing stats', async () => {
  const players = [
    { mvps: 7 },
    { mvps: 9, double_mvps: 4, double_elo: 100 },
    { mvps: 2, double_mvps: 0 }
  ];
  const writes = [];
  const filename = path.join(__dirname, '../src/scripts/migrateDoubleStats.js');
  const context = {
    module: { exports: {} },
    console: { log() {}, error() {} },
    require(name) {
      assert.equal(name, '../models/PlayerSchema');
      return {
        updateMany: async (query, update) => {
          const field = Object.keys(query)[0];
          assert.equal(query[field].$exists, false);
          let modifiedCount = 0;
          for (const player of players) {
            if (!Object.hasOwn(player, field)) {
              player[field] = update.$set[field];
              writes.push(field);
              modifiedCount++;
            }
          }
          return { modifiedCount };
        },
        countDocuments: async query => players.filter(player =>
          query.$or.some(condition => !Object.hasOwn(player, Object.keys(condition)[0]))
        ).length
      };
    }
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  const migrate = context.module.exports;
  assert.equal((await migrate()).remaining, 0);
  assert.deepEqual(players.map(player => player.double_mvps), [0, 4, 0]);
  assert.deepEqual(players.map(player => player.mvps), [7, 9, 2]);
  assert.equal(players[1].double_elo, 100);
  assert.equal(writes.filter(field => field === 'double_mvps').length, 1);
  const before = JSON.stringify(players);
  assert.equal((await migrate()).initializedFields, 0);
  assert.equal(JSON.stringify(players), before);
});
