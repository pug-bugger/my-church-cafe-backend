const express = require("express");
const { getPool, withTransaction } = require("../config/db");
const { authMiddleware, requireRole } = require("../middleware/auth");
const { buildKitchenTicket, hasAnythingToPrint } = require("../lib/escpos");
const {
  readTicketSettings,
  markReadyToServe,
} = require("../lib/ticketSettings");
const { asyncHandler } = require("../utils/asyncHandler");
const { emitOrderEvent } = require("../utils/orderEvents");
const { customerCardsEnabled, findUserByCard } = require("../lib/customerCard");
const { notifyUser } = require("../lib/pushClient");
const { rememberCustomerName } = require("../lib/customerNames");
const pickupSweep = require("../lib/pickupSweep");
const { hasOptionTranslations } = require("../utils/drinkOptionsForProducts");

const router = express.Router();

const isStaffRole = (role) => role === "admin" || role === "personal";

/**
 * Push the customer an order is for, without holding up the response.
 *
 * Only the moments a customer has to act on get a push: the order is ready,
 * or it will not be made (cancelled or deleted). Everything else, including
 * "order received", reaches an open app through the socket. Nobody is pushed
 * about a change they made themselves.
 */
function notifyCustomer(req, order, key, orderNumber) {
  const customerId = order.customer_user_id;
  if (customerId == null || Number(customerId) === Number(req.user.id)) return;
  void notifyUser(
    customerId,
    key,
    { number: `#${orderNumber ?? order.id}` },
    { orderId: Number(order.id) },
  );
}

// Public "active orders" board for an organization — no login required.
// Returns orders that are still in flight (not yet completed or cancelled).
router.get("/public", async (req, res, next) => {
  try {
    const organizationName =
      typeof req.query.organization === "string"
        ? req.query.organization.trim()
        : "";
    if (!organizationName) {
      return res
        .status(400)
        .json({ error: "organization query parameter is required" });
    }

    const pool = getPool();
    const [orgRows] = await pool.query(
      "SELECT id FROM organizations WHERE name = ? LIMIT 1",
      [organizationName],
    );
    if (!orgRows.length) {
      return res.status(404).json({ error: "Organization not found" });
    }

    const [orders] = await pool.query(
      `SELECT o.*, ${orderNumberSubquery}
       FROM orders o
       WHERE o.organization_id = ?
         AND o.status IN ('pending', 'preparing', 'ready')
       ORDER BY o.created_at DESC`,
      [orgRows[0].id],
    );
    const withItems = await attachOrderItems(pool, orders);
    return res.json(withItems);
  } catch (err) {
    return next(err);
  }
});

router.use(authMiddleware);

let cachedOrderItemProductColumn = null;

const getOrderItemProductColumn = async (pool) => {
  if (cachedOrderItemProductColumn) return cachedOrderItemProductColumn;
  const [cols] = await pool.query(
    "SHOW COLUMNS FROM order_items LIKE 'product_id'",
  );
  cachedOrderItemProductColumn = cols.length ? "product_id" : "product_item_id";
  return cachedOrderItemProductColumn;
};

/** Attach product_item_options[] to each order item (for barista UI). */
async function enrichItemsWithOptions(pool, items) {
  if (!items.length) return;
  const itemIds = items.map((row) => row.id);
  let opts = [];
  const withPrice = await hasOptionPriceColumn(pool);
  try {
    const [rows] = await pool.query(
      `SELECT id, order_item_id, drink_option_definition_id,
              option_definition_name, option_value_name
              ${withPrice ? ", extra_price" : ""}
       FROM order_item_options
       WHERE order_item_id IN (?)
       ORDER BY id ASC`,
      [itemIds],
    );
    opts = rows;
  } catch (err) {
    if (err && err.code === "ER_NO_SUCH_TABLE") {
      for (const item of items) {
        item.product_item_options = [];
      }
      return;
    }
    throw err;
  }
  const byItem = new Map();
  for (const o of opts) {
    if (!byItem.has(o.order_item_id)) byItem.set(o.order_item_id, []);
    byItem.get(o.order_item_id).push({
      id: o.id,
      // Which question this answers — what lets a client reopen the line in
      // the terminal with the same answers when the order is edited.
      option_definition_id: o.drink_option_definition_id ?? null,
      option_definition_name: o.option_definition_name,
      option_value_name: o.option_value_name,
      // What this option added to the line when the order was placed — not what
      // it would cost today.
      extra_price: Number(o.extra_price ?? 0),
    });
  }
  for (const item of items) {
    item.product_item_options = byItem.get(item.id) || [];
  }
}

/**
 * Attach checkbox_options[] — every checkbox the item's product offers — so the
 * kitchen ticket can tell a ticked checkbox (printed as its bare name) from a
 * value-style option (printed as "Name: value").
 * Print-path only; the barista UI keeps showing just the selected options.
 */
async function attachCheckboxDefinitions(pool, items) {
  if (!items?.length) return;
  const productIds = [
    ...new Set(items.map((item) => item.product_id).filter(Boolean)),
  ];
  if (!productIds.length) return;
  let rows = [];
  try {
    const [found] = await pool.query(
      `SELECT pdo.product_id, d.name
         FROM product_drink_options pdo
         JOIN drink_option_definitions d ON d.id = pdo.option_definition_id
        WHERE pdo.product_id IN (?) AND d.type = 'checkbox'
        ORDER BY pdo.sort_order ASC, d.sort_order ASC, d.id ASC`,
      [productIds],
    );
    rows = found;
  } catch (err) {
    if (err && err.code === "ER_NO_SUCH_TABLE") return;
    throw err;
  }
  const byProduct = new Map();
  for (const row of rows) {
    if (!byProduct.has(row.product_id)) byProduct.set(row.product_id, []);
    byProduct.get(row.product_id).push({ name: row.name });
  }
  for (const item of items) {
    item.checkbox_options = byProduct.get(item.product_id) || [];
  }
}

let cachedOptionPriceColumn = null;

/**
 * Whether `order_item_options.extra_price` exists yet.
 *
 * The backend redeploys automatically on a push to `prod` while migrations are
 * run by hand, so a deploy can land before `migration_order_item_option_price`
 * does. Without this check that window would 500 on every order. Same runtime
 * detection the `product_id` rename uses above.
 */
const hasOptionPriceColumn = async (conn) => {
  if (cachedOptionPriceColumn !== null) return cachedOptionPriceColumn;
  try {
    const [cols] = await conn.query(
      "SHOW COLUMNS FROM order_item_options LIKE 'extra_price'",
    );
    cachedOptionPriceColumn = cols.length > 0;
  } catch (err) {
    if (err && err.code === "ER_NO_SUCH_TABLE") {
      cachedOptionPriceColumn = false;
    } else {
      throw err;
    }
  }
  return cachedOptionPriceColumn;
};

const normalizeLabel = (value) => String(value).trim().toLowerCase();

/**
 * Resolve every item's selected options into priced rows, reading each price
 * from the database.
 *
 * The client sends only *which* option was picked, never what it costs, so this
 * is the only place an order's surcharges are decided. Sets two fields on each
 * normalized item: `optionRows` (ready to INSERT) and `surcharge` (the per-unit
 * sum to add to the line price).
 *
 * A selection that matches no value row prices at 0 and is still recorded — a
 * stale client must never be able to fail order taking.
 */
async function attachOptionPricing(conn, normalizedItems) {
  for (const item of normalizedItems) {
    item.optionRows = [];
    item.surcharge = 0;
  }

  const entriesByItem = normalizedItems.map((item) => {
    const selected = item.selectedOptions;
    if (!selected || typeof selected !== "object" || Array.isArray(selected)) {
      return [];
    }
    return Object.entries(selected).filter(
      ([, v]) => v != null && String(v).length > 0,
    );
  });

  const defIds = [
    ...new Set(
      entriesByItem
        .flat()
        .map(([k]) => Number.parseInt(String(k), 10))
        .filter((n) => Number.isFinite(n) && n > 0),
    ),
  ];
  if (!defIds.length) return;

  let defs = [];
  let values = [];
  try {
    const [defRows] = await conn.query(
      `SELECT id, name, type, checkbox_extra_price
         FROM drink_option_definitions WHERE id IN (?)`,
      [defIds],
    );
    defs = defRows;
    const withTranslations = await hasOptionTranslations(conn);
    const [valueRows] = await conn.query(
      `SELECT option_definition_id, label, extra_price
              ${withTranslations ? ", label_lt, label_ru" : ""}
         FROM drink_option_values
        WHERE option_definition_id IN (?)
        ORDER BY sort_order ASC, id ASC`,
      [defIds],
    );
    values = valueRows;
  } catch (err) {
    // No options tables on this install: everything stays at 0.
    if (err && err.code === "ER_NO_SUCH_TABLE") return;
    throw err;
  }

  const defById = new Map(defs.map((d) => [d.id, d]));
  // Selections arrive as labels rather than value ids, so price lookup is by
  // label. `ORDER BY sort_order, id` above makes a duplicate label deterministic
  // — first one wins — rather than whichever row the engine happened to return.
  //
  // A choice is also found by its Lithuanian or Russian label, and is then
  // recorded under its English one: the kitchen ticket and the order history
  // always read in English, whatever language the terminal was showing. Clients
  // send the English label anyway — this is the backstop. The English label is
  // indexed first, so it wins over a translation that happens to match another
  // choice's English text.
  const valueByDefAndLabel = new Map();
  for (const field of ["label", "label_lt", "label_ru"]) {
    for (const v of values) {
      if (!v[field]) continue;
      const key = `${v.option_definition_id}:${normalizeLabel(v[field])}`;
      if (!valueByDefAndLabel.has(key)) {
        valueByDefAndLabel.set(key, {
          label: v.label,
          price: Number(v.extra_price ?? 0),
        });
      }
    }
  }

  normalizedItems.forEach((item, index) => {
    for (const [defIdStr, rawVal] of entriesByItem[index]) {
      const defId = Number.parseInt(String(defIdStr), 10);
      if (!Number.isFinite(defId) || defId <= 0) continue;
      const def = defById.get(defId);
      if (!def) continue;
      const val = String(rawVal);

      if (def.type === "checkbox") {
        // An unticked box is not recorded at all, so "no row" reads as No.
        if (val !== "true") continue;
        const price = Number(def.checkbox_extra_price ?? 0);
        item.optionRows.push([defId, def.name, "Yes", price]);
        item.surcharge += price;
      } else {
        const match = valueByDefAndLabel.get(`${defId}:${normalizeLabel(val)}`);
        const price = match?.price ?? 0;
        item.optionRows.push([defId, def.name, match?.label ?? val, price]);
        item.surcharge += price;
      }
    }
  });
}

async function persistOptionsForNewOrder(conn, newOrderId, normalizedItems) {
  const withPrice = await hasOptionPriceColumn(conn);
  const [orderItemRows] = await conn.query(
    "SELECT id FROM order_items WHERE order_id = ? ORDER BY id ASC",
    [newOrderId],
  );
  const rows = [];
  for (let i = 0; i < normalizedItems.length; i += 1) {
    const row = orderItemRows[i];
    if (!row) break;
    for (const [defId, defName, valueName, price] of
      normalizedItems[i].optionRows ?? []) {
      rows.push(
        withPrice
          ? [row.id, defId, defName, valueName, price]
          : [row.id, defId, defName, valueName],
      );
    }
  }
  if (!rows.length) return;
  const columns = withPrice
    ? "(order_item_id, drink_option_definition_id, option_definition_name, option_value_name, extra_price)"
    : "(order_item_id, drink_option_definition_id, option_definition_name, option_value_name)";
  try {
    await conn.query(
      `INSERT INTO order_item_options ${columns} VALUES ?`,
      [rows],
    );
  } catch (err) {
    if (err && err.code === "ER_NO_SUCH_TABLE") return;
    throw err;
  }
}

/**
 * The order lines a client sent, in one shape. Accepts every spelling the
 * clients have used over time (`productId`, `product_id`, `product.id`, …).
 */
function normalizeOrderItems(items) {
  return items.map((item) => {
    const quantity = Math.max(1, Number(item.quantity || 1));
    const productId =
      item.product_id ??
      item.productId ??
      item.product?.id ??
      (typeof item.product === "number" ? item.product : null);
    const rawOpts =
      item.selectedOptions ?? item.selected_options ?? item.options ?? {};
    const selectedOptions =
      rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts)
        ? rawOpts
        : {};
    const comment = typeof item.comment === "string" ? item.comment.trim() : null;
    return {
      quantity,
      productId,
      selectedOptions,
      comment: comment || null,
    };
  });
}

/**
 * Set each line's `unitPrice` from the product's base price plus the option
 * surcharges `attachOptionPricing` already worked out, and return the total.
 * `order_items.price` is the *unit* rate including those surcharges, which is
 * what keeps the recalculation on item removal and the reports' unit/line
 * columns correct. Throws 400 on a product that does not exist.
 */
async function priceOrderLines(conn, normalizedItems) {
  const productIds = normalizedItems
    .map((it) => it.productId)
    .filter((id) => Number.isFinite(Number(id)));
  if (productIds.length !== normalizedItems.length) {
    throw Object.assign(new Error("Invalid product"), { status: 400 });
  }
  const [productRows] = await conn.query(
    "SELECT id, base_price FROM products WHERE id IN (?)",
    [productIds],
  );
  const basePriceById = new Map(
    productRows.map((row) => [row.id, Number(row.base_price || 0)]),
  );
  let total = 0;
  for (const it of normalizedItems) {
    const basePrice = basePriceById.get(Number(it.productId));
    if (basePrice === undefined) {
      throw Object.assign(new Error("Invalid product"), { status: 400 });
    }
    it.unitPrice = basePrice + (it.surcharge ?? 0);
    total += it.unitPrice * it.quantity;
  }
  return total;
}

/** Write priced lines (and their options) under an order. */
async function insertOrderLines(conn, orderId, normalizedItems) {
  const orderItemValues = normalizedItems.map((it) => [
    orderId,
    it.productId,
    it.quantity,
    it.unitPrice,
    it.comment,
  ]);
  await conn.query(
    "INSERT INTO order_items (order_id, product_id, quantity, price, comment) VALUES ?",
    [orderItemValues],
  );
  await persistOptionsForNewOrder(conn, orderId, normalizedItems);
}

const attachOrderItems = async (pool, orders) => {
  if (!orders.length) return orders;
  const orderIds = orders.map((order) => order.id);
  const [items] = await pool.query(
    `SELECT oi.id, oi.order_id, oi.product_id, oi.quantity, oi.price, oi.comment,
                  p.name AS product_item_name,
                  COALESCE(parent_cat.name, cat.name) AS category_name,
                  p.category_id, cat.parent_id AS parent_category_id
           FROM order_items oi
           LEFT JOIN products p ON oi.product_id = p.id
           LEFT JOIN categories cat ON p.category_id = cat.id
           LEFT JOIN categories parent_cat ON cat.parent_id = parent_cat.id
           WHERE oi.order_id IN (?)`,
    [orderIds],
  );
  await enrichItemsWithOptions(pool, items);
  markReadyToServe(items, await readTicketSettings(pool));
  const itemsByOrder = new Map();
  for (const item of items) {
    if (!itemsByOrder.has(item.order_id)) itemsByOrder.set(item.order_id, []);
    itemsByOrder.get(item.order_id).push(item);
  }
  return orders.map((order) => ({
    ...order,
    items: itemsByOrder.get(order.id) || [],
  }));
};

// Create order from items: [{ quantity, product: { id } }]
router.post("/", async (req, res, next) => {
  try {
    const orderPayload = req.body?.order ?? req.body ?? {};
    const items = orderPayload.order_items ?? orderPayload.items ?? [];

    if (!Array.isArray(items) || items.length === 0) {
      return res
        .status(400)
        .json({ error: "order without items is not allowed" });
    }

    const orderComment = typeof orderPayload.comment === "string" ? orderPayload.comment.trim() : null;
    const typedCustomerName = typeof orderPayload.customer_name === "string" ? orderPayload.customer_name.trim() || null : null;

    // Who the order is for. Staff attach a customer by scanning their card;
    // anyone else ordering for themselves is their own customer. Before the
    // card migration runs there is nowhere to record it, and the order is
    // taken exactly as it was before.
    const linkCustomers = await customerCardsEnabled(getPool());
    let customerUserId = null;
    let customerName = typedCustomerName;
    if (linkCustomers) {
      const card = orderPayload.customer_card;
      if (isStaffRole(req.user.role) && typeof card === "string" && card.trim()) {
        const customer = await findUserByCard(getPool(), card);
        if (!customer) {
          return res.status(400).json({ error: "Customer card not recognised" });
        }
        customerUserId = customer.id;
        customerName = typedCustomerName ?? customer.name;
      } else if (!isStaffRole(req.user.role)) {
        customerUserId = req.user.id;
      }
    }

    const insertOrder = (conn, total) =>
      linkCustomers
        ? conn.query(
            "INSERT INTO orders (user_id, customer_user_id, organization_id, total, status, comment, customer_name) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [req.user.id, customerUserId, req.user.organization_id ?? null, total, "pending", orderComment, customerName],
          )
        : conn.query(
            "INSERT INTO orders (user_id, organization_id, total, status, comment, customer_name) VALUES (?, ?, ?, ?, ?, ?)",
            [req.user.id, req.user.organization_id ?? null, total, "pending", orderComment, customerName],
          );

    const created = await withTransaction(async (conn) => {
      const productColumn = await getOrderItemProductColumn(conn);

      const normalizedItems = normalizeOrderItems(items);

      // Price the options before any money is worked out: the surcharges are
      // part of the line rate, not something added afterwards.
      await attachOptionPricing(conn, normalizedItems);

      if (productColumn === "product_id") {
        const total = await priceOrderLines(conn, normalizedItems);
        const [orderRes] = await insertOrder(conn, total);
        const newOrderId = orderRes.insertId;
        await insertOrderLines(conn, newOrderId, normalizedItems);
        return { id: newOrderId, total };
      }

      const candidateItemIds = normalizedItems.map(() => []);
      const missingProductIds = normalizedItems
        .filter(
          (_it, idx) =>
            !Number.isFinite(Number(candidateItemIds[idx])) &&
            Number.isFinite(Number(normalizedItems[idx].productId)),
        )
        .map((it) => it.productId);
      const fallbackByProductId = new Map();
      if (missingProductIds.length) {
        const [fallbackRows] = await conn.query(
          "SELECT id, product_id, base_price FROM products WHERE product_id IN (?) ORDER BY id ASC",
          [missingProductIds],
        );
        for (const row of fallbackRows) {
          if (!fallbackByProductId.has(row.product_id)) {
            fallbackByProductId.set(row.product_id, {
              id: row.id,
              price: Number(row.base_price || 0),
            });
          }
        }
      }
      const finalItemIds = candidateItemIds.map((id, idx) => {
        if (Number.isFinite(Number(id))) return Number(id);
        const productId = normalizedItems[idx].productId;
        const fallback = fallbackByProductId.get(productId);
        return fallback?.id ?? null;
      });

      if (finalItemIds.some((id) => !Number.isFinite(Number(id)))) {
        throw Object.assign(new Error("Invalid product_id"), {
          status: 400,
        });
      }

      const [rows] = await conn.query(
        "SELECT id, base_price FROM products WHERE id IN (?)",
        [finalItemIds],
      );
      const basePriceById = new Map(
        rows.map((r) => [r.id, Number(r.base_price || 0)]),
      );

      // Calculate total — unit rate including this line's surcharges, as above.
      let total = 0;
      for (let i = 0; i < normalizedItems.length; i += 1) {
        const it = normalizedItems[i];
        const primaryId = finalItemIds[i];
        const basePrice = basePriceById.get(primaryId);
        if (basePrice === undefined) {
          throw Object.assign(new Error("Price not found for product_id"), {
            status: 400,
          });
        }
        it.unitPrice = basePrice + (it.surcharge ?? 0);
        total += it.unitPrice * it.quantity;
      }

      const [orderRes] = await insertOrder(conn, total);
      const newOrderId = orderRes.insertId;

      const orderItemValues = normalizedItems.map((it, idx) => {
        const primaryId = finalItemIds[idx];
        return [newOrderId, primaryId, it.quantity, it.unitPrice, it.comment];
      });
      await conn.query(
        "INSERT INTO order_items (order_id, product_item_id, quantity, price, comment) VALUES ?",
        [orderItemValues],
      );

      await persistOptionsForNewOrder(conn, newOrderId, normalizedItems);

      return { id: newOrderId, total };
    });

    // Realtime event
    const io = req.app.get("io");
    emitOrderEvent(io, [req.user.id, customerUserId], "order:created", {
      id: created.id,
      userId: req.user.id,
      total: created.total,
      status: "pending",
    });

    // A name staff typed becomes a suggestion for the next order. Not awaited
    // and never throws — like printing, it must not hold up or fail the order.
    if (isStaffRole(req.user.role) && typedCustomerName) {
      void rememberCustomerName(
        getPool(),
        req.user.organization_id,
        typedCustomerName,
      );
    }

    // Best-effort kitchen ticket print — must never fail order creation.
    const sent = await printKitchenTicket(req, created.id);
    if (!sent) {
      io?.to("staff").emit("printer:unavailable", { orderId: created.id });
    }

    return res.status(201).json({ id: created.id });
  } catch (err) {
    return next(err);
  }
});

/**
 * Print one order's kitchen ticket on the backend's own network printer.
 * Best-effort: resolves false — never rejects — when it could not be printed.
 * `banner` is a line over the headline, e.g. for a changed order.
 *
 * Resolves true without printing when the ticket settings leave nothing for
 * the barista (every line ready to serve, and those are skipped) — there is
 * nothing to write down by hand either. An edit always prints (`always`): the
 * first ticket may still be on the bar and has to be replaced.
 */
async function printKitchenTicket(req, orderId, { banner, always = false } = {}) {
  try {
    const pool = getPool();
    // With the day's number: the ticket always leads with it.
    const [orderRows] = await pool.query(
      `SELECT o.*, ${orderNumberSubquery} FROM orders o WHERE o.id = ?`,
      [orderId],
    );
    const [orderWithItems] = await attachOrderItems(pool, orderRows);
    if (!orderWithItems) return false;
    const { readyItems } = await readTicketSettings(pool);
    if (!always && !hasAnythingToPrint(orderWithItems.items, readyItems)) {
      return true;
    }
    await attachCheckboxDefinitions(pool, orderWithItems.items);
    const printerClient = req.app.get("printerClient");
    const ticket = buildKitchenTicket(orderWithItems, orderWithItems.items, {
      banner,
      readyItems,
    });
    return Boolean(await printerClient?.print(ticket));
  } catch (printErr) {
    console.error("Kitchen ticket print failed:", printErr);
    return false;
  }
}

// Order number: 1-based index per calendar day (resets each day)
const orderNumberSubquery = `(SELECT COUNT(*) FROM orders o2
  WHERE DATE(o2.created_at) = DATE(o.created_at)
    AND (o2.created_at < o.created_at OR (o2.created_at = o.created_at AND o2.id <= o.id))
) AS order_number`;

/** The day's running number for one order — what the customer is called by. */
async function orderNumberFor(pool, orderId) {
  const [rows] = await pool.query(
    `SELECT ${orderNumberSubquery} FROM orders o WHERE o.id = ?`,
    [orderId],
  );
  return rows[0]?.order_number ?? null;
}

// Orders I am the customer of — the list under the card in the mobile app.
// Not `/me`: for staff that means every order they rang up on the terminal.
router.get(
  "/customer",
  asyncHandler(async (req, res) => {
    const pool = getPool();
    // Before the card migration no order has a customer yet.
    if (!(await customerCardsEnabled(pool))) return res.json([]);
    const [orders] = await pool.query(
      `SELECT o.*, ${orderNumberSubquery}
       FROM orders o
       WHERE o.customer_user_id = ?
       ORDER BY o.created_at DESC
       LIMIT 50`,
      [req.user.id],
    );
    res.json(await attachOrderItems(pool, orders));
  }),
);

// Get my orders
router.get("/me", async (req, res, next) => {
  try {
    const pool = getPool();
    const [orders] = await pool.query(
      `SELECT o.*, ${orderNumberSubquery}
       FROM orders o
       WHERE o.user_id = ?
       ORDER BY o.created_at DESC`,
      [req.user.id],
    );
    const withItems = await attachOrderItems(pool, orders);
    return res.json(withItems);
  } catch (err) {
    return next(err);
  }
});

// Get order by id (own or admin)
router.get("/:id", async (req, res, next) => {
  try {
    const pool = getPool();
    const [orders] = await pool.query(
      `SELECT o.*, ${orderNumberSubquery} FROM orders o WHERE o.id = ?`,
      [req.params.id],
    );
    if (!orders.length) return res.status(404).json({ error: "Not found" });
    const order = orders[0];
    if (
      order.user_id !== req.user.id &&
      order.customer_user_id !== req.user.id &&
      !isStaffRole(req.user.role)
    ) {
      return res.status(403).json({ error: "Forbidden" });
    }
    const productColumn = await getOrderItemProductColumn(pool);
    const [items] =
      productColumn === "product_id"
        ? await pool.query(
            `SELECT oi.id, oi.order_id, oi.product_id, oi.quantity, oi.price, oi.comment,
                    p.name AS product_item_name,
                    COALESCE(parent_cat.name, cat.name) AS category_name,
                    p.category_id, cat.parent_id AS parent_category_id
             FROM order_items oi LEFT JOIN products p ON oi.product_id = p.id
             LEFT JOIN categories cat ON p.category_id = cat.id
             LEFT JOIN categories parent_cat ON cat.parent_id = parent_cat.id
             WHERE oi.order_id = ?`,
            [order.id],
          )
        : await pool.query(
            `SELECT oi.id, oi.order_id, oi.quantity, oi.price, oi.comment, pi.name AS product_item_name,
                    NULL AS category_name
             FROM order_items oi LEFT JOIN product_items pi ON oi.product_item_id = pi.id
             WHERE oi.order_id = ?`,
            [order.id],
          );
    await enrichItemsWithOptions(pool, items);
    markReadyToServe(items, await readTicketSettings(pool));
    return res.json({ ...order, items });
  } catch (err) {
    return next(err);
  }
});

// List all orders (any authenticated user; public orders board + barista queue)
router.get("/", async (_req, res, next) => {
  try {
    const pool = getPool();
    const [orders] = await pool.query(
      `SELECT o.*, u.name as user_name, u.email as user_email, ${orderNumberSubquery}
       FROM orders o LEFT JOIN users u ON o.user_id = u.id
       ORDER BY o.created_at DESC`,
    );
    const withItems = await attachOrderItems(pool, orders);
    return res.json(withItems);
  } catch (err) {
    return next(err);
  }
});

// Staff: remove a line item and recalculate order total
router.delete(
  "/:orderId/items/:itemId",
  requireRole("admin", "personal"),
  async (req, res, next) => {
    try {
      const orderId = Number(req.params.orderId);
      const itemId = Number(req.params.itemId);
      if (!Number.isFinite(orderId) || !Number.isFinite(itemId)) {
        return res.status(400).json({ error: "Invalid order or item id" });
      }

      const pool = getPool();
      // `*` rather than a column list: `customer_user_id` only exists once the
      // card migration has run.
      const [orders] = await pool.query("SELECT * FROM orders WHERE id = ?", [
        orderId,
      ]);
      if (!orders.length) return res.status(404).json({ error: "Order not found" });
      const order = orders[0];

      if (order.status !== "pending") {
        return res
          .status(400)
          .json({ error: "Items can only be removed while order is pending" });
      }

      const [items] = await pool.query(
        "SELECT id FROM order_items WHERE id = ? AND order_id = ?",
        [itemId, orderId],
      );
      if (!items.length) {
        return res.status(404).json({ error: "Item not found" });
      }

      await pool.query("DELETE FROM order_items WHERE id = ?", [itemId]);

      const [remaining] = await pool.query(
        "SELECT quantity, price FROM order_items WHERE order_id = ?",
        [orderId],
      );

      let total = 0;
      for (const row of remaining) {
        total += Number(row.price || 0) * Number(row.quantity || 1);
      }

      const newStatus = remaining.length === 0 ? "cancelled" : order.status;
      await pool.query("UPDATE orders SET total = ?, status = ? WHERE id = ?", [
        total,
        newStatus,
        orderId,
      ]);

      const io = req.app.get("io");
      emitOrderEvent(io, [order.user_id, order.customer_user_id], "order:updated", {
        id: orderId,
        userId: Number(order.user_id),
        total,
        status: newStatus,
        removedItemId: itemId,
      });

      // Removing the last line cancels the order.
      if (newStatus === "cancelled") {
        notifyCustomer(req, order, "orderCancelled", await orderNumberFor(pool, orderId));
      }

      return res.json({
        success: true,
        total,
        status: newStatus,
        removed_item_id: itemId,
      });
    } catch (err) {
      return next(err);
    }
  },
);

// Staff: delete entire order (pending only)
router.delete(
  "/:id",
  requireRole("admin", "personal"),
  async (req, res, next) => {
    try {
      const orderId = Number(req.params.id);
      if (!Number.isFinite(orderId)) {
        return res.status(400).json({ error: "Invalid order id" });
      }

      const pool = getPool();
      const [orders] = await pool.query(
        `SELECT o.*, ${orderNumberSubquery} FROM orders o WHERE o.id = ?`,
        [orderId],
      );
      if (!orders.length) return res.status(404).json({ error: "Order not found" });
      const order = orders[0];

      if (order.status !== "pending") {
        return res
          .status(400)
          .json({ error: "Only pending orders can be deleted" });
      }

      await pool.query("DELETE FROM orders WHERE id = ?", [orderId]);

      const io = req.app.get("io");
      emitOrderEvent(io, [order.user_id, order.customer_user_id], "order:deleted", {
        id: orderId,
        userId: Number(order.user_id),
      });

      // The number was read before the row went: a deleted order has none.
      notifyCustomer(req, order, "orderCancelled", order.order_number);

      return res.status(204).send();
    } catch (err) {
      return next(err);
    }
  },
);

/** Statuses in which an order is still in the queue, and so can be changed. */
const EDITABLE_STATUSES = new Set(["pending", "preparing"]);

/**
 * Staff: replace an order that is still in the queue — its lines, note and
 * customer name — with what the terminal now holds.
 *
 * Takes the same body as `POST /` (`{ order: { order_items, comment,
 * customer_name } }`) and prices it the same way, so an edited order is billed
 * exactly as if it had been taken like that. The order keeps its id, its day's
 * number, its time and the customer it is for: the queue position and the
 * number on the cup do not change. Once the barista has marked it ready it can
 * no longer be edited (409).
 *
 * The lines are replaced wholesale rather than diffed: `order_items` carries
 * nothing a client could want preserved, and a diff would have to re-derive
 * every surcharge anyway.
 */
router.put(
  "/:id",
  requireRole("admin", "personal"),
  asyncHandler(async (req, res) => {
    const orderId = Number(req.params.id);
    if (!Number.isFinite(orderId)) {
      return res.status(400).json({ error: "Invalid order id" });
    }
    const orderPayload = req.body?.order ?? req.body ?? {};
    const items = orderPayload.order_items ?? orderPayload.items ?? [];
    if (!Array.isArray(items) || items.length === 0) {
      return res
        .status(400)
        .json({ error: "order without items is not allowed" });
    }
    const comment =
      typeof orderPayload.comment === "string"
        ? orderPayload.comment.trim() || null
        : null;
    const customerName =
      typeof orderPayload.customer_name === "string"
        ? orderPayload.customer_name.trim() || null
        : null;

    const pool = getPool();
    if ((await getOrderItemProductColumn(pool)) !== "product_id") {
      return res
        .status(503)
        .json({ error: "Editing orders needs the order_items.product_id column" });
    }

    const result = await withTransaction(async (conn) => {
      // Locked, so the barista marking it ready and this edit cannot interleave.
      const [orders] = await conn.query(
        "SELECT * FROM orders WHERE id = ? FOR UPDATE",
        [orderId],
      );
      if (!orders.length) {
        throw Object.assign(new Error("Order not found"), { status: 404 });
      }
      const order = orders[0];
      if (!EDITABLE_STATUSES.has(order.status)) {
        throw Object.assign(
          new Error("Only orders still in the queue can be edited"),
          { status: 409 },
        );
      }

      const normalizedItems = normalizeOrderItems(items);
      await attachOptionPricing(conn, normalizedItems);
      const total = await priceOrderLines(conn, normalizedItems);

      // order_item_options go with their lines (ON DELETE CASCADE).
      await conn.query("DELETE FROM order_items WHERE order_id = ?", [orderId]);
      await insertOrderLines(conn, orderId, normalizedItems);
      await conn.query(
        "UPDATE orders SET total = ?, comment = ?, customer_name = ? WHERE id = ?",
        [total, comment, customerName, orderId],
      );
      return { order, total };
    });

    const { order, total } = result;
    const io = req.app.get("io");
    emitOrderEvent(io, [order.user_id, order.customer_user_id], "order:updated", {
      id: orderId,
      userId: Number(order.user_id),
      total,
      status: order.status,
      // Tells the print agent to put a fresh "changed" ticket on the bar.
      edited: true,
    });

    // A newly typed name becomes a suggestion, as on a new order.
    if (customerName && customerName !== order.customer_name) {
      void rememberCustomerName(pool, req.user.organization_id, customerName);
    }

    // The bar works from the paper ticket, so the change has to reach it on
    // paper too. Best-effort, and not reported: in production the print agent
    // prints it from the `order:updated` event above.
    void printKitchenTicket(req, orderId, {
      banner: "*** CHANGED ***",
      always: true,
    });

    return res.json({ id: orderId, total, status: order.status });
  }),
);

// Admin: update status
router.put(
  "/:id/status",
  requireRole("admin", "personal"),
  async (req, res, next) => {
    try {
      const { status } = req.body;
      const allowed = [
        "pending",
        "preparing",
        "ready",
        "paid",
        "cancelled",
        "completed",
      ];
      if (!allowed.includes(status))
        return res.status(400).json({ error: "Invalid status" });
      const pool = getPool();
      const [orders] = await pool.query(
        `SELECT o.*, ${orderNumberSubquery} FROM orders o WHERE o.id = ?`,
        [req.params.id],
      );
      if (!orders.length) return res.status(404).json({ error: "Not found" });
      const order = orders[0];
      await pool.query("UPDATE orders SET status = ? WHERE id = ?", [
        status,
        req.params.id,
      ]);
      // Starts (or stops) the wait after which a ready order counts as
      // picked up on its own — see src/lib/pickupSweep.js.
      if (status === "ready") pickupSweep.markReady(order.id);
      else pickupSweep.forget(order.id);

      // Realtime event
      const io = req.app.get("io");
      emitOrderEvent(io, [order.user_id, order.customer_user_id], "order:statusUpdated", {
        id: Number(order.id),
        userId: Number(order.user_id),
        status,
      });

      // Push only on the change itself: re-sending "ready" (a double tap, a
      // retry) must not buzz the customer's phone twice.
      if (status !== order.status) {
        if (status === "ready") {
          notifyCustomer(req, order, "orderReady", order.order_number);
        } else if (status === "cancelled") {
          notifyCustomer(req, order, "orderCancelled", order.order_number);
        }
      }

      return res.json({ success: true });
    } catch (err) {
      return next(err);
    }
  },
);

module.exports = router;
