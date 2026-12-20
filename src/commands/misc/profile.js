const { SlashCommandBuilder, EmbedBuilder, escapeMarkdown } = require('discord.js');
const Player = require('../../models/Player');
const PlayerModel = require('../../models/PlayerSchema');
const { generateProfileImage } = require('../../utils/profileImage');
require('dotenv').config();

function buildDetailedProfile(source, mcName) {
  const count = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  const format = value => count(value).toLocaleString('en-US');
  const ratio = (a, b) => (b === 0 ? a : a / b).toFixed(2);
  const embed = new EmbedBuilder()
    .setTitle(`📊 Ranked Bedwars — ${escapeMarkdown(mcName)}`)
    .setColor(0x5865F2)
    .setThumbnail(`https://mc-heads.net/avatar/${encodeURIComponent(source.ingameUsername || mcName)}/128`)
    .setDescription('Recorded ranked totals, separated by mode. Resources are cumulative collected amounts.')
    .setFooter({ text: 'Normal: 3v3 / 4v4 • Doubles: ranked 2v2 SIDE / CROSS • Unranked games do not count' });

  for (const [label, prefix] of [['Normal (3v3 / 4v4)', ''], ['Doubles (2v2)', 'double_']]) {
    const stat = field => count(source[`${prefix}${field}`]);
    const wins = stat('wins');
    const losses = stat('losses');
    const games = wins + losses;
    const kills = stat('kills');
    const deaths = stat('deaths');
    const mvps = count(prefix ? source.double_mvps : (source.mvps ?? source.topKills));
    embed.addFields(
      {
        name: `${label} — Results`, inline: true,
        value: [
          `**ELO:** ${format(stat('elo'))}`,
          `**Games:** ${format(games)}`,
          `**Wins:** ${format(wins)}`,
          `**Losses:** ${format(losses)}`,
          `**Win rate:** ${games === 0 ? '0.00' : (wins / games * 100).toFixed(2)}%`,
          `**W/L:** ${ratio(wins, losses)}`,
          `**Win streak:** ${format(stat(prefix ? 'winstreaks' : 'winstreak'))}`
        ].join('\n')
      },
      {
        name: `${label} — Combat`, inline: true,
        value: [
          `**Kills:** ${format(kills)}`,
          `**Deaths:** ${format(deaths)}`,
          `**K/D:** ${ratio(kills, deaths)}`,
          `**Beds broken:** ${format(stat(prefix ? 'bedsbroken' : 'bedsBroken'))}`,
          `**MVPs:** ${format(mvps)}`
        ].join('\n')
      },
      {
        name: `${label} — Resources`, inline: true,
        value: [
          `**Iron:** ${format(stat('iron'))}`,
          `**Gold:** ${format(stat('gold'))}`,
          `**Diamonds:** ${format(stat('diamonds'))}`,
          `**Emeralds:** ${format(stat('emeralds'))}`
        ].join('\n')
      }
    );
  }

  const recent = Array.isArray(source.recentlyPlayed) ? source.recentlyPlayed.slice(0, 5) : [];
  embed.addFields({
    name: 'Recent games (all modes)',
    value: recent.length ? recent.map(id => `#${escapeMarkdown(String(id).slice(0, 32))}`).join(' • ') : 'No recent games recorded.',
    inline: false
  });
  return embed;
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('profile')
    .setDescription('View your or another player\'s profile')
    .addUserOption(option =>
      option.setName('user')
        .setDescription('The user to view')
        .setRequired(false)
    )
    .addStringOption(option =>
      option.setName('username')
        .setDescription('The Minecraft username to view')
        .setRequired(false)
    )
    .addStringOption(option =>
      option.setName('mode')
        .setDescription('Image profile mode; detailed:true always shows both (default: Normal)')
        .addChoices(
          { name: 'Normal (3v3 / 4v4)', value: 'normal' },
          { name: 'Doubles (2v2 SIDE / CROSS)', value: 'doubles' }
        )
        .setRequired(false)
    )
    .addBooleanOption(option =>
      option.setName('detailed')
        .setDescription('Show a detailed embed with both normal and doubles stats instead of the image')
        .setRequired(false)
    ),

  async execute(interaction) {
    await interaction.deferReply();

    const targetUser = interaction.options.getUser('user');
    const minecraftUsername = interaction.options.getString('username');
    const mode = interaction.options.getString('mode') || 'normal';
    const detailed = interaction.options.getBoolean('detailed') ?? false;
    const guild = interaction.guild;
    const verifiedRoleId = process.env.VERIFIED_ROLE_ID || '1401289452633985086';

    let member = null;
    let playerData = null;

    if (minecraftUsername) {
      // 1. Search by Minecraft username
      playerData = await PlayerModel.findOne({ 
        ingameUsername: { $regex: new RegExp("^" + minecraftUsername + "$", "i") } 
      });

      if (!playerData) {
        return interaction.editReply({ content: `❌ No player found with Minecraft username: **${minecraftUsername}**` });
      }

      member = await guild.members.fetch(playerData.userId).catch(() => null);
    } else {
      // 2. Search by Discord user
      const user = targetUser || interaction.user;
      
      // ❌ Block if target is the bot itself
      if (user.id === process.env.CLIENT_ID) {
        return interaction.editReply({ content: '❌ Unable to find that user data' });
      }

      member = await guild.members.fetch(user.id).catch(() => null);
      
      if (!member || !member.roles.cache.has(verifiedRoleId)) {
        return interaction.editReply({ content: '❌ This user is not verified or has no linked account.' });
      }

      playerData = await PlayerModel.findOne({ userId: user.id });
      
      if (!playerData && !member) {
        return interaction.editReply({ content: '❌ Unable to find that user data' });
      }
    }

    let stats, mcName, source;

    if (playerData) {
      // ✅ Use MongoDB data as the primary source of truth
      source = playerData;
      stats = {
        elo: playerData.elo ?? 0,
        wins: playerData.wins ?? 0,
        losses: playerData.losses ?? 0,
        kills: playerData.kills ?? 0,
        deaths: playerData.deaths ?? 0,
        winstreak: playerData.winstreak ?? 0,
        topKills: playerData.mvps ?? 0,
        bedsBroken: playerData.bedsBroken ?? 0,
        recentlyPlayed: playerData.recentlyPlayed ?? []
      };
      const baseName = playerData.ingameUsername || playerData.discordUsername || (member ? member.user.username : 'Unknown');
      mcName = baseName;
    } else if (member) {
      // ✅ Fallback if no DB entry yet but member exists
      const player = await Player.load(member);
      source = { ...player.getStats(), elo: player.elo };
      stats = { ...source };
      const baseName = player.ingameUsername || player.discordUsername;
      mcName = baseName;
    } else {
      return interaction.editReply({ content: '❌ Unable to find that user data' });
    }

    if (detailed) {
      return interaction.editReply({ embeds: [buildDetailedProfile(source, mcName)] });
    }

    if (mode === 'doubles') {
      stats = {
        elo: source.double_elo ?? 0,
        wins: source.double_wins ?? 0,
        losses: source.double_losses ?? 0,
        kills: source.double_kills ?? 0,
        deaths: source.double_deaths ?? 0,
        winstreak: source.double_winstreaks ?? 0,
        bedsBroken: source.double_bedsbroken ?? 0,
        topKills: source.double_mvps ?? 0,
        recentlyPlayed: source.recentlyPlayed ?? []
      };
    }

    const attachment = await generateProfileImage(mcName, stats);
    attachment.setName('profile.png');

    await interaction.editReply({
      content: `📜 Profile of **${mcName}**${mode === 'doubles' ? ' — Doubles (2v2 SIDE / CROSS) • Recent games: all modes' : ''}`,
      files: [attachment]
    });
  }
};
