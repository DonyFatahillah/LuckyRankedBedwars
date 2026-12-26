const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const discord = require('discord.js');
const ApplicationModel = require('../src/models/PppApplication');

const applicantId = '123456789012345678';
const botId = '111111111111111111';
const voteChannelId = '222222222222222222';
const guildId = '333333333333333333';
const voterId = '444444444444444444';
const anotherVoterId = '555555555555555555';
const roleEnv = { PITS_ROLE_ID: 'pit', PUPS_ROLE_ID: 'pup', PUGS_ROLE_ID: 'pug', PREMIUM_ROLE_ID: 'premium' };
const pitStats = { ingameUsername: 'Player_One', elo: 500, mvps: 10, bedsBroken: 10, kills: 99, deaths: 100, wins: 99, losses: 100 };
const pupStats = { ...pitStats, elo: 700, mvps: 15, bedsBroken: 15, wins: 100 };
const pugStats = { ...pupStats, elo: 800, kills: 100 };

function load(relative, mocks, env = {}) {
  const filename = path.join(__dirname, '..', relative);
  const context = {
    module: { exports: {} }, process: { env }, console: { error() {} },
    require(name) {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (name === 'discord.js') return discord;
      throw new Error(`Unexpected dependency: ${name}`);
    }
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return context.module.exports;
}

function harness({ player = pitStats, env = {}, records = new Map(), messages = new Map(), failures = {} } = {}) {
  const calls = { replies: [], posts: [], edits: [], playerQueries: [], votes: [], defers: [] };
  let sequence = 10;
  const snowflake = () => `98765432101234${1000 + sequence++}`;
  const guild = { id: guildId, channels: { fetch: async id => id === voteChannelId && !failures.channel ? channel : null } };
  const channel = {
    isTextBased: () => true,
    messages: { fetch: async ({ message, force }) => {
      assert.equal(force, true);
      if (failures.history) throw Object.assign(new Error('Missing Access'), { code: 50001 });
      const found = messages.get(message);
      if (!found) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
      return found;
    } },
    send: async payload => {
      if (failures.send) throw new Error('Send failed');
      const id = snowflake();
      const message = {
        id, url: `https://discord.com/channels/${guildId}/${voteChannelId}/${id}`,
        author: { id: botId }, components: payload.components.map(row => row.toJSON()),
        edit: async data => {
          if (failures.edit) throw new Error('Edit failed');
          calls.edits.push(data.embeds[0].toJSON());
        }
      };
      messages.set(id, message);
      calls.posts.push({ payload, message });
      return message;
    }
  };
  const Application = {
    findById: id => ({ lean: async () => records.get(id) || null }),
    create: async data => {
      assert.ok(!records.has(data._id), 'unique ballot key');
      const record = { messageId: null, votes: {}, createdAt: new Date(), ...data };
      records.set(data._id, record);
      return record;
    },
    deleteOne: async filter => {
      if (records.get(filter._id)?.submissionId === filter.submissionId) records.delete(filter._id);
    },
    updateOne: async (filter, update) => {
      if (failures.saveMessage) throw new Error('Could not save message ID');
      const record = records.get(filter._id);
      if (record?.submissionId === filter.submissionId) Object.assign(record, update.$set);
    },
    findOneAndUpdate: (filter, update) => ({ lean: async () => {
      const data = records.get(filter._id);
      if (!data || data.submissionId !== filter.submissionId || data.channelId !== filter.channelId ||
          !filter.$or.some(({ messageId }) => data.messageId === messageId)) return null;
      calls.votes.push(update);
      for (const [key, value] of Object.entries(update.$set)) {
        if (key === 'messageId') data.messageId = value;
        else data.votes[key.split('.')[1]] = value;
      }
      return data;
    } })
  };
  const service = load('src/utils/pppApplications.js', {
    '../models/PppApplication': Application,
    '../models/PlayerSchema': { findOne: query => ({ lean: async () => { calls.playerQueries.push(query); return player; } }) }
  }, { ...roleEnv, PPP_VOTE_LOG_CHANNEL_ID: voteChannelId, ...env });

  function interaction({ user = applicantId, roles = [], rawRoles = false, admin = false, inGuild = true,
    message = null, customId = '', channelId = voteChannelId } = {}) {
    const result = {
      id: snowflake(), guild, channelId, user: { id: user }, client: { user: { id: botId } }, message, customId,
      inGuild: () => inGuild, isButton: () => !!message,
      member: { roles: rawRoles ? roles : { cache: new Set(roles) } },
      memberPermissions: { has: permission => admin && permission === discord.PermissionFlagsBits.Administrator },
      deferReply: async payload => { assert.deepEqual(Array.from(payload.flags), [64]); result.deferred = true; calls.defers.push(payload); },
      reply: async payload => { assert.deepEqual(Array.from(payload.flags), [64]); calls.replies.push(payload); return payload; },
      editReply: async payload => { calls.replies.push(payload); return payload; }
    };
    return result;
  }

  const apply = options => service.submitPppApplication(interaction(options));
  async function vote({ choice = 'yes', message = calls.posts[0]?.message, ...options } = {}) {
    const button = message.components[0].components[choice === 'yes' ? 0 : 1];
    return service.handlePppVote(interaction({ user: voterId, message, customId: button.custom_id, ...options }));
  }
  return { apply, vote, calls, records, messages, service };
}

const replyText = h => {
  const reply = h.calls.replies.at(-1);
  return typeof reply === 'string' ? reply : reply.content;
};
const postedEmbed = h => h.calls.posts[0].payload.embeds[0].toJSON();

function assertTally(embed, yes, no) {
  assert.equal(embed.fields.find(field => field.name === 'Votes').value, `✅ **${yes}** in favor  •  ❌ **${no}** against`);
}

test('command and event are discovered by the existing loaders', () => {
  const service = { submitPppApplication() {}, handlePppVote() {} };
  const command = load('src/commands/public/apply-ppp.js', { '../../utils/pppApplications': service });
  const event = load('src/events/pppVote.js', { '../utils/pppApplications': service });
  assert.equal(command.data.toJSON().name, 'apply-ppp');
  assert.equal(command.data.toJSON().dm_permission, false);
  assert.equal(command.execute, service.submitPppApplication);
  assert.equal(event.name, discord.Events.InteractionCreate);
  assert.equal(event.execute, service.handlePppVote);
});

for (const [target, player, roles] of [
  ['PIT', pitStats, []],
  ['PUP', pupStats, ['pit']], ['PUG', pugStats, ['pit', 'pup']]
]) {
  test(`${roles.join('+') || 'No PPP role'} qualifies for ${target} at the exact thresholds`, async () => {
    const h = harness({ player });
    await h.apply({ roles });
    assert.match(replyText(h), new RegExp(`application for \\*\\*${target}\\*\\* was posted`));
    const embed = postedEmbed(h);
    assert.equal(embed.title, `Player\\_One applied for ${target}`);
    assert.equal(embed.author.icon_url, 'https://mc-heads.net/avatar/Player_One/128');
    assert.match(embed.description, /Premium members.*can vote/);
    assert.match(embed.description, /Administrators assign ranks manually/);
    assertTally(embed, 0, 0);
    assert.equal(h.calls.playerQueries[0].userId, applicantId);
    const payload = h.calls.posts[0].payload;
    assert.equal(payload.allowedMentions.parse.length, 0);
    const buttons = payload.components[0].toJSON().components;
    assert.deepEqual(buttons.map(button => button.emoji.name), ['✅', '❌']);
  });
}

for (const [target, player, roles, shortfalls] of [
  ['PIT', pitStats, [], { elo: 499, mvps: 9, bedsBroken: 9, kills: 989, wins: 989 }],
  ['PUP', pupStats, ['pit'], { elo: 699, mvps: 14, bedsBroken: 14, kills: 989, wins: 99 }],
  ['PUG', pugStats, ['pup'], { elo: 799, mvps: 14, bedsBroken: 14, kills: 99, wins: 99 }]
]) {
  for (const [field, value] of Object.entries(shortfalls)) {
    test(`${target} rejects a single unmet ${field} requirement`, async () => {
      const stats = { ...player, [field]: value };
      if (field === 'kills' && value === 989) stats.deaths = 1000;
      if (field === 'wins' && value === 989) stats.losses = 1000;
      const h = harness({ player: { ...stats, double_elo: 3000, double_mvps: 999, double_bedsbroken: 999 } });
      await h.apply({ roles });
      const embed = h.calls.replies.at(-1).embeds[0].toJSON();
      assert.equal(embed.title, `Requirements for ${target}`);
      assert.equal(embed.description.match(/❌/g).length, 1);
      assert.equal(h.calls.posts.length, 0);
      assert.equal(h.records.size, 0);
    });
  }
}

test('zero deaths and losses match profile convention; 0/0 does not qualify', async () => {
  const eligible = harness({ player: { ...pitStats, deaths: 0, losses: 0, kills: 1, wins: 1 } });
  await eligible.apply();
  assert.equal(eligible.calls.posts.length, 1);
  const ineligible = harness({ player: { ...pitStats, deaths: 0, losses: 0, kills: 0, wins: 0 } });
  await ineligible.apply();
  const embed = ineligible.calls.replies.at(-1).embeds[0].toJSON();
  assert.match(embed.description, /❌ \*\*KDR:\*\* 0.00/);
  assert.match(embed.description, /❌ \*\*WLR:\*\* 0.00/);
});

for (const [options, interaction, expected] of [
  [{}, { roles: ['pit', 'pup', 'pug'] }, /PUG, the highest PPP rank you can apply for/],
  [{}, { roles: ['premium'] }, /Premium, the highest PPP rank.*administrators only/],
  [{}, { roles: ['pit', 'pup', 'pug', 'premium'] }, /Premium, the highest PPP rank.*administrators only/],
  [{}, { inGuild: false }, /in the server/],
  [{ player: null }, {}, /Link your Minecraft/],
  [{ player: { ...pitStats, ingameUsername: null } }, {}, /Link your Minecraft/],
  [{ env: { PUGS_ROLE_ID: '' } }, {}, /roles are not configured/],
  [{ env: { PPP_VOTE_LOG_CHANNEL_ID: '' } }, {}, /channel is not configured/],
  [{ failures: { channel: true } }, {}, /channel is unavailable/]
]) {
  test(`unavailable or out-of-scope applications return ${expected}`, async () => {
    const h = harness(options);
    await h.apply(interaction);
    assert.match(replyText(h), expected);
    assert.equal(h.calls.posts.length, 0);
    assert.equal(h.records.size, 0);
  });
}

test('concurrent applications for the same tier post once, and a deleted ballot can be replaced', async () => {
  const h = harness();
  await Promise.all([h.apply(), h.apply()]);
  assert.equal(h.calls.posts.length, 1);
  assert.match(replyText(h), /already have an application/);
  const old = h.calls.posts[0].message;
  h.messages.delete(old.id);
  await h.apply();
  assert.equal(h.calls.posts.length, 2);
  assert.equal(h.records.size, 1);
  await h.vote({ roles: ['pit'], message: old });
  assert.match(replyText(h), /no longer available/);
  assert.equal(h.calls.votes.length, 0);
});

test('staff can process the next tier without deleting the prior tier ballot after manual promotion', async () => {
  const h = harness({ player: pupStats });
  await h.apply();
  await h.apply({ roles: ['pit'] });
  assert.equal(h.calls.posts.length, 2);
  assert.equal(h.records.size, 2);
  assert.match(h.calls.posts[1].payload.embeds[0].toJSON().title, /applied for PUP/);
});

test('a failed post is retryable; a history permission error does not replace an existing ballot', async () => {
  const failures = { send: true };
  const h = harness({ failures });
  await h.apply();
  assert.match(replyText(h), /Could not submit/);
  assert.equal(h.records.size, 0);
  failures.send = false;
  await h.apply();
  failures.history = true;
  await h.apply();
  assert.equal(h.calls.posts.length, 1);
  assert.equal(h.records.size, 1);
});

test('PPP ranks and administrator can vote; changing a vote never counts twice', async () => {
  const h = harness();
  await h.apply();
  await h.vote({ roles: ['pup'], rawRoles: true });
  assertTally(h.calls.edits.at(-1), 1, 0);
  await h.vote({ admin: true, user: anotherVoterId, choice: 'no' });
  assertTally(h.calls.edits.at(-1), 1, 1);
  await h.vote({ roles: ['pug'], choice: 'no' });
  assertTally(h.calls.edits.at(-1), 0, 2);
  await h.vote({ roles: ['pit'], choice: 'no' });
  assertTally(h.calls.edits.at(-1), 0, 2);
  assert.equal(h.calls.posts.length, 1);
  assert.equal(h.calls.playerQueries.length, 1);
  assert.match(replyText(h), /recorded: \*\*against/);
});

test('Premium alone grants the same voting rights as other PPP ranks', async () => {
  const h = harness();
  await h.apply();
  await h.vote({ roles: ['premium'], rawRoles: true });
  assertTally(h.calls.edits.at(-1), 1, 0);
  await h.vote({ roles: ['premium'], choice: 'no' });
  assertTally(h.calls.edits.at(-1), 0, 1);
});

for (const [options, expected] of [
  [{}, /Only PIT, PUP, PUG, or Premium/],
  [{ roles: ['pit'], user: applicantId }, /own application/],
  [{ admin: true, user: applicantId }, /own application/],
  [{ roles: ['pit'], inGuild: false }, /not a valid PPP ballot/],
  [{ roles: ['pit'], channelId: 'other' }, /no longer available/]
]) {
  test(`unauthorized vote is rejected: ${JSON.stringify(options)}`, async () => {
    const h = harness();
    await h.apply();
    await h.vote(options);
    assert.match(replyText(h), expected);
    assert.equal(h.calls.votes.length, 0);
    assert.equal(h.calls.edits.length, 0);
  });
}

test('non-bot-authored messages are rejected and unrelated buttons are ignored', async () => {
  const h = harness();
  await h.apply();
  await h.vote({ customId: 'other-feature', roles: ['pug'] });
  assert.equal(h.calls.replies.length, 1);
  const message = { ...h.calls.posts[0].message, author: { id: voterId } };
  await h.vote({ message, roles: ['pug'] });
  assert.match(replyText(h), /not a valid PPP ballot/);
  assert.equal(h.calls.votes.length, 0);
});

test('votes survive a fresh module load and concurrent voting leaves the full tally visible', async () => {
  const h = harness();
  await h.apply();
  const message = h.calls.posts[0].message;
  await h.vote({ roles: ['pit'] });
  const restarted = harness({ records: h.records, messages: h.messages });
  await Promise.all([
    restarted.vote({ message, roles: ['pup'], user: anotherVoterId, choice: 'no' }),
    restarted.vote({ message, roles: ['pug'], user: voterId, choice: 'no' })
  ]);
  assertTally(h.calls.edits.at(-1), 0, 2);
  assert.equal(restarted.calls.votes.length, 2);
});

test('vote can recover the message ID and survives a Discord tally edit failure', async () => {
  const failures = { saveMessage: true, edit: true };
  const h = harness({ failures });
  await h.apply();
  const record = [...h.records.values()][0];
  assert.equal(record.messageId, null);
  await h.vote({ roles: ['pit'] });
  assert.match(replyText(h), /vote is saved.*could not be refreshed/);
  assert.equal(record.messageId, h.calls.posts[0].message.id);
  assert.equal(record.votes[voterId], 'yes');
  failures.edit = false;
  await h.vote({ roles: ['pit'] });
  assertTally(h.calls.edits.at(-1), 1, 0);
});

test('Mongoose casts one vote as a map entry without replacing other votes', () => {
  const filter = { _id: `${guildId}:${applicantId}:PIT` };
  const update = { $set: { [`votes.${voterId}`]: 'yes' } };
  const query = ApplicationModel.findOneAndUpdate(filter, update, { new: true });
  assert.deepEqual(query._castUpdate(update), update);
});
