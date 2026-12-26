const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, escapeMarkdown, PermissionFlagsBits } = require('discord.js');
const PlayerModel = require('../models/PlayerSchema');
const PppApplication = require('../models/PppApplication');

const ROLE_KEYS = { PIT: 'PITS_ROLE_ID', PUP: 'PUPS_ROLE_ID', PUG: 'PUGS_ROLE_ID', PREMIUM: 'PREMIUM_ROLE_ID' };
const REQUIREMENTS = {
  PIT: { elo: 500, mvps: 10, bedsBroken: 10, kdr: 0.99, wlr: 0.99 },
  PUP: { elo: 700, mvps: 15, bedsBroken: 15, kdr: 0.99, wlr: 1 },
  PUG: { elo: 800, mvps: 15, bedsBroken: 15, kdr: 1, wlr: 1 }
};
const STAT_NAMES = { elo: 'Elo', mvps: 'MVPs', bedsBroken: 'Beds broken', kdr: 'KDR', wlr: 'WLR' };
const BUTTON = /^ppp-vote:(\d+):(PIT|PUP|PUG):(\d+):(yes|no)$/;
const locks = new Map();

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
  const requirements = REQUIREMENTS[target];
  return Object.entries(requirements).map(([key, minimum]) => {
    const value = stats[key];
    // Don't round a failing ratio up to its displayed cutoff.
    const shown = key === 'kdr' || key === 'wlr' ? (Math.floor(value * 100 + 1e-9) / 100).toFixed(2) : value;
    return `${value >= minimum ? '✅' : '❌'} **${STAT_NAMES[key]}:** ${shown} / ${minimum}`;
  }).join('\n');
}

function applicationEmbed(application) {
  const { applicantId, target, username, stats, votes } = application;
  const choices = votes instanceof Map ? [...votes.values()] : Object.values(votes || {});
  const yes = choices.filter(vote => vote === 'yes').length;
  const no = choices.filter(vote => vote === 'no').length;
  return new EmbedBuilder()
    .setTitle(`${escapeMarkdown(username)} applied for ${target}`)
    .setAuthor({ name: 'PPP application', iconURL: `https://mc-heads.net/avatar/${encodeURIComponent(username)}/128` })
    .setColor(0x5865F2)
    .setDescription(`**Applicant:** <@${applicantId}>\nPIT, PUP, PUG, and Premium members, as well as server administrators, can vote. Administrators assign ranks manually.`)
    .addFields(
      { name: 'Normal ranked stats at application', value: statLines(stats, target) },
      { name: 'Votes', value: `✅ **${yes}** in favor  •  ❌ **${no}** against` }
    );
}

function voteButtons(application) {
  const prefix = `ppp-vote:${application.applicantId}:${application.target}:${application.submissionId}`;
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${prefix}:yes`).setEmoji('✅').setLabel('In favor').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`${prefix}:no`).setEmoji('❌').setLabel('Against').setStyle(ButtonStyle.Danger)
  );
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
        .setDescription(`You do not yet meet the requirements. Only normal ranked stats count.\n\n${statLines(stats, target)}`);
      return await interaction.editReply({ embeds: [embed] });
    }

    const channelId = process.env.PPP_VOTE_LOG_CHANNEL_ID;
    if (!channelId) return await interaction.editReply('❌ The PPP voting channel is not configured. Please contact an administrator.');
    const channel = await interaction.guild.channels.fetch(channelId);
    if (!channel?.isTextBased() || typeof channel.send !== 'function') {
      return await interaction.editReply('❌ The PPP voting channel is unavailable. Please contact an administrator.');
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
        _id: key, applicantId, target, submissionId: interaction.id, channelId, username: player.ingameUsername, stats
      });
      let message;
      try {
        message = await channel.send({
          embeds: [applicationEmbed(application)], components: [voteButtons(application)], allowedMentions: { parse: [] }
        });
      } catch (err) {
        await PppApplication.deleteOne({ _id: key, submissionId: application.submissionId }).catch(console.error);
        throw err;
      }
      // The ballot remains usable if saving the message ID fails: the first vote
      // can bind the bot-authored message to this submission and save its ID.
      await PppApplication.updateOne({ _id: key, submissionId: application.submissionId }, { $set: { messageId: message.id } })
        .catch(err => console.error('[PPP] Could not save ballot message ID:', err));
      return await interaction.editReply(`✅ Your application for **${target}** was posted: ${message.url}`);
    });
  } catch (err) {
    console.error('[PPP] Could not post application:', err);
    return interaction.editReply('❌ Could not submit a PPP application. Check whether it appeared in the voting channel before trying again.');
  }
}

async function handlePppVote(interaction) {
  if (!interaction.isButton()) return;
  const match = BUTTON.exec(interaction.customId);
  if (!match) return;
  const [, applicantId, target, submissionId, vote] = match;
  try {
    if (!interaction.inGuild() || interaction.message.author.id !== interaction.client.user.id) {
      return await interaction.reply({ content: '❌ This is not a valid PPP ballot.', flags: [64] });
    }
    if (!highestTier(interaction.member) && !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      return await interaction.reply({ content: '❌ Only PIT, PUP, PUG, or Premium members and server administrators can vote.', flags: [64] });
    }
    if (interaction.user.id === applicantId) {
      return await interaction.reply({ content: '❌ You cannot vote on your own application.', flags: [64] });
    }
    await interaction.deferReply({ flags: [64] });
    const key = `${interaction.guild.id}:${applicantId}:${target}`;
    return await withApplicationLock(key, async () => {
      const application = await PppApplication.findOneAndUpdate(
        { _id: key, submissionId, channelId: interaction.channelId, $or: [{ messageId: interaction.message.id }, { messageId: null }] },
        { $set: { [`votes.${interaction.user.id}`]: vote, messageId: interaction.message.id } },
        { new: true }
      ).lean();
      if (!application) return await interaction.editReply('❌ This PPP ballot is no longer available.');
      try {
        await interaction.message.edit({ embeds: [applicationEmbed(application)], allowedMentions: { parse: [] } });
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

module.exports = { submitPppApplication, handlePppVote };
