const { Events } = require('discord.js');
const { handlePppReaction } = require('../utils/pppApplications');

module.exports = {
  name: Events.MessageReactionAdd,
  execute: handlePppReaction
};
