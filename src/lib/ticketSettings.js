/**
 * Ticket printing: which order lines the barista has to make, and what the
 * kitchen ticket does with the rest.
 *
 * Some things are handed over at the counter the moment they are rung up — a
 * bottle of water, a juice, a slice of cake — and the barista gains nothing by
 * reading them off the ticket. An admin marks those as "ready to serve", by
 * whole category (Dessert, or a drink subtype like "Other drinks") or by single
 * product (Water), and chooses what the ticket does with them:
 *
 *   - "separate": print everything, but the lines to make come first and stand
 *     out, and ready-to-serve lines sit under their own heading below.
 *   - "skip": print only the lines to make. An order with nothing to make
 *     prints no ticket at all.
 *
 * Stored as JSON in `app_settings` under `ticket_printing`, so no migration of
 * its own. Until an admin saves it, the top-level Dessert category counts as
 * ready to serve: the bar screens already left desserts off on that rule
 * before it became a setting, and this keeps them doing so.
 */

const SETTING_KEY = "ticket_printing";

const READY_ITEMS_MODES = ["separate", "skip"];

const DEFAULT_SETTINGS = Object.freeze({
  readyItems: "separate",
  categoryIds: [],
  productIds: [],
});

/** Plenty for a cafe menu; stops a runaway client storing megabytes. */
const MAX_IDS = 2000;

// The settings are read on every order list (the boards poll every 5 s), so
// they are kept in memory. The backend runs as a single process and a save
// replaces the cache, so the TTL only matters if someone edits the row by hand.
const CACHE_TTL_MS = 60 * 1000;
let cache = null;

function isMissingTable(err) {
  return Boolean(err) && err.code === "ER_NO_SUCH_TABLE";
}

function toIdList(value) {
  if (!Array.isArray(value)) return [];
  const ids = new Set();
  for (const raw of value) {
    const id = Number(raw);
    if (Number.isInteger(id) && id > 0) ids.add(id);
  }
  return [...ids].sort((a, b) => a - b);
}

/** Whatever is stored (or sent) → a complete, well-formed settings object. */
function coerceTicketSettings(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    readyItems: READY_ITEMS_MODES.includes(source.readyItems)
      ? source.readyItems
      : DEFAULT_SETTINGS.readyItems,
    categoryIds: toIdList(source.categoryIds),
    productIds: toIdList(source.productIds),
  };
}

/**
 * Validate a body sent by an admin. Throws a 400 for anything malformed rather
 * than quietly dropping it, so a client bug shows up instead of saving less
 * than the admin ticked.
 */
function parseTicketSettings(body) {
  const fail = (message) => {
    throw Object.assign(new Error(message), { status: 400 });
  };
  if (!body || typeof body !== "object") fail("Expected a JSON object");
  if (!READY_ITEMS_MODES.includes(body.readyItems)) {
    fail(`readyItems must be one of: ${READY_ITEMS_MODES.join(", ")}`);
  }
  for (const key of ["categoryIds", "productIds"]) {
    const list = body[key] ?? [];
    if (!Array.isArray(list)) fail(`${key} must be an array of ids`);
    if (list.length > MAX_IDS) fail(`${key} is too long`);
    if (list.some((id) => !Number.isInteger(Number(id)) || Number(id) <= 0)) {
      fail(`${key} must hold positive integer ids`);
    }
  }
  return coerceTicketSettings(body);
}

/**
 * The current settings. Never throws: before `migration_app_settings` runs, or
 * with an unreadable row, it answers the defaults — the ticket must never stop
 * printing over a preference.
 */
async function readTicketSettings(pool) {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;
  let value = null;
  try {
    const [rows] = await pool.query(
      "SELECT setting_value FROM app_settings WHERE setting_key = ?",
      [SETTING_KEY],
    );
    const stored = rows[0]?.setting_value;
    if (stored) value = coerceTicketSettings(JSON.parse(stored));
  } catch (err) {
    if (!isMissingTable(err) && !(err instanceof SyntaxError)) {
      console.error("Reading ticket settings failed:", err);
    }
  }
  if (!value) value = await defaultSettings(pool);
  cache = { value, at: Date.now() };
  return value;
}

/** Never saved yet: desserts are ready to serve, as the bar screens always had it. */
async function defaultSettings(pool) {
  try {
    const [rows] = await pool.query(
      "SELECT id FROM categories WHERE parent_id IS NULL AND LOWER(name) = 'dessert'",
    );
    return coerceTicketSettings({
      ...DEFAULT_SETTINGS,
      categoryIds: rows.map((row) => row.id),
    });
  } catch (err) {
    console.error("Reading the Dessert category failed:", err);
    return { ...DEFAULT_SETTINGS };
  }
}

/** Save; throws `{ status: 503 }` before `migration_app_settings` has run. */
async function saveTicketSettings(pool, settings) {
  const value = coerceTicketSettings(settings);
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
        "Ticket settings need a database update first: run scripts/migration_app_settings.sql.",
      ),
      { status: 503 },
    );
  }
  cache = { value, at: Date.now() };
  return value;
}

/**
 * Is this order line handed over without preparation? Matches the product
 * itself, its own category (a subtype such as "Other drinks") or that
 * category's parent (a top-level one such as "Dessert").
 *
 * `item` needs `product_id`, `category_id` and `parent_category_id`; a line
 * whose product has been deleted matches nothing and stays "to make".
 */
function isReadyToServe(item, settings) {
  const ids = [item.category_id, item.parent_category_id]
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0);
  return (
    settings.productIds.includes(Number(item.product_id)) ||
    ids.some((id) => settings.categoryIds.includes(id))
  );
}

/** Sets `ready_to_serve` on every item, in place. */
function markReadyToServe(items, settings) {
  for (const item of items ?? []) {
    item.ready_to_serve = isReadyToServe(item, settings);
  }
  return items;
}

module.exports = {
  DEFAULT_SETTINGS,
  READY_ITEMS_MODES,
  readTicketSettings,
  saveTicketSettings,
  parseTicketSettings,
  isReadyToServe,
  markReadyToServe,
};
