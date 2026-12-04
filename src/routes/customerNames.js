const express = require("express");
const { getPool } = require("../config/db");
const { authMiddleware, requireRole } = require("../middleware/auth");
const { asyncHandler } = require("../utils/asyncHandler");
const { searchCustomerNames, forgetCustomerName } = require("../lib/customerNames");

const router = express.Router();

/** Upper bound on `limit` — a dropdown under a text field, not a report. */
const MAX_LIMIT = 20;

// Staff: names to suggest while typing "Customer name" on the terminal.
// Names are added by POST /api/orders, not here. GET ?q=<typed>&limit=<n>.
router.get(
  "/",
  authMiddleware,
  requireRole("admin", "personal"),
  asyncHandler(async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q : "";
    const requested = Number.parseInt(String(req.query.limit ?? ""), 10);
    const limit =
      Number.isFinite(requested) && requested > 0
        ? Math.min(requested, MAX_LIMIT)
        : 8;
    const names = await searchCustomerNames(
      getPool(),
      req.user.organization_id,
      q,
      limit,
    );
    res.json(names);
  }),
);

// Staff: remove a suggestion (a misspelt or test name). DELETE ?name=<name>.
// Past orders keep the name they were placed with; only the suggestion goes.
router.delete(
  "/",
  authMiddleware,
  requireRole("admin", "personal"),
  asyncHandler(async (req, res) => {
    const name = typeof req.query.name === "string" ? req.query.name : "";
    if (!name.trim()) {
      return res.status(400).json({ error: "name query parameter is required" });
    }
    const removed = await forgetCustomerName(
      getPool(),
      req.user.organization_id,
      name,
    );
    if (!removed) return res.status(404).json({ error: "Name not found" });
    res.status(204).send();
  }),
);

module.exports = router;
