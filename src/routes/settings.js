const express = require("express");
const { getPool } = require("../config/db");
const { authMiddleware, requireRole } = require("../middleware/auth");
const { emitProductEvent } = require("../utils/productEvents");
const { asyncHandler } = require("../utils/asyncHandler");
const {
  readTicketSettings,
  saveTicketSettings,
  parseTicketSettings,
} = require("../lib/ticketSettings");
const {
  readServiceSettings,
  saveServiceSettings,
  parseServiceSettings,
} = require("../lib/serviceSettings");

const router = express.Router();

const MENU_NOTE_KEY = "menu_note";

/** Long enough for a few lines of small print, short enough to stay small print. */
const MENU_NOTE_MAX_LENGTH = 1000;

/**
 * The backend redeploys on a push while migrations run by hand, so the table
 * may not exist yet. Reading then answers "no note" — the menu must not go
 * down over a line of small print.
 */
function isMissingTable(err) {
  return Boolean(err) && err.code === "ER_NO_SUCH_TABLE";
}

// Public: the note printed under the menu board. Guests read the board too.
router.get(
  "/menu-note",
  asyncHandler(async (_req, res) => {
    try {
      const [rows] = await getPool().query(
        "SELECT setting_value FROM app_settings WHERE setting_key = ?",
        [MENU_NOTE_KEY],
      );
      res.json({ note: rows[0]?.setting_value ?? "" });
    } catch (err) {
      if (!isMissingTable(err)) throw err;
      res.json({ note: "" });
    }
  }),
);

// Admin: replace the note. An empty string clears it.
router.put(
  "/menu-note",
  authMiddleware,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const raw = req.body?.note;
    if (raw !== undefined && raw !== null && typeof raw !== "string") {
      return res.status(400).json({ error: "note must be a string" });
    }
    const note = (raw ?? "").trim();
    if (note.length > MENU_NOTE_MAX_LENGTH) {
      return res.status(400).json({
        error: `note must be at most ${MENU_NOTE_MAX_LENGTH} characters`,
      });
    }

    try {
      await getPool().query(
        `INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
        [MENU_NOTE_KEY, note],
      );
    } catch (err) {
      if (!isMissingTable(err)) throw err;
      return res.status(503).json({
        error:
          "The menu note needs a database update first: run scripts/migration_app_settings.sql.",
      });
    }

    // Every client already refetches the menu on product:updated, so the note
    // rides along with it instead of needing an event of its own.
    emitProductEvent(req.app.get("io"), "product:updated", { menuNote: true });
    res.json({ note });
  }),
);

// Staff: what the kitchen ticket prints. The print agent (an admin or personal
// account) reads it before every ticket; see src/lib/ticketSettings.js.
router.get(
  "/ticket",
  authMiddleware,
  requireRole("admin", "personal"),
  asyncHandler(async (_req, res) => {
    res.json(await readTicketSettings(getPool()));
  }),
);

// Admin: replace the ticket settings. Body: { readyItems, categoryIds, productIds }.
router.put(
  "/ticket",
  authMiddleware,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const settings = parseTicketSettings(req.body);
    let saved;
    try {
      saved = await saveTicketSettings(getPool(), settings);
    } catch (err) {
      // Answered here: the global handler hides 5xx messages in production,
      // and this one tells the admin exactly what to run.
      if (err.status !== 503) throw err;
      return res.status(503).json({ error: err.message });
    }
    // Open queues re-read their orders, whose lines carry `ready_to_serve`.
    emitProductEvent(req.app.get("io"), "product:updated", { ticket: true });
    res.json(saved);
  }),
);

// Staff: closing-reminder times and how long a ready order waits before it
// counts as picked up; see src/lib/serviceSettings.js.
router.get(
  "/service",
  authMiddleware,
  requireRole("admin", "personal"),
  asyncHandler(async (_req, res) => {
    res.json(await readServiceSettings(getPool()));
  }),
);

// Admin: replace them. Body: { closingReminders: ["09:50"], autoCompleteMinutes }.
router.put(
  "/service",
  authMiddleware,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const settings = parseServiceSettings(req.body);
    let saved;
    try {
      saved = await saveServiceSettings(getPool(), settings);
    } catch (err) {
      if (err.status !== 503) throw err;
      return res.status(503).json({ error: err.message });
    }
    // Terminals re-read the times every ten minutes and on coming back to the
    // foreground, and the pickup sweep reads them each tick — no event needed.
    res.json(saved);
  }),
);

module.exports = router;
