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
  const calls = { replies: [], posts: [], edits: [], playerQueries: [], profiles: [], votes: [], defers: [], seeded: [], removals: [], memberFetches: [], messageFetches: [] };
  let sequence = 10;
  const snowflake = () => `98765432101234${1000 + sequence++}`;
  const client = { user: { id: botId } };
  const members = new Map();
  const guild = { id: guildId, channels: { fetch: async id => id === voteChannelId && !failures.channel ? channel : null },
    members: { fetch: async id => {
      calls.memberFetches.push(id);
      return members.get(id) || null;
    } }
  };
  function getReaction(message, name, emojiId = null) {
    const cache = message.reactions.cache;
    if (!cache.has(emojiId || name)) {
      const ids = new Set();
      cache.set(emojiId || name, { message, emoji: { name, id: emojiId }, ids,
        users: {
          fetch: async ({ limit, after }) => new Map([...ids].sort().filter(id => BigInt(id) > BigInt(after))
            .slice(0, limit).map(id => [id, { id }])),
          remove: async id => { calls.removals.push([message.id, name, id]); ids.delete(id); }
        }
      });
    }
    return cache.get(emojiId || name);
  }
  const channel = {
    isTextBased: () => true,
    permissionsFor: () => ({ has: permissions => !failures.permissions && permissions.includes(discord.PermissionFlagsBits.ManageMessages) &&
      !(failures.attachFiles && permissions.includes(discord.PermissionFlagsBits.AttachFiles)) }),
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
        author: { id: botId }, guild, client, channelId: voteChannelId,
        reactions: { cache: new Map() },
        delete: async () => { messages.delete(id); },
        react: async emoji => {
          if (failures.react === emoji) throw new Error('Reaction failed');
          calls.seeded.push(emoji);
          getReaction(message, emoji).ids.add(botId);
        },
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
    findOne: filter => ({ lean: async () => [...records.values()].find(record =>
      Object.entries(filter).every(([key, value]) => record[key] === value)) || null }),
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
          data.votingMode === filter.votingMode.$ne || !filter.$or.some(({ messageId }) => data.messageId === messageId)) return null;
      calls.votes.push(update);
      for (const [key, value] of Object.entries(update.$set)) {
        if (key === 'messageId') data.messageId = value;
        else data.votes[key.split('.')[1]] = value;
      }
      return data;
    } })
  };
  const service = load('src/utils/pppApplications.js', {
    './profileImage': { generateProfileImage: async (name, stats) => {
      calls.profiles.push({ name, stats });
      if (failures.profile) throw new Error('Profile renderer unavailable');
      return new discord.AttachmentBuilder(Buffer.from('profile card'), { name: 'profile-debug.png' });
    } },
    '../models/PppApplication': Application,
    '../models/PlayerSchema': { findOne: query => ({ lean: async () => { calls.playerQueries.push(query); return player; } }) }
  }, { ...roleEnv, PPP_VOTE_LOG_CHANNEL_ID: voteChannelId, ...env });

  function interaction({ user = applicantId, roles = [], rawRoles = false, admin = false, inGuild = true,
    message = null, customId = '', channelId = voteChannelId } = {}) {
    const result = {
      id: snowflake(), guild, channelId, user: { id: user },
      client, message, customId,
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
  async function react({ user = voterId, bot = false, roles = [], admin = false, burst = false, choice = '✅', emojiId = null,
    member = true, partial = false, message = calls.posts[0]?.message, present = true } = {}) {
    if (member) members.set(user, { roles: { cache: new Set(roles) }, permissions: { has: () => admin } });
    else members.delete(user);
    const reaction = getReaction(message, choice, emojiId);
    if (present) reaction.ids.add(user);
    const eventMessage = partial ? { id: message.id, channelId: message.channelId, client, partial: true,
      fetch: async () => { calls.messageFetches.push(message.id); return { ...message, client, guild }; } } : message;
    return service.handlePppReaction({ ...reaction, message: eventMessage }, { id: user, bot }, { burst });
  }
  function legacy({ applicant = applicantId, votingMode, votes = {} } = {}) {
    const id = snowflake(), submissionId = snowflake();
    const data = { _id: `${guildId}:${applicant}:PIT`, applicantId: applicant, target: 'PIT', channelId: voteChannelId,
      messageId: id, submissionId, votingMode, votes };
    const message = { id, channelId: voteChannelId, client, guild, author: { id: botId }, reactions: { cache: new Map() },
      embeds: [{ title: 'Old ballot', fields: [{ name: 'Votes', value: 'Old tally' }] }],
      edit: async payload => { calls.edits.push(payload.embeds[0].toJSON()); }
    };
    records.set(data._id, data);
    messages.set(id, message);
    const vote = ({ choice = 'yes', ...options } = {}) => service.handlePppVote(interaction({
      user: voterId, message, customId: `ppp-vote:${applicant}:PIT:${submissionId}:${choice}`, ...options
    }));
    return { data, message, vote };
  }
  return { apply, react, legacy, calls, records, messages, service };
}

const replyText = h => {
  const reply = h.calls.replies.at(-1);
  return typeof reply === 'string' ? reply : reply.content;
};
const postedEmbed = h => h.calls.posts[0].payload.embeds[0].toJSON();

function assertTally(embed, yes, no) {
  assert.equal(embed.fields.find(field => field.name === 'Votes').value, `✅ **${yes}** in favor  •  ❌ **${no}** against`);
}

test('command and events are discovered by the existing loaders', () => {
  const service = { submitPppApplication() {}, handlePppVote() {}, handlePppReaction() {} };
  const command = load('src/commands/public/apply-ppp.js', { '../../utils/pppApplications': service });
  const event = load('src/events/pppVote.js', { '../utils/pppApplications': service });
  const reaction = load('src/events/pppReaction.js', { '../utils/pppApplications': service });
  assert.equal(command.data.toJSON().name, 'apply-ppp');
  assert.equal(command.data.toJSON().dm_permission, false);
  assert.equal(command.execute, service.submitPppApplication);
  assert.equal(event.name, discord.Events.InteractionCreate);
  assert.equal(event.execute, service.handlePppVote);
  assert.equal(reaction.name, discord.Events.MessageReactionAdd);
  assert.equal(reaction.execute, service.handlePppReaction);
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
    assert.equal(embed.image.url, 'attachment://profile.png');
    assert.equal(embed.author, undefined);
    assert.equal(embed.thumbnail, undefined);
    assert.equal(embed.fields, undefined);
    assert.equal(embed.color, 0xED4245);
    assert.equal(embed.description, undefined);
    assert.deepEqual(h.calls.profiles, [{ name: player.ingameUsername, stats: player }]);
    assert.equal(h.calls.playerQueries[0].userId, applicantId);
    const { message, payload } = h.calls.posts[0];
    assert.equal(payload.files[0].name, 'profile.png');
    assert.equal(payload.files[0].attachment.toString(), 'profile card');
    assert.equal(payload.allowedMentions.parse.length, 0);
    assert.equal(payload.components, undefined);
    assert.deepEqual(h.calls.seeded, ['✅', '❌']);
    assert.equal([...h.records.values()][0].messageId, message.id);
    assert.equal([...h.records.values()][0].votingMode, 'reactions');
  });
}

test('a renderer failure still posts a usable stats ballot', async () => {
  const h = harness({ failures: { profile: true } });
  await h.apply();
  const embed = postedEmbed(h);
  assert.equal(embed.image, undefined);
  assert.match(embed.description, /\*\*Elo:\*\* 500/);
  assert.deepEqual(h.calls.seeded, ['✅', '❌']);
});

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
      assert.doesNotMatch(embed.description, /✅|❌|normal ranked/i);
      assert.match(embed.description, /required minimum/);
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
  assert.match(embed.description, /\*\*KDR:\*\* 0\.00 \/ 0\.99/);
  assert.match(embed.description, /\*\*WLR:\*\* 0\.00 \/ 0\.99/);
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
  [{ failures: { channel: true } }, {}, /channel is unavailable/],
  [{ failures: { permissions: true } }, {}, /Manage Messages/],
  [{ failures: { attachFiles: true } }, {}, /Attach Files/]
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
  await h.react({ roles: ['pit'], message: old });
  assert.equal(h.calls.memberFetches.length, 0);
  assert.equal(h.calls.removals.length, 0);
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

for (const [name, options] of [
  ['PIT', { roles: ['pit'] }], ['PUP', { roles: ['pup'] }], ['PUG', { roles: ['pug'] }],
  ['Premium', { roles: ['premium'] }], ['administrator', { admin: true }],
  ['applicant without PPP', { user: applicantId }]
]) {
  test(`${name} keeps the first vote until they manually remove it`, async () => {
    const h = harness();
    await h.apply();
    const { message } = h.calls.posts[0];
    const user = options.user || voterId;
    await h.react(options);
    assert.equal(message.reactions.cache.get('✅').ids.has(user), true);
    await h.react({ ...options, choice: '❌' });
    assert.equal(message.reactions.cache.get('✅').ids.has(user), true);
    assert.equal(message.reactions.cache.get('❌').ids.has(user), false);
    assert.deepEqual(h.calls.removals, [[message.id, '❌', user]]);
    message.reactions.cache.get('✅').ids.delete(user);
    await h.react({ ...options, choice: '❌' });
    await h.react({ ...options, choice: '✅' });
    assert.equal(message.reactions.cache.get('✅').ids.has(user), false);
    assert.equal(message.reactions.cache.get('❌').ids.has(user), true);
    assert.deepEqual(h.calls.removals.at(-1), [message.id, '✅', user]);
    assert.equal(h.calls.votes.length, 0, 'native voters are stored by Discord, not the legacy vote map');
    assert.equal(h.calls.edits.length, 0, 'votes do not change the stats embed');
  });
}

for (const options of [{}, { member: false }, { roles: ['pit'], bot: true }, { roles: ['pit'], burst: true }]) {
  test(`disallowed reactions are removed: ${JSON.stringify(options)}`, async () => {
    const h = harness();
    await h.apply();
    const { message } = h.calls.posts[0];
    await h.react(options);
    assert.deepEqual([...message.reactions.cache.get('✅').ids], [botId]);
    assert.deepEqual(h.calls.removals, [[message.id, '✅', voterId]]);
  });
}

test('ignores the bot seeds, other emojis, other channels, and unrelated or untrusted messages', async () => {
  const h = harness();
  await h.apply();
  const { message } = h.calls.posts[0];
  await h.react({ user: botId, bot: true });
  await h.react({ choice: '⭐' });
  await h.react({ emojiId: '999' });
  await h.react({ message: { ...message, channelId: 'other' } });
  await h.react({ message: { ...message, id: 'other' } });
  await h.react({ message: { ...message, author: { id: voterId } } });
  const legacy = h.legacy({ applicant: anotherVoterId });
  await h.react({ message: legacy.message });
  assert.equal(h.calls.removals.length, 0);
  assert.equal(h.calls.memberFetches.length, 0);
});

test('a fresh module can moderate a partial message and retains Discord votes', async () => {
  const h = harness();
  await h.apply();
  const { message } = h.calls.posts[0];
  await h.react({ roles: ['pit'] });
  const restarted = harness({ records: h.records, messages: h.messages });
  await Promise.all([
    restarted.react({ message, partial: true, roles: ['pup'], user: anotherVoterId }),
    restarted.react({ message, partial: true, roles: ['pug'], choice: '❌' })
  ]);
  assert.deepEqual([...message.reactions.cache.get('✅').ids], [botId, voterId, anotherVoterId]);
  assert.deepEqual([...message.reactions.cache.get('❌').ids], [botId]);
  assert.deepEqual(restarted.calls.messageFetches, [message.id, message.id]);
});

for (const [first, second] of [['✅', '❌'], ['❌', '✅']]) {
  test(`rapid reactions keep ${first} and remove only the later ${second}`, async () => {
    const h = harness();
    await h.apply();
    const { message } = h.calls.posts[0];
    await Promise.all([first, second].map(choice => h.react({ roles: ['pit'], choice })));
    assert.equal(message.reactions.cache.get(first).ids.has(voterId), true);
    assert.equal(message.reactions.cache.get(second).ids.has(voterId), false);
    assert.deepEqual(h.calls.removals, [[message.id, second, voterId]]);
  });
}

for (const failures of [{ saveMessage: true }, { react: '❌' }]) {
  test(`an incomplete ballot is removed so the applicant can retry: ${JSON.stringify(failures)}`, async () => {
    const h = harness({ failures });
    await h.apply();
    assert.match(replyText(h), /Could not submit/);
    assert.equal(h.messages.size, 0);
    assert.equal(h.records.size, 0);
    failures.saveMessage = false;
    failures.react = null;
    await h.apply();
    assert.match(replyText(h), /was posted/);
    assert.equal(h.messages.size, 1);
    assert.equal(h.records.size, 1);
  });
}

test('legacy ballots retain saved votes and support self-voting without creating new button ballots', async () => {
  const h = harness();
  const ballot = h.legacy({ votes: { [anotherVoterId]: 'yes' } });
  await ballot.vote();
  assert.match(replyText(h), /Only the applicant/);
  assert.equal(h.calls.votes.length, 0);
  await ballot.vote({ user: applicantId, choice: 'no' });
  assertTally(h.calls.edits.at(-1), 1, 1);
  await ballot.vote({ roles: ['premium'], rawRoles: true });
  assertTally(h.calls.edits.at(-1), 2, 1);
});

test('legacy vote buttons cannot write to a reaction ballot', async () => {
  const h = harness();
  const ballot = h.legacy({ votingMode: 'reactions' });
  await ballot.vote({ admin: true });
  assert.match(replyText(h), /no longer available/);
  assert.equal(h.calls.votes.length, 0);
});

test('Mongoose casts one vote as a map entry without replacing other votes', () => {
  const filter = { _id: `${guildId}:${applicantId}:PIT` };
  const update = { $set: { [`votes.${voterId}`]: 'yes' } };
  const query = ApplicationModel.findOneAndUpdate(filter, update, { new: true });
  assert.deepEqual(query._castUpdate(update), update);
});
