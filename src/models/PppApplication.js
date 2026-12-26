const mongoose = require('mongoose');

const applicationSchema = new mongoose.Schema({
  // One ballot per guild, applicant, and target tier (the built-in _id index).
  _id: String,
  applicantId: { type: String, required: true },
  target: { type: String, enum: ['PIT', 'PUP', 'PUG'], required: true },
  submissionId: { type: String, required: true },
  channelId: { type: String, required: true },
  messageId: { type: String, default: null },
  votingMode: { type: String, enum: ['buttons', 'reactions'], default: 'buttons' },
  username: { type: String, required: true },
  stats: {
    elo: Number,
    mvps: Number,
    bedsBroken: Number,
    kdr: Number,
    wlr: Number
  },
  votes: { type: Map, of: { type: String, enum: ['yes', 'no'] }, default: {} }
}, { timestamps: true });

applicationSchema.index({ channelId: 1, messageId: 1 });

module.exports = mongoose.model('PppApplication', applicationSchema, 'PppApplications');
