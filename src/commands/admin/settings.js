const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } = require('discord.js');
const eloQueues = require('../../config/eloQueues');
const { updateQueueSettings } = require('../../utils/queueSettings');
const { logStaffCommand } = require('../../utils/staffLogger');
const { getPartyResetSettings, updatePartyResetSettings } = require('../../utils/partyResetScheduler');

const OPTIONS = {
  isallowedwithparty: 'isAllowedWithParty',
  isplayerpicking: 'isPlayerPicking',
  isarenapicking: 'isArenaPicking'
};

module.exports = {
  data: new SlashCommandBuilder()
    .setName('settings')
    .setDescription('View or change queue settings and the daily party reset (admin only)')
    .setDMPermission(false)
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption(option => option
      .setName('queue')
      .setDescription('Queue to configure')
      .setRequired(false)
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
      .setRequired(false))
    .addBooleanOption(option => option
      .setName('partyresetenabled')
      .setDescription('Enable or disable the daily automatic disbanding of all parties')
      .setRequired(false))
    .addStringOption(option => option
      .setName('partyresettime')
      .setDescription('Daily party reset time in Jakarta GMT+7, 24-hour HH:mm (default 03:00)')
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
    const resetEnabled = interaction.options.getBoolean('partyresetenabled');
    const resetTime = interaction.options.getString('partyresettime');
    const hasResetChanges = resetEnabled !== null || resetTime !== null;
    const hasQueueChanges = Object.keys(OPTIONS).some(option => interaction.options.getBoolean(option) !== null);
    if (!name && !hasResetChanges && !hasQueueChanges) {
      const embed = new EmbedBuilder()
        .setTitle('⚙️ /settings — Usage')
        .setColor(0x5865F2)
        .setDescription('View or change queue rules and the global daily party reset. Administrator permission is required.')
        .addFields(
          {
            name: 'View queue settings',
            value: '`/settings queue:4v4_ALL`\nSelect a configured queue from autocomplete. Omit the toggles to view its current rules.'
          },
          {
            name: 'Change queue rules',
            value: [
              '`/settings queue:4v4_ALL isallowedwithparty:false`',
              '`/settings queue:3v3_ALL isplayerpicking:true isarenapicking:true`',
              '`isallowedwithparty` — allow party members to queue.',
              '`isplayerpicking` — enable captain team drafting.',
              '`isarenapicking` — enable map voting.',
              'Each toggle accepts `true` or `false`; omitted settings stay unchanged.'
            ].join('\n')
          },
          {
            name: 'Configure daily party reset',
            value: [
              '`/settings partyresettime:03:00`',
              '`/settings partyresetenabled:false`',
              '`/settings partyresetenabled:true partyresettime:04:30`',
              'Time uses 24-hour `HH:mm` (00:00–23:59), Jakarta GMT+7. Default: enabled at 03:00.',
              'Disbands all parties and clears invitations; active matches and voice channels are unchanged.'
            ].join('\n')
          },
          {
            name: 'When changes apply',
            value: 'Settings persist across restarts. Party rules apply on joins and queue polling; picking changes affect new matches only. Schedule changes take effect at the next occurrence.'
          }
        )
        .setFooter({ text: 'Change queue rules and global party reset settings in separate commands.' });
      return interaction.editReply({ content: 'Usage for /settings:', embeds: [embed] });
    }
    if ((hasResetChanges && (name || hasQueueChanges)) || (!name && hasQueueChanges)) {
      return interaction.editReply({ content: '❌ Change queue settings and global party reset settings in separate commands. Queue toggles require a queue.' });
    }
    if (!name) {
      try {
        const changes = {};
        if (resetEnabled !== null) changes.enabled = resetEnabled;
        if (resetTime !== null) changes.time = resetTime;
        const reset = hasResetChanges ? updatePartyResetSettings(changes) : getPartyResetSettings();
        if (hasResetChanges) {
          await logStaffCommand(interaction).catch(err => console.error('[PartyReset] Staff log failed:', err));
          console.log(`[PartyReset] ${interaction.user.id} updated schedule: ${JSON.stringify(changes)}`);
        }
        const embed = new EmbedBuilder()
          .setTitle('⚙️ Daily party reset')
          .setColor(0x5865F2)
          .setDescription([
            `**Enabled:** \`${reset.enabled}\``,
            `**Time:** \`${reset.time}\` — ${reset.timezone}`,
            'Disbands all parties and clears invitations. Active matches and voice channels are not changed.'
          ].join('\n'))
          .setFooter({ text: 'Use partyresetenabled / partyresettime to edit. Select queue to manage queue rules.' });
        return interaction.editReply({
          content: hasResetChanges ? '✅ Party reset schedule saved. Changes apply immediately and persist across restarts.' : 'Current daily party reset settings.',
          embeds: [embed]
        });
      } catch (err) {
        console.error('[PartyReset] Could not read/save schedule:', err);
        return interaction.editReply({ content: '❌ Could not read/save the schedule. Use HH:mm (00:00–23:59), Jakarta GMT+7. Check the bot logs for storage errors.' });
      }
    }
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
