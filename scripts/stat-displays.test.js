const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const discord = require('discord.js');

// Execute commands with isolated dependencies: no DB, Redis, Discord, or skin requests.
function loadCommand(relativePath, mocks) {
  const filename = path.join(__dirname, '..', relativePath);
  const context = {
    module: { exports: {} },
    __dirname: path.dirname(filename),
    process: { env: {} },
    Date,
    console: { log() {}, error: (...args) => { throw new Error(args.map(String).join(' ')); } },
    require(name) {
      if (Object.prototype.hasOwnProperty.call(mocks, name)) return mocks[name];
      if (name === 'discord.js') return discord;
      if (name === 'path') return path;
      throw new Error(`Unexpected dependency: ${name}`);
    }
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return context.module.exports;
}

async function renderProfile(playerData, fallbackStats = {}, { mode = null, username = null, targetUser = null, detailed = null } = {}) {
  const drawn = [];
  const drawingContext = {
    drawImage() {},
    fillText(value, x, y) { drawn.push({ value, x, y }); }
  };
  const member = { user: { username: 'Test' }, roles: { cache: new Set(['1401289452633985086']) } };
  const profileImage = loadCommand('src/utils/profileImage.js', {
    canvas: {
      registerFont() {},
      loadImage: async () => ({ width: 150, height: 300 }),
      createCanvas: (width, height) => {
        assert.equal(width, 1600);
        assert.equal(height, 900);
        return { getContext: () => drawingContext, toBuffer: () => Buffer.from('mock image') };
      }
    },
    axios: { get: async () => ({ data: Buffer.alloc(0) }) },
    './EloRank': { getRankByElo: () => ({ name: 'Test Rank' }) }
  });
  let playerLoads = 0;
  const command = loadCommand('src/commands/misc/profile.js', {
    '../../utils/profileImage': profileImage,
    dotenv: { config() {} },
    '../../models/PlayerSchema': { findOne: async () => playerData },
    '../../models/Player': { load: async () => {
      playerLoads++;
      return { elo: 100, ingameUsername: 'Fallback', getStats: () => fallbackStats };
    } }
  });
  let reply;
  await command.execute({
    deferReply: async () => {},
    options: {
      getUser: () => targetUser,
      getString: name => name === 'mode' ? mode : username,
      getBoolean: name => { assert.equal(name, 'detailed'); return detailed; }
    },
    user: { id: '1234' },
    guild: { members: { fetch: async () => member } },
    editReply: async payload => { reply = payload; }
  });
  return { drawn, reply, playerLoads };
}

test('profile sends the canvas without a combat embed and keeps MVPs separate from kills', async () => {
  const { drawn, reply, playerLoads } = await renderProfile({
    ingameUsername: 'Test', elo: 100, wins: 2, losses: 1, mvps: 7,
    kills: 12, deaths: 5, double_kills: 9, double_deaths: 0,
    bedsBroken: 4, winstreak: 2, recentlyPlayed: ['ABC', 'DEF']
  });
  assert.equal(reply.embeds, undefined);
  assert.equal(reply.content, '📜 Profile of **Test**');
  const at = (x, y) => drawn.find(item => item.x === x && item.y === y)?.value;
  assert.equal(at(1330, 382), '7');
  assert.equal(at(1135, 185), '12');
  assert.equal(at(1330, 185), '5');
  assert.equal(at(740, 382), '2.00');
  assert.equal(at(940, 382), '2.40');
  assert.equal(at(1135, 382), '4');
  assert.equal(at(1270, 565), '2');
  assert.equal(at(1270, 749), '3');
  assert.equal(at(670, 545), 'Game #ABC');
  assert.equal(at(670, 596), 'Game #DEF');
  assert.equal(playerLoads, 0, 'Mongo profiles do not require Redis or another Player.load');
  assert.equal(reply.files.length, 1);
  assert.equal(reply.files[0].name, 'profile.png');
});

test('profile defaults missing combat fields to zero', async () => {
  const { drawn, reply } = await renderProfile({ ingameUsername: 'Legacy' });
  const at = (x, y) => drawn.find(item => item.x === x && item.y === y)?.value;
  assert.equal(at(1135, 185), '0');
  assert.equal(at(1330, 185), '0');
  assert.equal(at(940, 382), '0.00');
  assert.equal(reply.embeds, undefined);
});

test('profile uses Player.getStats combat fields on fallback', async () => {
  const { drawn, reply, playerLoads } = await renderProfile(null, {
    wins: 0, losses: 0, kills: 3, deaths: 2, double_kills: 8, double_deaths: 4,
    topKills: 6, bedsBroken: 5, winstreak: 1, recentlyPlayed: ['FALLBACK']
  });
  assert.equal(reply.embeds, undefined);
  const at = (x, y) => drawn.find(item => item.x === x && item.y === y)?.value;
  assert.equal(at(265, 214), '100');
  assert.equal(at(1135, 185), '3');
  assert.equal(at(940, 382), '1.50');
  assert.equal(at(1330, 382), '6');
  assert.equal(at(670, 545), 'Game #FALLBACK');
  assert.equal(playerLoads, 1);
});

test('profile offers normal and doubles mode choices', () => {
  const command = loadCommand('src/commands/misc/profile.js', {
    '../../models/Player': {}, '../../models/PlayerSchema': {},
    '../../utils/profileImage': {}, dotenv: { config() {} }
  });
  const option = command.data.toJSON().options.find(option => option.name === 'mode');
  assert.equal(option.required, false);
  assert.deepEqual(option.choices.map(choice => choice.value), ['normal', 'doubles']);
});

const modeStats = {
  ingameUsername: 'Test', elo: 900, wins: 50, losses: 20, kills: 400, deaths: 100,
  mvps: 99, bedsBroken: 30, winstreak: 8, recentlyPlayed: ['SHARED'],
  double_elo: 500, double_wins: 12, double_losses: 3, double_kills: 90,
  double_deaths: 30, double_bedsbroken: 7, double_winstreaks: 4, double_mvps: 6
};

for (const lookup of [{ targetUser: { id: '5678' } }, { username: 'Test' }]) {
  test(`doubles profile maps independent stats for ${lookup.username ? 'Minecraft' : 'Discord'} lookup`, async () => {
    const { drawn, reply } = await renderProfile(modeStats, {}, { ...lookup, mode: 'doubles' });
    const at = (x, y) => drawn.find(item => item.x === x && item.y === y)?.value;
    assert.equal(at(265, 214), '500');
    assert.equal(at(740, 185), '12');
    assert.equal(at(940, 185), '3');
    assert.equal(at(1135, 185), '90');
    assert.equal(at(1330, 185), '30');
    assert.equal(at(740, 382), '4.00');
    assert.equal(at(940, 382), '3.00');
    assert.equal(at(1135, 382), '7');
    assert.equal(at(1330, 382), '6');
    assert.doesNotMatch(reply.content, /MVPs: not tracked/);
    assert.equal(at(1270, 565), '4');
    assert.equal(at(1270, 749), '15');
    assert.equal(at(670, 545), 'Game #SHARED');
    assert.match(reply.content, /Doubles.*Recent games: all modes/);
    assert.equal(reply.embeds, undefined);
  });
}

test('omitted and explicit normal modes both use normal stats', async () => {
  for (const mode of [null, 'normal']) {
    const { drawn } = await renderProfile(modeStats, {}, { mode });
    const at = (x, y) => drawn.find(item => item.x === x && item.y === y)?.value;
    assert.equal(at(265, 214), '900');
    assert.equal(at(1135, 185), '400');
    assert.equal(at(1330, 382), '99');
  }
});

test('doubles profile uses cached Player stats on fallback', async () => {
  const { drawn, playerLoads } = await renderProfile(null, modeStats, { mode: 'doubles' });
  const at = (x, y) => drawn.find(item => item.x === x && item.y === y)?.value;
  assert.equal(at(265, 214), '500');
  assert.equal(at(1135, 185), '90');
  assert.equal(at(1135, 382), '7');
  assert.equal(at(1330, 382), '6');
  assert.equal(playerLoads, 1);
});

test('legacy doubles profiles default to zero without using normal totals', async () => {
  const { drawn } = await renderProfile({ ingameUsername: 'Legacy', elo: 900, wins: 20, kills: 100 }, {}, { mode: 'doubles' });
  const at = (x, y) => drawn.find(item => item.x === x && item.y === y)?.value;
  assert.equal(at(265, 214), '0');
  assert.equal(at(740, 185), '0');
  assert.equal(at(1135, 185), '0');
  assert.equal(at(940, 382), '0.00');
  assert.equal(at(1330, 382), '0');
});

test('profile detailed option is an optional boolean', () => {
  const command = loadCommand('src/commands/misc/profile.js', {
    '../../models/Player': {}, '../../models/PlayerSchema': {},
    '../../utils/profileImage': {}, dotenv: { config() {} }
  });
  const option = command.data.toJSON().options.find(option => option.name === 'detailed');
  assert.equal(option.type, discord.ApplicationCommandOptionType.Boolean);
  assert.equal(option.required, false);
});

const detailedStats = {
  ...modeStats, iron: 12345, gold: 2468, diamonds: 321, emeralds: 87,
  double_iron: 5678, double_gold: 901, double_diamonds: 65, double_emeralds: 43,
  linkCode: 'PRIVATE-CODE', minecraftUuid: 'private-uuid'
};

for (const lookup of [{}, { username: 'Test' }, { targetUser: { id: '5678' } }]) {
  test(`detailed profile separates every recorded mode stat for ${JSON.stringify(lookup)}`, async () => {
    const { reply, drawn, playerLoads } = await renderProfile(detailedStats, {}, { ...lookup, detailed: true });
    assert.equal(drawn.length, 0, 'detailed profiles skip canvas and skin fetching');
    assert.equal(reply.files, undefined);
    assert.equal(reply.embeds.length, 1);
    assert.equal(playerLoads, 0);
    const embed = reply.embeds[0].toJSON();
    assert.equal(embed.thumbnail.url, 'https://mc-heads.net/avatar/Test/128');
    const fields = Object.fromEntries(embed.fields.map(field => [field.name, field.value]));
    assert.equal(fields['Normal (3v3 / 4v4) — Results'], [
      '**ELO:** 900', '**Games:** 70', '**Wins:** 50', '**Losses:** 20',
      '**Win rate:** 71.43%', '**W/L:** 2.50', '**Win streak:** 8'
    ].join('\n'));
    assert.equal(fields['Normal (3v3 / 4v4) — Combat'], [
      '**Kills:** 400', '**Deaths:** 100', '**K/D:** 4.00', '**Beds broken:** 30', '**MVPs:** 99'
    ].join('\n'));
    assert.equal(fields['Normal (3v3 / 4v4) — Resources'], [
      '**Iron:** 12,345', '**Gold:** 2,468', '**Diamonds:** 321', '**Emeralds:** 87'
    ].join('\n'));
    assert.equal(fields['Doubles (2v2) — Results'], [
      '**ELO:** 500', '**Games:** 15', '**Wins:** 12', '**Losses:** 3',
      '**Win rate:** 80.00%', '**W/L:** 4.00', '**Win streak:** 4'
    ].join('\n'));
    assert.equal(fields['Doubles (2v2) — Combat'], [
      '**Kills:** 90', '**Deaths:** 30', '**K/D:** 3.00', '**Beds broken:** 7', '**MVPs:** 6'
    ].join('\n'));
    assert.equal(fields['Doubles (2v2) — Resources'], [
      '**Iron:** 5,678', '**Gold:** 901', '**Diamonds:** 65', '**Emeralds:** 43'
    ].join('\n'));
    assert.equal(fields['Recent games (all modes)'], '#SHARED');
    assert.doesNotMatch(JSON.stringify(embed), /PRIVATE-CODE|private-uuid|linkCode/);
    assert.ok(embed.fields.length <= 25);
    assert.ok(embed.fields.every(field => field.value.length <= 1024));
    assert.ok(reply.embeds[0].length <= 6000);
  });
}

test('detailed true includes both modes regardless of the image mode selection', async () => {
  const first = await renderProfile(detailedStats, {}, { detailed: true });
  const second = await renderProfile(detailedStats, {}, { detailed: true, mode: 'doubles' });
  assert.equal(JSON.stringify(first.reply.embeds[0].toJSON()), JSON.stringify(second.reply.embeds[0].toJSON()));
});

test('detailed false preserves the selected canvas view without an embed', async () => {
  const { reply, drawn } = await renderProfile(detailedStats, {}, { detailed: false, mode: 'doubles' });
  assert.equal(reply.embeds, undefined);
  assert.equal(reply.files[0].name, 'profile.png');
  assert.ok(drawn.length > 0);
});

test('detailed fallback includes player Elo, topKills MVP alias, and resource totals', async () => {
  const { reply, playerLoads } = await renderProfile(null, {
    ...detailedStats, mvps: undefined, topKills: 23
  }, { detailed: true });
  const embed = reply.embeds[0].toJSON();
  assert.equal(playerLoads, 1);
  assert.match(embed.fields[0].value, /\*\*ELO:\*\* 100\n/);
  assert.match(embed.fields[1].value, /\*\*MVPs:\*\* 23/);
  assert.match(embed.fields[2].value, /\*\*Gold:\*\* 2,468/);
  assert.match(embed.fields[4].value, /\*\*MVPs:\*\* 6/);
  assert.equal(embed.thumbnail.url, 'https://mc-heads.net/avatar/Test/128');
});

test('legacy detailed profiles default missing fields to zero and never mix modes', async () => {
  const { reply } = await renderProfile({ ingameUsername: 'Legacy', elo: 100, mvps: 9, gold: 500 }, {}, { detailed: true });
  const embed = reply.embeds[0].toJSON();
  assert.match(embed.fields[1].value, /MVPs:\*\* 9/);
  assert.match(embed.fields[2].value, /Gold:\*\* 500/);
  for (const field of embed.fields.slice(3, 6)) {
    assert.doesNotMatch(field.value, /NaN|Infinity|undefined/);
    for (const line of field.value.split('\n')) assert.match(line, / 0(?:\.00)?%?$/);
  }
  assert.equal(embed.fields[6].value, 'No recent games recorded.');
});

test('detailed ratios handle zero losses and deaths, and thumbnail encodes the username', async () => {
  const { reply } = await renderProfile({
    ingameUsername: 'A B', wins: 3, kills: 7, double_wins: 2, double_kills: 4
  }, {}, { detailed: true });
  const embed = reply.embeds[0].toJSON();
  assert.match(embed.fields[0].value, /Win rate:\*\* 100.00%/);
  assert.match(embed.fields[0].value, /W\/L:\*\* 3.00/);
  assert.match(embed.fields[1].value, /K\/D:\*\* 7.00/);
  assert.match(embed.fields[3].value, /W\/L:\*\* 2.00/);
  assert.match(embed.fields[4].value, /K\/D:\*\* 4.00/);
  assert.equal(embed.thumbnail.url, 'https://mc-heads.net/avatar/A%20B/128');
});

async function renderLeaderboard({ mode = 'normal', season = null, players }) {
  let sort;
  let reply;
  const handlers = {};
  const renders = [];
  const edits = [];
  let collectorOptions;
  const message = {
    createMessageComponentCollector: options => {
      collectorOptions = options;
      return { on: (event, handler) => { handlers[event] = handler; }, resetTimer() {} };
    },
    edit: async payload => { edits.push(payload); reply = payload; }
  };
  const command = loadCommand('src/commands/public/leaderboard.js', {
    fs: { existsSync: () => true, readFileSync: () => JSON.stringify({ players }) },
    '../../utils/leaderboardImage': { generateLeaderboardImage: async (entries, options) => {
      renders.push({ entries, options });
      return new discord.AttachmentBuilder(Buffer.from('mock image'), { name: 'leaderboard.png' });
    } },
    '../../models/PlayerSchema': { find: () => ({ sort: value => {
      sort = value;
      return { lean: async () => players };
    } }) }
  });
  await command.execute({
    deferReply: async () => {},
    options: { getString: name => name === 'mode' ? mode : season },
    editReply: async payload => { reply = payload; return message; }
  });
  return { getReply: () => reply, sort, handlers, renders, edits, collectorOptions };
}

const player = {
  userId: '1234', ingameUsername: 'Test', elo: 100, wins: 3, losses: 1, kills: 12, deaths: 5,
  double_elo: 200, double_wins: 2, double_losses: 4, double_kills: 9, double_deaths: 6
};

for (const mode of ['normal', 'doubles']) {
  test(`leaderboard uses ${mode} stats and retains ELO sorting`, async () => {
    const { getReply, sort, renders } = await renderLeaderboard({ mode, players: [{ ...player, minecraftUuid: 'test-uuid' }] });
    assert.equal(sort[mode === 'normal' ? 'elo' : 'double_elo'], -1);
    const entry = renders[0].entries[0];
    assert.deepEqual([entry.elo, entry.wins, entry.losses, entry.kills, entry.deaths],
      mode === 'normal' ? [100, 3, 1, 12, 5] : [200, 2, 4, 9, 6]);
    assert.equal(entry.minecraftUuid, 'test-uuid');
    assert.equal(renders[0].options.startPosition, 1);
    assert.match(renders[0].options.title, mode === 'normal' ? /NORMAL/ : /DOUBLES/);
    assert.equal(getReply().embeds, undefined, 'leaderboard is a standalone image');
    assert.equal(getReply().content, undefined);
    assert.equal(getReply().files[0].name, 'leaderboard.png');
    assert.deepEqual(getReply().components[0].toJSON().components.map(button => button.label), ['<-', '->']);
  });
}

test('live leaderboard defaults missing combat fields to zero', async () => {
  const { renders } = await renderLeaderboard({ players: [{ userId: '1234' }] });
  assert.equal(renders[0].entries[0].kills, 0);
  assert.equal(renders[0].entries[0].deaths, 0);
});

test('archived leaderboard distinguishes missing data from recorded zero', async () => {
  const { renders } = await renderLeaderboard({ season: 'S1', players: [
    { userId: '5678', ingameUsername: 'Recorded', elo: 10, kills: 0, deaths: 0 },
    { userId: '1234', ingameUsername: 'Legacy', elo: 20 }
  ] });
  assert.equal(renders[0].entries[0].username, 'Legacy');
  assert.equal(renders[0].entries[0].kills, null);
  assert.equal(renders[0].entries[0].deaths, null);
  assert.equal(renders[0].entries[1].kills, 0);
  assert.equal(renders[0].entries[1].deaths, 0);
  assert.match(renders[0].options.title, /SEASON S1/);
});

test('old archives still reject doubles when doubles ELO is absent', async () => {
  const { getReply } = await renderLeaderboard({ mode: 'doubles', season: 'S1', players: [{ userId: '1234' }] });
  assert.match(getReply().content, /No doubles leaderboard data/);
});

test('leaderboard pagination and expiry preserve combat stats', async () => {
  const players = Array.from({ length: 11 }, (_, index) => ({ ...player, userId: String(index), ingameUsername: `Player${index}` }));
  const { getReply, handlers, renders, collectorOptions } = await renderLeaderboard({ players });
  assert.equal(collectorOptions.idle, 60000);
  await handlers.collect({ customId: 'next', deferUpdate: async () => {} });
  assert.equal(renders[1].entries[0].username, 'Player10');
  assert.equal(renders[1].entries[0].kills, 12);
  assert.equal(renders[1].entries[0].deaths, 5);
  assert.equal(renders[1].options.startPosition, 11);
  assert.equal(getReply().attachments.length, 0, 'old image is replaced, not accumulated');
  assert.equal(getReply().files.length, 1);
  assert.equal(getReply().embeds, undefined);
  await handlers.collect({ customId: 'prev', deferUpdate: async () => {} });
  assert.equal(renders.length, 2, 'revisited page uses cached image');
  await handlers.end();
  const reply = getReply();
  assert.equal(reply.embeds, undefined);
  assert.equal(reply.content, undefined);
  assert.equal(reply.files, undefined, 'expiry preserves existing attachment without rerendering');
  assert.equal(reply.attachments, undefined);
  assert.ok(reply.components[0].toJSON().components.every(button => button.disabled));
});
