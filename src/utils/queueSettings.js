const fs = require('fs');
const path = require('path');

const SETTINGS_PATH = path.join(__dirname, '../../data/queueSettings.json');
const SETTING_FIELDS = ['isAllowedWithParty', 'isPlayerPicking', 'isArenaPicking'];

function readSettings() {
  if (!fs.existsSync(SETTINGS_PATH)) return {};
  const settings = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('Queue settings must be a JSON object.');
  }
  return settings;
}

function applyQueueSettings(queues) {
  try {
    const settings = readSettings();
    for (const queue of queues) {
      if (!queue.voiceChannelId) continue;
      const overrides = settings[queue.voiceChannelId];
      for (const field of SETTING_FIELDS) {
        if (typeof overrides?.[field] === 'boolean') queue[field] = overrides[field];
      }
    }
  } catch (err) {
    console.error('[QueueSettings] Could not load overrides; using config defaults:', err);
  }
}

function updateQueueSettings(queue, changes) {
  if (!queue.voiceChannelId) throw new Error('This queue has no configured voice channel.');
  const entries = Object.entries(changes);
  if (!entries.length || entries.some(([field, value]) => !SETTING_FIELDS.includes(field) || typeof value !== 'boolean')) {
    throw new Error('Only supported boolean queue settings can be changed.');
  }

  // Synchronous read/replace serializes concurrent commands in this process.
  // Never mutate live config until the replacement file has been saved.
  const settings = readSettings();
  settings[queue.voiceChannelId] = { ...settings[queue.voiceChannelId], ...changes };
  fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
  const temporaryPath = `${SETTINGS_PATH}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(settings, null, 2));
  fs.renameSync(temporaryPath, SETTINGS_PATH);
  Object.assign(queue, changes);
}

module.exports = { applyQueueSettings, updateQueueSettings };
