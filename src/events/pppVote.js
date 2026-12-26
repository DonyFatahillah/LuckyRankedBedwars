const { Events } = require('discord.js');
const { handlePppVote } = require('../utils/pppApplications');

module.exports = {
  name: Events.InteractionCreate,
  execute: handlePppVote
};
