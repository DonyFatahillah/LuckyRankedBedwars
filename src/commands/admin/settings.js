const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } = require('discord.js');
const eloQueues = require('../../config/eloQueues');
const { updateQueueSettings } = require('../../utils/queueSettings');
const { logStaffCommand } = require('../../utils/staffLogger');

const OPTIONS = {
  isallowedwithparty: 'isAllowedWithParty',
  isplayerpicking: 'isPlayerPicking',
  isarenapicking: 'isArenaPicking'
};

module.exports = {
  data: new SlashCommandBuilder()
    .setName('settings')
    .setDescription('View or change queue settings (admin only)')
    .setDMPermission(false)
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption(option => option
      .setName('queue')
      .setDescription('Queue to configure')
      .setRequired(true)
      .setAutocomplete(true))
    .addBooleanOption(option => option
      .setName('isallowedwithparty')
      .setDescription('Allow players who are in a party to join this queue')
      .setRequired(false))
    .addBooleanOption(option => option
      .setName('isplayerpicking')
      .setDescription('Let captains draft teams for new matches')
      .setRequired(false))
    .addBooleanOption(option => option
      .setName('isarenapicking')
      .setDescription('Enable map voting for new matches')
      .setRequired(false)),

  async autocomplete(interaction) {
    if (!interaction.inGuild() || !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      return interaction.respond([]);
    }
    const focused = interaction.options.getFocused().toLowerCase();
    const choices = eloQueues
      .filter(queue => queue.voiceChannelId && queue.queueName.toLowerCase().includes(focused))
      .slice(0, 25)
      .map(queue => ({ name: queue.queueName, value: queue.queueName }));
    await interaction.respond(choices);
  },

  async execute(interaction) {
    if (!interaction.inGuild() || !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      return interaction.reply({ content: '❌ This command is administrator-only.', flags: [64] });
    }
    await interaction.deferReply({ flags: [64] });
    const name = interaction.options.getString('queue');
    const queue = eloQueues.find(queue => queue.voiceChannelId && queue.queueName.toLowerCase() === name.toLowerCase());
    if (!queue) {
      return interaction.editReply({ content: '❌ Unknown or unconfigured queue. Select one from the queue suggestions.' });
    }
    const channel = await interaction.guild.channels.fetch(queue.voiceChannelId).catch(() => null);
    if (!channel?.isVoiceBased()) {
      return interaction.editReply({ content: '❌ This queue voice channel is unavailable in this server.' });
    }

    const changes = {};
    for (const [option, field] of Object.entries(OPTIONS)) {
      const value = interaction.options.getBoolean(option);
      if (value !== null) changes[field] = value;
    }
    const changed = Object.keys(changes).length > 0;
    if (changed) {
      try {
        updateQueueSettings(queue, changes);
      } catch (err) {
        console.error(`[QueueSettings] Failed to save ${queue.queueName}:`, err);
        return interaction.editReply({ content: '❌ Could not save queue settings. No live settings were changed. Check the bot logs.' });
      }
      await logStaffCommand(interaction).catch(err => console.error('[QueueSettings] Staff log failed:', err));
      console.log(`[QueueSettings] ${interaction.user.id} updated ${queue.queueName}: ${JSON.stringify(changes)}`);
    }

    const embed = new EmbedBuilder()
      .setTitle(`⚙️ Queue settings — ${queue.queueName}`)
      .setColor(0x5865F2)
      .setDescription([
        `**Voice channel:** <#${queue.voiceChannelId}>`,
        `**Format:** ${queue.type}`,
        ...Object.values(OPTIONS).map(field => `**${field}:** \`${queue[field] ? 'true' : 'false'}\``)
      ].join('\n'))
      .setFooter({ text: 'Party rules apply on join and queue polling. Picking changes apply to new matches only.' });
    return interaction.editReply({
      content: changed
        ? '✅ Queue settings saved and applied. Overrides persist across bot restarts.'
        : 'Current queue settings. Supply one or more boolean options to change them.',
      embeds: [embed]
    });
  }
};
