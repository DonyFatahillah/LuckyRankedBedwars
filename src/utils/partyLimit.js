const fs = require('fs');
const path = require('path');

const LIMIT_PATH = path.join(__dirname, '../../data/partyLimit.json');
const LEGACY_LIMIT_PATH = path.join(__dirname, '../../data/partylimit.json');
const DEFAULT_PARTY_LIMIT = 2;

function getGlobalPartyLimit() {
  // Prefer the file written by /party setlimit. Support the old lowercase name
  // when upgrading a Linux installation that only has that file.
  const file = fs.existsSync(LIMIT_PATH) ? LIMIT_PATH : LEGACY_LIMIT_PATH;
  if (!fs.existsSync(file)) return DEFAULT_PARTY_LIMIT;
  try {
    const { limit } = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (Number.isSafeInteger(limit) && limit >= 1) return limit;
    console.error('[PartyLimit] Invalid global limit; using default:', DEFAULT_PARTY_LIMIT);
  } catch (err) {
    console.error('[PartyLimit] Failed to load global limit:', err);
  }
  return DEFAULT_PARTY_LIMIT;
}

function setGlobalPartyLimit(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError('Party limit must be a positive integer.');
  }
  fs.writeFileSync(LIMIT_PATH, JSON.stringify({ limit }, null, 2));
}

module.exports = { getGlobalPartyLimit, setGlobalPartyLimit };
