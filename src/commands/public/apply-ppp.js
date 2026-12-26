const { SlashCommandBuilder } = require('discord.js');
const { submitPppApplication } = require('../../utils/pppApplications');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('apply-ppp')
    .setDescription('Apply for PIT, PUP, or PUG based on your normal ranked stats')
    .setDMPermission(false),
  execute: submitPppApplication
};
