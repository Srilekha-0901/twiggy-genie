import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { CONFIG, ORDER_STATUSES } from "../config";
import { getDb } from "../db";
import type {
  CartItem,
  OrderPreview,
  OrderRecord,
  OrderStatus,
  UserProfile,
} from "../types";
import { computeCartHash, getCart } from "./cartService";
import { getDishWithRestaurant } from "./catalogService";
import {
  checkDishSafety,
  GuardrailError,
  type GuardrailViolation,
  isHighValueOrder,
} from "./guardrails";

export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(200);

interface OrderRow {
  id: string;
  user_id: string;
  status: string;
  items_json: string;
  subtotal: number;
  tax: number;
  delivery_fee: number;
  total: number;
  delivery_address: string;
  city: string;
  eta_minutes: number;
  confirmation_id: string;
  status_history_json: string;
  created_at: string;
  updated_at: string;
}

interface ConfirmationRow {
  id: string;
  user_id: string;
  cart_hash: string;
  total_amount: number;
  requires_high_value_confirm: number;
  delivery_address: string;
  expires_at: string;
  used_at: string | null;
  created_at: string;
}

const activeTimers = new Map<string, NodeJS.Timeout>();

function rowToOrder(row: OrderRow): OrderRecord {
  return {
    id: row.id,
    user_id: row.user_id,
    status: row.status as OrderStatus,
    items: JSON.parse(row.items_json) as CartItem[],
    subtotal: row.subtotal,
    tax: row.tax,
    delivery_fee: row.delivery_fee,
    total: row.total,
    delivery_address: row.delivery_address,
    city: row.city,
    eta_minutes: row.eta_minutes,
    confirmation_id: row.confirmation_id,
    status_history: JSON.parse(row.status_history_json) as OrderRecord["status_history"],
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function statusNote(status: OrderStatus): string {
  switch (status) {
    case "PLACED":
      return "Order placed and sent to the restaurant.";
    case "ACCEPTED":
      return "Restaurant accepted your order.";
    case "PREPARING":
      return "Chef is freshly preparing your dishes.";
    case "OUT_FOR_DELIVERY":
      return "Delivery partner picked up your order and is on the way.";
    case "DELIVERED":
      return "Order delivered. Enjoy your meal!";
    case "CANCELLED":
      return "Order cancelled at your request.";
  }
}

export function previewOrder(user: UserProfile): OrderPreview {
  const cart = getCart(user);
  if (cart.items.length === 0) {
    throw new GuardrailError([
      {
        code: "EMPTY_CART",
        message: "Your cart is empty. Add at least one dish before previewing an order.",
      },
    ]);
  }

  // Re-verify all items against diet, allergen, and open-restaurant guardrails
  const violations: GuardrailViolation[] = [];
  for (const item of cart.items) {
    const entry = getDishWithRestaurant(item.dish_id);
    if (!entry) continue;
    const safety = checkDishSafety(user, entry.dish, entry.restaurant);
    if (!safety.allowed) {
      violations.push(...safety.violations);
    }
  }
  if (violations.length > 0) {
    throw new GuardrailError(violations, 400);
  }

  const confirmationId = `conf_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CONFIG.CONFIRMATION_TTL_MS).toISOString();
  const cartHash = computeCartHash(cart.items);
  const requiresHighValue = isHighValueOrder(cart.total);

  const db = getDb();
  db.prepare(`
    INSERT INTO order_confirmations (id, user_id, cart_hash, total_amount, requires_high_value_confirm, delivery_address, expires_at, used_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
  `).run(
    confirmationId,
    user.id,
    cartHash,
    cart.total,
    requiresHighValue ? 1 : 0,
    user.address,
    expiresAt,
    now.toISOString()
  );

  const message = requiresHighValue
    ? `⚠️ High-value order (₹${cart.total} > ₹${CONFIG.HIGH_VALUE_THRESHOLD}). Please explicitly confirm again (pass confirm_high_value=true) to place this order.`
    : `Ready to place your order for ₹${cart.total} (ETA ~${cart.eta_minutes} min) to ${user.address}. Confirm to proceed.`;

  return {
    confirmation_id: confirmationId,
    expires_at: expiresAt,
    cart,
    delivery_address: user.address,
    city: user.city,
    requires_high_value_confirmation: requiresHighValue,
    high_value_threshold: CONFIG.HIGH_VALUE_THRESHOLD,
    exceeds_budget: cart.exceeds_budget,
    user_budget: user.budget,
    warnings: cart.warnings,
    message,
  };
}

export function placeOrder(
  user: UserProfile,
  confirmationId?: string,
  options: { confirm_high_value?: boolean } = {}
): OrderRecord {
  if (!confirmationId || typeof confirmationId !== "string" || !confirmationId.trim()) {
    throw new GuardrailError(
      [
        {
          code: "CONFIRMATION_REQUIRED",
          message:
            "place_order requires a valid confirmation_id returned by preview_order. Call preview_order first and get user confirmation.",
        },
      ],
      400
    );
  }

  const db = getDb();
  const conf = db
    .prepare("SELECT * FROM order_confirmations WHERE id = ? AND user_id = ?")
    .get(confirmationId.trim(), user.id) as unknown as ConfirmationRow | undefined;

  if (!conf) {
    throw new GuardrailError(
      [
        {
          code: "CONFIRMATION_INVALID",
          message: "Invalid confirmation_id or it does not belong to your account.",
        },
      ],
      403
    );
  }

  if (conf.used_at) {
    throw new GuardrailError(
      [
        {
          code: "CONFIRMATION_ALREADY_USED",
          message: "This confirmation_id has already been used. Call preview_order for a new confirmation.",
        },
      ],
      409
    );
  }

  if (new Date(conf.expires_at).getTime() <= Date.now()) {
    throw new GuardrailError(
      [
        {
          code: "CONFIRMATION_EXPIRED",
          message: "This confirmation_id has expired. Call preview_order again to refresh your order summary.",
        },
      ],
      400
    );
  }

  const cart = getCart(user);
  if (cart.items.length === 0) {
    throw new GuardrailError([
      {
        code: "EMPTY_CART",
        message: "Cannot place order because your cart is empty.",
      },
    ]);
  }

  const currentHash = computeCartHash(cart.items);
  if (currentHash !== conf.cart_hash) {
    throw new GuardrailError(
      [
        {
          code: "CART_MODIFIED_AFTER_PREVIEW",
          message:
            "Your cart changed after preview_order was called. Call preview_order again to get a fresh confirmation_id.",
        },
      ],
      409
    );
  }

  // Re-check all dish safety guardrails right before placing (prevents race condition)
  const violations: GuardrailViolation[] = [];
  for (const item of cart.items) {
    const entry = getDishWithRestaurant(item.dish_id);
    if (!entry) continue;
    const safety = checkDishSafety(user, entry.dish, entry.restaurant);
    if (!safety.allowed) {
      violations.push(...safety.violations);
    }
  }
  if (violations.length > 0) {
    throw new GuardrailError(violations, 400);
  }

  // HARD HIGH-VALUE GUARDRAIL (> ₹2,000)
  if (
    (conf.requires_high_value_confirm || isHighValueOrder(cart.total)) &&
    !options.confirm_high_value
  ) {
    throw new GuardrailError(
      [
        {
          code: "HIGH_VALUE_RECONFIRM_REQUIRED",
          message: `Order total ₹${cart.total} exceeds ₹${CONFIG.HIGH_VALUE_THRESHOLD}. Explicit re-confirmation is required: ask the user again and pass confirm_high_value=true.`,
        },
      ],
      400
    );
  }

  const orderId = `ORD-${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
  const nowIso = new Date().toISOString();
  const history = [
    { status: "PLACED" as OrderStatus, timestamp: nowIso, note: statusNote("PLACED") },
  ];

  db.exec("BEGIN TRANSACTION;");
  try {
    db.prepare("UPDATE order_confirmations SET used_at = ? WHERE id = ?").run(
      nowIso,
      conf.id
    );

    db.prepare(`
      INSERT INTO orders (
        id, user_id, status, items_json, subtotal, tax, delivery_fee, total,
        delivery_address, city, eta_minutes, confirmation_id, status_history_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      orderId,
      user.id,
      "PLACED",
      JSON.stringify(cart.items),
      cart.subtotal,
      cart.tax,
      cart.delivery_fee,
      cart.total,
      conf.delivery_address, // Always from authenticated user's profile snapshot, never from restaurant text!
      user.city,
      cart.eta_minutes,
      conf.id,
      JSON.stringify(history),
      nowIso,
      nowIso
    );

    db.prepare("DELETE FROM cart_items WHERE user_id = ?").run(user.id);
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  const order = getOrderById(user, orderId);
  orderEvents.emit(`order:${order.id}`, order);
  orderEvents.emit(`user:${user.id}:order`, order);

  scheduleOrderSimulation(order.id, user.id);
  return order;
}

export function getOrderById(user: UserProfile, orderId: string): OrderRecord {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM orders WHERE UPPER(id) = UPPER(?) AND user_id = ?")
    .get(orderId.trim(), user.id) as unknown as OrderRow | undefined;

  if (!row) {
    throw Object.assign(
      new Error(`Order "${orderId}" not found for your account`),
      { status: 404 }
    );
  }
  return rowToOrder(row);
}

export function listOrders(user: UserProfile): OrderRecord[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC")
    .all(user.id) as unknown as OrderRow[];
  return rows.map(rowToOrder);
}

export function invalidatePreviewConfirmation(
  user: UserProfile,
  confirmationId: string
): boolean {
  const db = getDb();
  const res = db
    .prepare(
      "UPDATE order_confirmations SET expires_at = ? WHERE id = ? AND user_id = ? AND used_at IS NULL"
    )
    .run("1970-01-01T00:00:00.000Z", confirmationId.trim(), user.id);
  return Number(res.changes) > 0;
}

export function cancelOrder(user: UserProfile, orderId: string): OrderRecord {
  const order = getOrderById(user, orderId);
  if (order.status === "CANCELLED") {
    return order;
  }
  if (order.status === "OUT_FOR_DELIVERY" || order.status === "DELIVERED") {
    throw Object.assign(
      new Error(`Cannot cancel order in "${order.status}" stage.`),
      { status: 400 }
    );
  }

  stopOrderSimulation(order.id);

  const nowIso = new Date().toISOString();
  const history = [
    ...order.status_history,
    { status: "CANCELLED" as OrderStatus, timestamp: nowIso, note: statusNote("CANCELLED") },
  ];

  const db = getDb();
  db.prepare(
    "UPDATE orders SET status = ?, status_history_json = ?, updated_at = ? WHERE id = ? AND user_id = ?"
  ).run("CANCELLED", JSON.stringify(history), nowIso, order.id, user.id);

  const updated = getOrderById(user, order.id);
  orderEvents.emit(`order:${updated.id}`, updated);
  orderEvents.emit(`user:${user.id}:order`, updated);
  return updated;
}

export const ALLOWED_ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["PREPARING", "CANCELLED"],
  PREPARING: ["OUT_FOR_DELIVERY", "CANCELLED"],
  OUT_FOR_DELIVERY: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

const ALL_ORDER_STATUSES = new Set<string>(Object.keys(ALLOWED_ORDER_TRANSITIONS));

export function isValidOrderTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED_ORDER_TRANSITIONS[from]?.includes(to) ?? false;
}

export function updateOrderStatus(
  user: UserProfile,
  orderId: string,
  targetStatus: string
): OrderRecord {
  if (typeof targetStatus !== "string" || !targetStatus.trim()) {
    throw Object.assign(new Error("Target status is required."), {
      status: 400,
      code: "INVALID_STATUS",
    });
  }

  const normalized = targetStatus.trim().toUpperCase() as OrderStatus;
  if (!ALL_ORDER_STATUSES.has(normalized)) {
    throw Object.assign(
      new Error(
        `Invalid order status "${targetStatus}". Allowed: ${Array.from(ALL_ORDER_STATUSES).join(", ")}.`
      ),
      { status: 400, code: "INVALID_STATUS" }
    );
  }

  const order = getOrderById(user, orderId);

  if (!isValidOrderTransition(order.status, normalized)) {
    throw Object.assign(
      new Error(
        `Invalid status transition from "${order.status}" to "${normalized}".`
      ),
      { status: 400, code: "INVALID_TRANSITION" }
    );
  }

  if (normalized === "DELIVERED" || normalized === "CANCELLED") {
    stopOrderSimulation(order.id);
  }

  const nowIso = new Date().toISOString();
  const history = [
    ...order.status_history,
    { status: normalized, timestamp: nowIso, note: statusNote(normalized) },
  ];

  const db = getDb();
  db.prepare(
    "UPDATE orders SET status = ?, status_history_json = ?, updated_at = ? WHERE id = ? AND user_id = ?"
  ).run(normalized, JSON.stringify(history), nowIso, order.id, user.id);

  const updated = getOrderById(user, order.id);
  orderEvents.emit(`order:${updated.id}`, updated);
  orderEvents.emit(`user:${user.id}:order`, updated);
  return updated;
}

export function advanceOrderStatus(
  userId: string,
  orderId: string
): OrderRecord | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM orders WHERE UPPER(id) = UPPER(?) AND user_id = ?")
    .get(orderId, userId) as unknown as OrderRow | undefined;
  if (!row) return null;

  const order = rowToOrder(row);
  if (order.status === "CANCELLED" || order.status === "DELIVERED") {
    stopOrderSimulation(order.id);
    return order;
  }

  const idx = ORDER_STATUSES.indexOf(
    order.status as (typeof ORDER_STATUSES)[number]
  );
  if (idx === -1 || idx >= ORDER_STATUSES.length - 1) {
    stopOrderSimulation(order.id);
    return order;
  }

  const nextStatus = ORDER_STATUSES[idx + 1]!;
  const nowIso = new Date().toISOString();
  const history = [
    ...order.status_history,
    { status: nextStatus, timestamp: nowIso, note: statusNote(nextStatus) },
  ];

  db.prepare(
    "UPDATE orders SET status = ?, status_history_json = ?, updated_at = ? WHERE id = ? AND user_id = ?"
  ).run(nextStatus, JSON.stringify(history), nowIso, order.id, userId);

  const updatedRow = db
    .prepare("SELECT * FROM orders WHERE id = ? AND user_id = ?")
    .get(order.id, userId) as unknown as OrderRow;
  const updated = rowToOrder(updatedRow);

  orderEvents.emit(`order:${updated.id}`, updated);
  orderEvents.emit(`user:${userId}:order`, updated);

  if (nextStatus === "DELIVERED") {
    stopOrderSimulation(order.id);
  }
  return updated;
}

function scheduleOrderSimulation(orderId: string, userId: string): void {
  stopOrderSimulation(orderId);
  const stepMs = Math.max(2000, CONFIG.ORDER_STEP_SECONDS * 1000);
  const timer = setInterval(() => {
    const updated = advanceOrderStatus(userId, orderId);
    if (!updated || updated.status === "DELIVERED" || updated.status === "CANCELLED") {
      stopOrderSimulation(orderId);
    }
  }, stepMs);
  // Don't keep CLI scripts/tests hanging open!
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  activeTimers.set(orderId, timer);
}

export function stopOrderSimulation(orderId: string): void {
  const timer = activeTimers.get(orderId);
  if (timer) {
    clearInterval(timer);
    activeTimers.delete(orderId);
  }
}

export function stopAllOrderSimulations(): void {
  for (const timer of activeTimers.values()) {
    clearInterval(timer);
  }
  activeTimers.clear();
}
