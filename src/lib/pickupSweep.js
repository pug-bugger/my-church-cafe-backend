/**
 * Picked up on its own: an order marked ready leaves the pickup board by
 * itself after the service settings' `autoCompleteMinutes`, by turning
 * `completed`. The counter asked for this — in a rush nobody has a free hand
 * to mark a cup as collected, so ready orders piled up on the TV.
 *
 * When each order became ready is kept in memory, not in the database. The
 * backend runs as one process (PM2 fork mode — Socket.IO rooms already depend
 * on that), and the only cost of a restart is that orders already ready start
 * their wait again, so they stay up a little longer. That buys a feature with
 * no migration to run by hand.
 *
 * Every tick re-reads which orders are ready, so an order that became ready
 * some other way (or before a restart) is still swept, and one completed or
 * cancelled by hand meanwhile is simply dropped.
 */
const { getPool } = require("../config/db");
const { emitOrderEvent } = require("../utils/orderEvents");
const { readServiceSettings } = require("./serviceSettings");

const TICK_MS = 30 * 1000;

/** order id → when it was marked ready (ms). */
const readySince = new Map();
let timer = null;
let running = false;

/** Called by the status route the moment an order is marked ready. */
function markReady(orderId) {
  readySince.set(Number(orderId), Date.now());
}

/** Called when an order leaves `ready` by hand. */
function forget(orderId) {
  readySince.delete(Number(orderId));
}

async function sweep(io) {
  if (running) return;
  running = true;
  try {
    const pool = getPool();
    // `*`: `customer_user_id` only exists once the card migration has run.
    const [rows] = await pool.query("SELECT * FROM orders WHERE status = 'ready'");

    const now = Date.now();
    const current = new Set();
    for (const row of rows) {
      const id = Number(row.id);
      current.add(id);
      if (!readySince.has(id)) readySince.set(id, now);
    }
    for (const id of readySince.keys()) {
      if (!current.has(id)) readySince.delete(id);
    }

    const { autoCompleteMinutes } = await readServiceSettings(pool);
    if (!autoCompleteMinutes) return;
    const cutoff = now - autoCompleteMinutes * 60 * 1000;
    const due = rows.filter((row) => readySince.get(Number(row.id)) <= cutoff);
    if (!due.length) return;

    // `AND status = 'ready'`: an order completed or cancelled by hand since the
    // read above keeps what staff chose.
    const [result] = await pool.query(
      "UPDATE orders SET status = 'completed' WHERE status = 'ready' AND id IN (?)",
      [due.map((row) => row.id)],
    );
    if (!result.affectedRows) return;

    const [stillReady] = await pool.query(
      "SELECT id FROM orders WHERE status = 'ready' AND id IN (?)",
      [due.map((row) => row.id)],
    );
    const skipped = new Set(stillReady.map((row) => Number(row.id)));
    for (const order of due) {
      const id = Number(order.id);
      if (skipped.has(id)) continue;
      readySince.delete(id);
      emitOrderEvent(io, [order.user_id, order.customer_user_id], "order:statusUpdated", {
        id,
        userId: Number(order.user_id),
        status: "completed",
        auto: true,
      });
    }
  } catch (err) {
    // Best-effort, like printing: a failed tick is retried on the next one.
    console.error("Pickup sweep failed:", err.message || err);
  } finally {
    running = false;
  }
}

/** Start sweeping; safe to call once at boot. */
function start(io) {
  if (timer) return;
  timer = setInterval(() => void sweep(io), TICK_MS);
  timer.unref?.();
  void sweep(io);
}

module.exports = { start, markReady, forget, sweep };
