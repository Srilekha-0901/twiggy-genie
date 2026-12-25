import { createHash } from "node:crypto";
import { CONFIG } from "../config";
import { getDb, type DbExecutor } from "../db";
import type { CartItem, CartSummary, UserProfile } from "../types";
import { calculateEtaMinutes } from "../utils/geo";
import { getDishWithRestaurant } from "./catalogService";
import {
  checkDishSafety,
  GuardrailError,
  isHighValueOrder,
} from "./guardrails";

interface CartRow {
  dish_id: string;
  quantity: number;
}

export function computeCartHash(items: CartItem[]): string {
  const canonical = items
    .map((i) => ({
      dish_id: i.dish_id,
      quantity: i.quantity,
      unit_price: i.unit_price,
    }))
    .sort((a, b) => a.dish_id.localeCompare(b.dish_id));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function calculatePayableBreakdown(subtotal: number): {
  subtotal: number;
  tax: number;
  delivery_fee: number;
  total: number;
} {
  const cleanSubtotal = Math.round(Math.max(0, subtotal) * 100) / 100;
  const tax =
    cleanSubtotal > 0
      ? Math.round(cleanSubtotal * CONFIG.TAX_RATE * 100) / 100
      : 0;
  const delivery_fee =
    cleanSubtotal <= 0
      ? 0
      : cleanSubtotal >= CONFIG.FREE_DELIVERY_ABOVE
      ? 0
      : CONFIG.DELIVERY_FEE;
  const total = Math.round((cleanSubtotal + tax + delivery_fee) * 100) / 100;
  return { subtotal: cleanSubtotal, tax, delivery_fee, total };
}

export async function getCart(
  user: UserProfile,
  exec?: DbExecutor
): Promise<CartSummary> {
  const db = exec ?? (await getDb());
  const rows = await db.queryAll<CartRow>(
    "SELECT dish_id, quantity FROM cart_items WHERE user_id = ? ORDER BY added_at ASC",
    [user.id]
  );

  const items: CartItem[] = [];
  const restMap = new Map<string, { id: string; name: string; is_open: boolean }>();
  const warnings: string[] = [];

  for (const row of rows) {
    const entry = await getDishWithRestaurant(row.dish_id, db);
    if (!entry) continue;
    const { dish, restaurant } = entry;
    const eta = calculateEtaMinutes(
      dish.prep_minutes,
      restaurant.lat,
      restaurant.lng,
      user.lat,
      user.lng
    );

    const safety = checkDishSafety(user, dish, restaurant);
    if (!safety.allowed) {
      for (const v of safety.violations) {
        warnings.push(v.message);
      }
    }

    restMap.set(restaurant.id, {
      id: restaurant.id,
      name: restaurant.name,
      is_open: restaurant.is_open,
    });

    const quantity = Number(row.quantity);
    items.push({
      dish_id: dish.id,
      restaurant_id: restaurant.id,
      restaurant_name: restaurant.name,
      restaurant_is_open: restaurant.is_open,
      dish_name: dish.name,
      veg_type: dish.veg_type,
      jain_friendly: dish.jain_friendly,
      spice_level: dish.spice_level,
      allergens: dish.allergens,
      unit_price: dish.price,
      quantity,
      line_total: Math.round(dish.price * quantity * 100) / 100,
      prep_minutes: dish.prep_minutes,
      eta_minutes: eta.eta_minutes,
    });
  }

  const rawSubtotal = items.reduce((sum, i) => sum + i.line_total, 0);
  const {
    subtotal,
    tax,
    delivery_fee: deliveryFee,
    total,
  } = calculatePayableBreakdown(rawSubtotal);
  const etaMinutes =
    items.length > 0 ? Math.max(...items.map((i) => i.eta_minutes)) : 0;
  const itemCount = items.reduce((s, i) => s + i.quantity, 0);
  const highValue = isHighValueOrder(total);
  const exceedsBudget = user.budget > 0 && total > user.budget;

  if (highValue) {
    warnings.push(
      `High-value order: total ₹${total} exceeds ₹${CONFIG.HIGH_VALUE_THRESHOLD}. Explicit re-confirmation is required before placing this order.`
    );
  } else if (exceedsBudget) {
    warnings.push(
      `Budget notice: total ₹${total} exceeds your default budget of ₹${user.budget}.`
    );
  }

  return {
    user_id: user.id,
    items,
    item_count: itemCount,
    subtotal,
    tax,
    delivery_fee: deliveryFee,
    total,
    eta_minutes: etaMinutes,
    restaurants: Array.from(restMap.values()),
    warnings,
    requires_high_value_confirmation: highValue,
    exceeds_budget: exceedsBudget,
  };
}

export async function addToCart(
  user: UserProfile,
  dishId: string,
  quantity = 1,
  exec?: DbExecutor
): Promise<CartSummary> {
  const qty = Math.floor(Number(quantity));
  if (!Number.isFinite(qty) || qty < 1 || qty > 50) {
    throw Object.assign(new Error("Quantity must be between 1 and 50"), {
      status: 400,
    });
  }

  const db = exec ?? (await getDb());
  const entry = await getDishWithRestaurant(dishId, db);
  if (!entry) {
    throw Object.assign(new Error(`Dish "${dishId}" not found`), {
      status: 404,
    });
  }

  // HARD GUARDRAIL IN CODE: block closed restaurants, diet violations, allergen violations
  const safety = checkDishSafety(user, entry.dish, entry.restaurant);
  if (!safety.allowed) {
    throw new GuardrailError(safety.violations, 400);
  }

  const existing = await db.queryOne<{ quantity: number }>(
    "SELECT quantity FROM cart_items WHERE user_id = ? AND dish_id = ?",
    [user.id, entry.dish.id]
  );

  const newQty = Number(existing?.quantity ?? 0) + qty;
  if (newQty > 50) {
    throw Object.assign(new Error("Maximum 50 units per dish in cart"), {
      status: 400,
    });
  }

  await db.run(
    `INSERT INTO cart_items (user_id, dish_id, quantity, added_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = excluded.quantity`,
    [user.id, entry.dish.id, newQty, new Date().toISOString()]
  );

  return getCart(user, db);
}

export async function updateCartQuantity(
  user: UserProfile,
  dishId: string,
  quantity: number
): Promise<CartSummary> {
  const qty = Math.floor(Number(quantity));
  if (!Number.isFinite(qty) || qty < 0 || qty > 50) {
    throw Object.assign(new Error("Quantity must be between 0 and 50"), {
      status: 400,
    });
  }

  const db = await getDb();
  const canonicalId = dishId.toUpperCase();
  if (qty === 0) {
    await db.run(
      "DELETE FROM cart_items WHERE user_id = ? AND UPPER(dish_id) = ?",
      [user.id, canonicalId]
    );
    return getCart(user, db);
  }

  const entry = await getDishWithRestaurant(canonicalId, db);
  if (!entry) {
    throw Object.assign(new Error(`Dish "${dishId}" not found`), {
      status: 404,
    });
  }

  const safety = checkDishSafety(user, entry.dish, entry.restaurant);
  if (!safety.allowed) {
    throw new GuardrailError(safety.violations, 400);
  }

  await db.run(
    `INSERT INTO cart_items (user_id, dish_id, quantity, added_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = excluded.quantity`,
    [user.id, entry.dish.id, qty, new Date().toISOString()]
  );

  return getCart(user, db);
}

export async function removeFromCart(
  user: UserProfile,
  dishId: string
): Promise<CartSummary> {
  const db = await getDb();
  await db.run(
    "DELETE FROM cart_items WHERE user_id = ? AND UPPER(dish_id) = UPPER(?)",
    [user.id, dishId]
  );
  return getCart(user, db);
}

export async function clearCart(user: UserProfile): Promise<CartSummary> {
  const db = await getDb();
  await db.run("DELETE FROM cart_items WHERE user_id = ?", [user.id]);
  return getCart(user, db);
}
