const fs = require('fs');
const path = require('path');
const { resetAllParties } = require('./partySystem');

const SETTINGS_PATH = path.join(__dirname, '../../data/partyResetSettings.json');
const DAY_MS = 24 * 60 * 60 * 1000;
const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;
let timer = null;
let running = false;
let settings = null;
let completedReset = null;

function validTime(time) {
  return typeof time === 'string' && time.length === 5 && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
}

// Jakarta stays at UTC+7 year-round; never depend on the host's local timezone.
function latestResetSlot(now, time) {
  const [hour, minute] = time.split(':').map(Number);
  const shifted = now + JAKARTA_OFFSET_MS;
  let slot = Math.floor(shifted / DAY_MS) * DAY_MS + (hour * 60 + minute) * 60000 - JAKARTA_OFFSET_MS;
  if (slot > now) slot -= DAY_MS;
  return slot;
}

function getSettings() {
  if (settings) return settings;
  if (!fs.existsSync(SETTINGS_PATH)) {
    settings = { enabled: true, time: '03:00', lastProcessedSlot: null };
    return settings;
  }
  // Fail closed on malformed files rather than silently enabling a destructive reset.
  const saved = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  if (!saved || typeof saved.enabled !== 'boolean' || !validTime(saved.time) ||
      !(saved.lastProcessedSlot === null || Number.isSafeInteger(saved.lastProcessedSlot))) {
    throw new Error('Invalid party reset settings file.');
  }
  settings = saved;
  return settings;
}

function saveSettings(next) {
  fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
  fs.writeFileSync(`${SETTINGS_PATH}.tmp`, JSON.stringify(next, null, 2));
  fs.renameSync(`${SETTINGS_PATH}.tmp`, SETTINGS_PATH);
  settings = next;
}

function getPartyResetSettings() {
  const { enabled, time } = getSettings();
  return { enabled, time, timezone: 'Asia/Jakarta (GMT+7)' };
}

function updatePartyResetSettings(changes, now = Date.now()) {
  if (!Object.keys(changes).length || Object.entries(changes).some(([key, value]) =>
    key === 'enabled' ? typeof value !== 'boolean' : key === 'time' ? !validTime(value) : true
  )) {
    throw new Error('Use a boolean enabled setting and/or a Jakarta time in HH:mm format (00:00–23:59).');
  }
  const current = getSettings();
  const next = { ...current, ...changes };
  // Schedule changes take effect at the next occurrence, not retroactively.
  if (current.enabled !== next.enabled || current.time !== next.time || next.lastProcessedSlot === null) {
    next.lastProcessedSlot = latestResetSlot(now, next.time);
  }
  saveSettings(next);
  return getPartyResetSettings();
}

async function checkPartyReset(now = Date.now()) {
  if (running) return;
  running = true;
  try {
    const current = getSettings();
    const slot = latestResetSlot(now, current.time);
    if (current.lastProcessedSlot === null) {
      // First installation establishes a baseline: don't disband parties on startup.
      saveSettings({ ...current, lastProcessedSlot: slot });
      return;
    }
    if (!current.enabled || slot <= current.lastProcessedSlot) return;

    // If deletion succeeded but checkpoint persistence failed, retry only the
    // checkpoint. Newly created parties must survive subsequent polling checks.
    if (completedReset?.slot !== slot || completedReset.time !== current.time) {
      const count = await resetAllParties();
      completedReset = { slot, time: current.time };
      console.log(`[PartyReset] Disbanded ${count} party(s) for ${current.time} Asia/Jakarta.`);
    }
    // Don't overwrite settings an admin changed while Redis/MongoDB was awaited.
    if (settings === current) {
      saveSettings({ ...current, lastProcessedSlot: slot });
      completedReset = null;
    }
  } catch (err) {
    console.error('[PartyReset] Reset/check failed; will retry on the next check:', err);
  } finally {
    running = false;
  }
}

async function startPartyResetScheduler() {
  if (timer) return;
  // An overdue persisted schedule runs once after restart, not once per missed day.
  await checkPartyReset();
  if (!timer) timer = setInterval(() => { void checkPartyReset(); }, 30000);
}

module.exports = {
  getPartyResetSettings,
  updatePartyResetSettings,
  startPartyResetScheduler,
  checkPartyReset
};
