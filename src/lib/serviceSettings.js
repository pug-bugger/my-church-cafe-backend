/**
 * Service settings: how the counter runs during a service.
 *
 *   - `closingReminders`: times of day ("HH:MM", server-local like everything
 *     else here) at which the terminal pops up "the café is closing". The
 *     counter staff asked for it because nobody watches the clock mid-rush.
 *   - `autoCompleteMinutes`: how long an order stays on the pickup board after
 *     it is marked ready before it counts as picked up on its own, so the
 *     cashiers never have to mark that. 0 turns it off.
 *
 * Stored as JSON in `app_settings` under `service`, like the ticket settings,
 * so no migration of its own. Until an admin saves it the defaults below
 * apply — the times the counter asked for.
 */

const SETTING_KEY = "service";

const DEFAULT_SETTINGS = Object.freeze({
  closingReminders: Object.freeze(["09:50", "12:25"]),
  autoCompleteMinutes: 10,
});

const MAX_REMINDERS = 12;
/** A whole service; past that "picked up" is no longer a guess about pickup. */
const MAX_AUTO_COMPLETE_MINUTES = 240;

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

// Read by the pickup sweep every half minute and by every terminal on launch.
// Single process, and a save replaces the cache, so the TTL only matters if
// someone edits the row by hand.
const CACHE_TTL_MS = 60 * 1000;
let cache = null;

const isMissingTable = (err) => Boolean(err) && err.code === "ER_NO_SUCH_TABLE";

/** "9:5" / "09:50" → "09:50"; anything else → null. */
function normalizeTime(raw) {
  if (typeof raw !== "string") return null;
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(raw.trim());
  if (!match) return null;
  const time = `${match[1].padStart(2, "0")}:${match[2].padStart(2, "0")}`;
  return TIME_PATTERN.test(time) ? time : null;
}

/** Whatever is stored → a complete, well-formed settings object. */
function coerceServiceSettings(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const times = Array.isArray(source.closingReminders)
    ? source.closingReminders
    : DEFAULT_SETTINGS.closingReminders;
  const minutes = Number(source.autoCompleteMinutes);
  return {
    closingReminders: [...new Set(times.map(normalizeTime).filter(Boolean))]
      .sort()
      .slice(0, MAX_REMINDERS),
    autoCompleteMinutes:
      Number.isInteger(minutes) && minutes >= 0 && minutes <= MAX_AUTO_COMPLETE_MINUTES
        ? minutes
        : DEFAULT_SETTINGS.autoCompleteMinutes,
  };
}

/** Validate an admin's body; a 400 for anything malformed rather than saving less. */
function parseServiceSettings(body) {
  const fail = (message) => {
    throw Object.assign(new Error(message), { status: 400 });
  };
  if (!body || typeof body !== "object") fail("Expected a JSON object");
  const { closingReminders, autoCompleteMinutes } = body;
  if (!Array.isArray(closingReminders)) {
    fail("closingReminders must be an array of HH:MM times");
  }
  if (closingReminders.length > MAX_REMINDERS) fail("closingReminders is too long");
  if (closingReminders.some((time) => normalizeTime(time) === null)) {
    fail("closingReminders must hold times like 09:50");
  }
  const minutes = Number(autoCompleteMinutes);
  if (
    !Number.isInteger(minutes) ||
    minutes < 0 ||
    minutes > MAX_AUTO_COMPLETE_MINUTES
  ) {
    fail(
      `autoCompleteMinutes must be a whole number from 0 to ${MAX_AUTO_COMPLETE_MINUTES}`,
    );
  }
  return coerceServiceSettings(body);
}

/** The current settings. Never throws — answers the defaults when unreadable. */
async function readServiceSettings(pool) {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;
  let value = null;
  try {
    const [rows] = await pool.query(
      "SELECT setting_value FROM app_settings WHERE setting_key = ?",
      [SETTING_KEY],
    );
    const stored = rows[0]?.setting_value;
    if (stored) value = coerceServiceSettings(JSON.parse(stored));
  } catch (err) {
    if (!isMissingTable(err) && !(err instanceof SyntaxError)) {
      console.error("Reading service settings failed:", err);
    }
  }
  if (!value) value = coerceServiceSettings(DEFAULT_SETTINGS);
  cache = { value, at: Date.now() };
  return value;
}

/** Save; throws `{ status: 503 }` before `migration_app_settings` has run. */
async function saveServiceSettings(pool, settings) {
  const value = coerceServiceSettings(settings);
  try {
    await pool.query(
      `INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [SETTING_KEY, JSON.stringify(value)],
    );
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    throw Object.assign(
      new Error(
        "Service settings need a database update first: run scripts/migration_app_settings.sql.",
      ),
      { status: 503 },
    );
  }
  cache = { value, at: Date.now() };
  return value;
}

module.exports = {
  DEFAULT_SETTINGS,
  readServiceSettings,
  saveServiceSettings,
  parseServiceSettings,
};
