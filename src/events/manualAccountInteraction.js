const { Events } = require('discord.js');
const { handleManualAccountInteraction } = require('../utils/manualAccountPanel');

module.exports = {
  name: Events.InteractionCreate,
  execute: handleManualAccountInteraction
};
