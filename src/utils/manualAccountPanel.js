const {
  EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle, PermissionFlagsBits
} = require('discord.js');
const { AccountRegistrationError, registerMemberAccount } = require('./manualAccountRegistration');

const CHANNEL_ID = '1584273174676377712';
const BUTTON_ID = 'manual-account:open';
const MODAL_ID = 'manual-account:submit';

function panelPayload() {
  return {
    embeds: [new EmbedBuilder()
      .setTitle('🛠️ Manual account registration / repair')
      .setColor(0x5865F2)
      .setDescription([
        'Administrators can register a member or repair their Minecraft account link when normal linking is unavailable.',
        '',
        '**Required:** Discord user ID and Minecraft username (case-sensitive).',
        '**Minecraft UUID (optional):** Leave blank to generate the offline UUID from the exact username, including capitalization. This also replaces the UUID when repairing an existing account.',
        '**New accounts:** 0 Elo, zeroed statistics, and premium status from Discord roles.',
        '**Existing accounts:** statistics, Elo, display name, and premium settings are preserved.',
        '',
        'The member must be in this server, but does not need to be online. Verify account ownership before submitting: this is a manual override, not a Minecraft login check.'
      ].join('\n'))],
    components: [new ActionRowBuilder().addComponents(new ButtonBuilder()
      .setCustomId(BUTTON_ID).setLabel('Register / fix a member').setStyle(ButtonStyle.Primary))],
    allowedMentions: { parse: [] }
  };
}

async function ensureManualAccountPanel(client) {
  try {
    const channel = await client.channels.fetch(CHANNEL_ID);
    if (!channel?.guild || !channel.isTextBased() || !channel.messages || typeof channel.send !== 'function') return;
    // Page through history so an older panel isn't duplicated after a restart.
    // Unrelated bot messages do not count as an account-registration panel.
    let before;
    while (true) {
      const messages = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      const existing = messages.find(message => message.author.id === client.user.id &&
        message.components.some(row => row.components.some(component => component.customId === BUTTON_ID)));
      if (existing) {
        // Refresh the existing panel when field requirements or guidance change.
        await existing.edit(panelPayload());
        return existing;
      }
      if (messages.size < 100) break;
      before = messages.last().id;
    }
    return await channel.send(panelPayload());
  } catch (err) {
    if (err.code !== 10003) console.error('[ManualAccount] Could not check/create account panel:', err);
    // A missing channel or missing permissions must never stop bot startup.
  }
}

function accountModal() {
  const fields = [
    ['discordId', 'Discord user ID', '942069510423343105', 17, 20],
    ['minecraftUsername', 'Minecraft username (case-sensitive)', 'Molfordan', 3, 16],
    ['minecraftUuid', 'Minecraft UUID (optional)', 'Leave blank to generate the offline UUID', 32, 36]
  ];
  return new ModalBuilder().setCustomId(MODAL_ID).setTitle('Register / fix a member')
    .addComponents(...fields.map(([id, label, placeholder, min, max]) => new ActionRowBuilder()
      .addComponents(new TextInputBuilder().setCustomId(id).setLabel(label)
        .setPlaceholder(placeholder).setStyle(TextInputStyle.Short)
        .setMinLength(min).setMaxLength(max).setRequired(id !== 'minecraftUuid'))));
}

async function handleManualAccountInteraction(interaction) {
  const open = interaction.isButton() && interaction.customId === BUTTON_ID;
  const submit = interaction.isModalSubmit() && interaction.customId === MODAL_ID;
  if (!open && !submit) return;
  try {
    if (!interaction.inGuild() || interaction.channelId !== CHANNEL_ID ||
        !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      return await interaction.reply({ content: '❌ Only server administrators can use this panel in the account-registration channel.', flags: [64] });
    }
    // Re-fetch permissions for both clicks and submissions, including modals
    // opened before an administrator lost their permissions.
    const admin = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
    if (!admin.permissions.has(PermissionFlagsBits.Administrator)) {
      return await interaction.reply({ content: '❌ Administrator permission is required.', flags: [64] });
    }
    if (open) {
      if (interaction.message.author.id !== interaction.client.user.id) {
        return await interaction.reply({ content: '❌ Use the panel posted by this bot.', flags: [64] });
      }
      return await interaction.showModal(accountModal());
    }
    await interaction.deferReply({ flags: [64] });
    const result = await registerMemberAccount(interaction.guild, {
      discordId: interaction.fields.getTextInputValue('discordId'),
      minecraftUsername: interaction.fields.getTextInputValue('minecraftUsername'),
      minecraftUuid: interaction.fields.getTextInputValue('minecraftUuid')
    });
    console.log(`[ManualAccount] Admin ${interaction.user.id} registered/repaired user ${result.data.userId}: ${result.data.ingameUsername} (${result.data.minecraftUuid})`);
    await auditRegistration(interaction, result);
    return await interaction.editReply({
      content: [
        `✅ Account saved for Discord ID **${result.data.userId}**.`,
        `**Minecraft username:** \`${result.data.ingameUsername}\``,
        `**Minecraft UUID:** \`${result.data.minecraftUuid}\``,
        'Existing statistics and account settings were preserved. New accounts start at 0 Elo.',
        result.warnings.length
          ? `⚠️ Saved to MongoDB, but these steps failed: ${result.warnings.join(', ')}. Check bot permissions/logs and resubmit to retry sync.`
          : 'Discord nickname, verification/rank roles, and Redis profile cache are synchronized.'
      ].join('\n'),
      allowedMentions: { parse: [] }
    });
  } catch (err) {
    console.error('[ManualAccount] Interaction failed:', err);
    const content = err instanceof AccountRegistrationError
      ? `❌ ${err.message}`
      : '❌ Could not complete the request. Check the bot logs. If the account was saved, resubmitting safely retries the repair without resetting stats.';
    const payload = { content, allowedMentions: { parse: [] } };
    try {
      if (interaction.deferred || interaction.replied) await interaction.editReply(payload);
      else await interaction.reply({ ...payload, flags: [64] });
    } catch (replyError) {
      console.error('[ManualAccount] Could not send error response:', replyError);
    }
  }
}

async function auditRegistration(interaction, result) {
  if (!process.env.STAFF_CMD_LOGS_CHANNEL_ID) return;
  try {
    const channel = await interaction.guild.channels.fetch(process.env.STAFF_CMD_LOGS_CHANNEL_ID);
    if (!channel?.isTextBased()) return;
    await channel.send({
      embeds: [new EmbedBuilder().setTitle('🛠️ Manual account registration / repair')
        .setColor(0x5865F2).setTimestamp().addFields(
          { name: 'Administrator ID', value: interaction.user.id },
          { name: 'Member ID', value: result.data.userId },
          { name: 'Minecraft username', value: result.data.ingameUsername },
          { name: 'Minecraft UUID', value: result.data.minecraftUuid },
          { name: 'Sync', value: result.warnings.join(', ') || 'Complete' }
        )],
      allowedMentions: { parse: [] }
    });
  } catch (err) {
    console.error('[ManualAccount] Staff audit log failed:', err);
  }
}

module.exports = { CHANNEL_ID, BUTTON_ID, MODAL_ID, ensureManualAccountPanel, handleManualAccountInteraction };
