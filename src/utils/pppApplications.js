const { EmbedBuilder, escapeMarkdown, PermissionFlagsBits } = require('discord.js');
const PlayerModel = require('../models/PlayerSchema');
const PppApplication = require('../models/PppApplication');
const { generateProfileImage } = require('./profileImage');

const ROLE_KEYS = { PIT: 'PITS_ROLE_ID', PUP: 'PUPS_ROLE_ID', PUG: 'PUGS_ROLE_ID', PREMIUM: 'PREMIUM_ROLE_ID' };
const REQUIREMENTS = {
  PIT: { elo: 500, mvps: 10, bedsBroken: 10, kdr: 0.99, wlr: 0.99 },
  PUP: { elo: 700, mvps: 15, bedsBroken: 15, kdr: 0.99, wlr: 1 },
  PUG: { elo: 800, mvps: 15, bedsBroken: 15, kdr: 1, wlr: 1 }
};
const STAT_NAMES = { elo: 'Elo', mvps: 'MVPs', bedsBroken: 'Beds broken', kdr: 'KDR', wlr: 'WLR' };
const LEGACY_BUTTON = /^ppp-vote:(\d+):(PIT|PUP|PUG):(\d+):(yes|no)$/;
const VOTE_EMOJIS = ['✅', '❌'];
const BALLOT_PERMISSIONS = [PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AddReactions,
  PermissionFlagsBits.ManageMessages, PermissionFlagsBits.AttachFiles];
const locks = new Map();
const queuedReactions = new Map();

function highestTier(member) {
  const roles = member?.roles;
  for (const tier of ['PREMIUM', 'PUG', 'PUP', 'PIT']) {
    const id = process.env[ROLE_KEYS[tier]];
    if (id && (roles?.cache?.has(id) || (Array.isArray(roles) && roles.includes(id)))) return tier;
  }
  return null;
}

function rankedStats(player) {
  const count = field => Number.isFinite(player[field]) && player[field] >= 0 ? player[field] : 0;
  // Match /profile's zero-denominator convention, but compare without rounding.
  const ratio = (a, b) => b === 0 ? a : a / b;
  return {
    elo: count('elo'), mvps: count('mvps'), bedsBroken: count('bedsBroken'),
    kdr: ratio(count('kills'), count('deaths')), wlr: ratio(count('wins'), count('losses'))
  };
}

function statLines(stats, target) {
  return Object.entries(STAT_NAMES).map(([key, label]) => {
    const value = stats[key];
    // Don't round a failing ratio up to its displayed cutoff.
    const shown = key === 'kdr' || key === 'wlr' ? (Math.floor(value * 100 + 1e-9) / 100).toFixed(2) : value;
    const requirement = target ? ` / ${REQUIREMENTS[target][key]}` : '';
    return `**${label}:** ${shown}${requirement}`;
  }).join('\n');
}

async function applicationPayload(application, player) {
  const embed = new EmbedBuilder()
    .setTitle(`${escapeMarkdown(application.username)} applied for ${application.target}`)
    .setColor(0xED4245);
  const payload = { embeds: [embed], allowedMentions: { parse: [] } };
  try {
    const attachment = await generateProfileImage(application.username, player);
    attachment.setName('profile.png');
    embed.setImage('attachment://profile.png');
    payload.files = [attachment];
  } catch (err) {
    console.error('[PPP] Could not render application profile:', err);
    embed.setDescription(statLines(application.stats));
  }
  return payload;
}

// Preserve ballots posted before reaction voting, including their recorded votes.
function legacyVoteEmbed(message, votes) {
  const choices = votes instanceof Map ? [...votes.values()] : Object.values(votes || {});
  const yes = choices.filter(vote => vote === 'yes').length;
  const no = choices.filter(vote => vote === 'no').length;
  const embed = EmbedBuilder.from(message.embeds[0]);
  return embed.setFields(...embed.data.fields.map(field => field.name === 'Votes'
    ? { ...field, value: `✅ **${yes}** in favor  •  ❌ **${no}** against` }
    : field));
}

async function withApplicationLock(key, action) {
  const pending = (locks.get(key) || Promise.resolve()).catch(() => {}).then(action);
  locks.set(key, pending);
  try {
    return await pending;
  } finally {
    if (locks.get(key) === pending) locks.delete(key);
  }
}

async function previousBallotIsGone(guild, previous) {
  // Recover an interrupted post instead of blocking an applicant permanently.
  if (!previous.messageId) return Date.now() - new Date(previous.createdAt).getTime() > 5 * 60 * 1000;
  try {
    const channel = await guild.channels.fetch(previous.channelId);
    if (!channel) return true;
    return !await channel.messages.fetch({ message: previous.messageId, force: true, cache: false });
  } catch (err) {
    if (err.code === 10008 || err.code === 10003) return true; // Unknown Message/Channel
    throw err; // Missing permissions/temporary Discord failures don't mean it was deleted.
  }
}

async function submitPppApplication(interaction) {
  if (!interaction.inGuild()) {
    return interaction.reply({ content: '❌ Use this command in the server.', flags: [64] });
  }
  await interaction.deferReply({ flags: [64] });
  try {
    if (Object.values(ROLE_KEYS).some(key => !process.env[key])) {
      return await interaction.editReply('❌ PPP roles are not configured. Please contact an administrator.');
    }
    const current = highestTier(interaction.member);
    if (current === 'PREMIUM') return await interaction.editReply('You already have Premium, the highest PPP rank. It is assigned by administrators only.');
    if (current === 'PUG') return await interaction.editReply('You already have PUG, the highest PPP rank you can apply for. Premium is assigned by administrators only.');
    const target = current === 'PUP' ? 'PUG' : current === 'PIT' ? 'PUP' : 'PIT';
    const player = await PlayerModel.findOne({ userId: interaction.user.id }).lean();
    if (!player?.ingameUsername) {
      return await interaction.editReply('❌ Link your Minecraft account before applying for PPP.');
    }
    const stats = rankedStats(player);
    if (Object.entries(REQUIREMENTS[target]).some(([stat, minimum]) => stats[stat] < minimum)) {
      const embed = new EmbedBuilder().setTitle(`Requirements for ${target}`).setColor(0xED4245)
        .setDescription(`You do not yet meet the requirements. Your stats / required minimum:\n\n${statLines(stats, target)}`);
      return await interaction.editReply({ embeds: [embed] });
    }

    const channelId = process.env.PPP_VOTE_LOG_CHANNEL_ID;
    if (!channelId) return await interaction.editReply('❌ The PPP voting channel is not configured. Please contact an administrator.');
    const channel = await interaction.guild.channels.fetch(channelId);
    if (!channel?.isTextBased() || typeof channel.send !== 'function') {
      return await interaction.editReply('❌ The PPP voting channel is unavailable. Please contact an administrator.');
    }
    if (!channel.permissionsFor(interaction.client.user.id)?.has(BALLOT_PERMISSIONS)) {
      return await interaction.editReply('❌ The bot needs Read Message History, Add Reactions, Manage Messages, and Attach Files in the PPP voting channel.');
    }
    const applicantId = interaction.user.id;
    const key = `${interaction.guild.id}:${applicantId}:${target}`;
    return await withApplicationLock(key, async () => {
      const previous = await PppApplication.findById(key).lean();
      if (previous) {
        if (!await previousBallotIsGone(interaction.guild, previous)) {
          const link = previous.messageId ? ` https://discord.com/channels/${interaction.guild.id}/${previous.channelId}/${previous.messageId}` : '';
          return await interaction.editReply(`You already have an application for ${target}.${link}`);
        }
        await PppApplication.deleteOne({ _id: key, submissionId: previous.submissionId });
      }
      const application = await PppApplication.create({
        _id: key, applicantId, target, submissionId: interaction.id, channelId, username: player.ingameUsername, stats, votingMode: 'reactions'
      });
      let message;
      try {
        message = await channel.send(await applicationPayload(application, player));
        await PppApplication.updateOne({ _id: key, submissionId: application.submissionId }, { $set: { messageId: message.id } });
        for (const emoji of VOTE_EMOJIS) await message.react(emoji);
      } catch (err) {
        // Don't leave a broken ballot visible or block the user from retrying.
        try {
          if (message) await message.delete();
          await PppApplication.deleteOne({ _id: key, submissionId: application.submissionId });
        } catch (cleanupError) {
          console.error('[PPP] Could not clean up an incomplete ballot:', cleanupError);
        }
        throw err;
      }
      return await interaction.editReply(`✅ Your application for **${target}** was posted: ${message.url}`);
    });
  } catch (err) {
    console.error('[PPP] Could not post application:', err);
    return interaction.editReply('❌ Could not submit a PPP application. Check whether it appeared in the voting channel before trying again.');
  }
}

async function handlePppReaction(reaction, user, { burst = false } = {}) {
  const { message, emoji } = reaction;
  if (!process.env.PPP_VOTE_LOG_CHANNEL_ID || message.channelId !== process.env.PPP_VOTE_LOG_CHANNEL_ID ||
      user.id === message.client.user.id || emoji.id || !VOTE_EMOJIS.includes(emoji.name)) return;
  // Record arrival order before any database or Discord requests can reorder events.
  const key = `reaction:${message.id}:${user.id}`;
  const event = { choice: emoji.name };
  if (!burst) queuedReactions.set(key, event);
  try {
    await withApplicationLock(key, async () => {
      const application = await PppApplication.findOne({
        channelId: message.channelId, messageId: message.id, votingMode: 'reactions'
      }).lean();
      if (!application) return;
      const ballot = message.partial ? await message.fetch() : message;
      if (!ballot.guild || ballot.author.id !== ballot.client.user.id) return;

      if (burst || user.bot) return reaction.users.remove(user.id);
      if (user.id !== application.applicantId) {
        const member = await ballot.guild.members.fetch(user.id).catch(err => {
          if (err.code !== 10007 && err.code !== 10013) console.error('[PPP] Could not verify voter:', err);
          return null;
        });
        if (!highestTier(member) && !member?.permissions.has(PermissionFlagsBits.Administrator)) {
          return reaction.users.remove(user.id);
        }
      }

      const otherChoice = VOTE_EMOJIS.find(choice => choice !== emoji.name);
      const opposite = ballot.reactions.cache.get(otherChoice);
      if (!opposite) return;
      // Discord may already show both choices while processing the first event.
      // Let the later event remove itself, even if it arrived during this lookup.
      const voters = await opposite.users.fetch({ limit: 1, after: (BigInt(user.id) - 1n).toString() });
      if (voters.has(user.id) && queuedReactions.get(key)?.choice !== otherChoice) {
        await reaction.users.remove(user.id);
      }
    });
  } catch (err) {
    if (err.code !== 10008 && err.code !== 10014) console.error('[PPP] Could not moderate ballot reaction:', err);
  } finally {
    if (queuedReactions.get(key) === event) queuedReactions.delete(key);
  }
}

async function handlePppVote(interaction) {
  if (!interaction.isButton()) return;
  const match = LEGACY_BUTTON.exec(interaction.customId);
  if (!match) return;
  const [, applicantId, target, submissionId, vote] = match;
  try {
    if (!interaction.inGuild() || interaction.message.author.id !== interaction.client.user.id) {
      return await interaction.reply({ content: '❌ This is not a valid PPP ballot.', flags: [64] });
    }
    if (interaction.user.id !== applicantId && !highestTier(interaction.member) &&
        !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      return await interaction.reply({ content: '❌ Only the applicant, PPP members, and server administrators can vote.', flags: [64] });
    }
    await interaction.deferReply({ flags: [64] });
    const key = `${interaction.guild.id}:${applicantId}:${target}`;
    return await withApplicationLock(key, async () => {
      const application = await PppApplication.findOneAndUpdate(
        { _id: key, submissionId, channelId: interaction.channelId, votingMode: { $ne: 'reactions' },
          $or: [{ messageId: interaction.message.id }, { messageId: null }] },
        { $set: { [`votes.${interaction.user.id}`]: vote, messageId: interaction.message.id } },
        { new: true }
      ).lean();
      if (!application) return await interaction.editReply('❌ This PPP ballot is no longer available.');
      try {
        await interaction.message.edit({ embeds: [legacyVoteEmbed(interaction.message, application.votes)], allowedMentions: { parse: [] } });
      } catch (err) {
        console.error('[PPP] Vote saved but ballot could not be refreshed:', err);
        return await interaction.editReply('⚠️ Your vote is saved, but the public tally could not be refreshed.');
      }
      return await interaction.editReply(`✅ Your vote was recorded: **${vote === 'yes' ? 'in favor' : 'against'}**.`);
    });
  } catch (err) {
    console.error('[PPP] Could not process vote:', err);
    const response = { content: '❌ Could not confirm your vote. You can try again; each person has only one vote.' };
    if (interaction.deferred || interaction.replied) await interaction.editReply(response).catch(console.error);
    else await interaction.reply({ ...response, flags: [64] }).catch(console.error);
  }
}

module.exports = { submitPppApplication, handlePppVote, handlePppReaction };
