import { randomBytes, randomUUID } from "node:crypto";
import { CONFIG } from "../config";
import { getDb } from "../db";
import type { Diet, UserProfile } from "../types";
import { normalizeAllergens, normalizeCity, normalizeDiet } from "../utils/normalize";
import { addToCart } from "./cartService";
import { getDishWithRestaurant } from "./catalogService";
import { checkDishSafety, GuardrailError } from "./guardrails";

function buildShareUrl(sharePath: string): string | undefined {
  const raw = (CONFIG.FRONTEND_ORIGIN || "").trim();
  if (!raw || raw === "*") return undefined;
  const firstOrigin = raw
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .find((o) => /^https?:\/\//i.test(o));
  return firstOrigin ? `${firstOrigin}${sharePath}` : undefined;
}

interface GroupRow {
  code: string;
  host_user_id: string;
  title: string;
  city: string;
  diet_lock: string | null;
  blocked_allergens_json: string;
  status: string;
  created_at: string;
}

interface GroupItemRow {
  id: string;
  group_code: string;
  participant_name: string;
  dish_id: string;
  quantity: number;
  added_at: string;
}

export interface GroupOrderView {
  code: string;
  host_user_id: string;
  title: string;
  city: string;
  diet_lock: Diet | null;
  blocked_allergens: string[];
  status: string;
  share_path: string;
  share_url?: string;
  items: {
    id: string;
    participant_name: string;
    dish_id: string;
    dish_name: string;
    restaurant_name: string;
    unit_price: number;
    quantity: number;
    line_total: number;
  }[];
  total: number;
  created_at: string;
}

export function createGroupOrder(
  host: UserProfile,
  input: {
    title?: string;
    city?: string;
    diet_lock?: string | null;
    blocked_allergens?: string[];
  } = {}
): GroupOrderView {
  const code = randomBytes(4).toString("hex").toUpperCase();
  const title = input.title?.trim() || `${host.name}'s Group Order`;
  const city = (input.city ? normalizeCity(input.city) : null) ?? host.city;
  const dietLock =
    (input.diet_lock ? normalizeDiet(input.diet_lock) : null) ?? host.diet;
  const blockedAllergens = Array.isArray(input.blocked_allergens)
    ? normalizeAllergens(input.blocked_allergens)
    : host.allergens;

  const db = getDb();
  db.prepare(`
    INSERT INTO group_orders (code, host_user_id, title, city, diet_lock, blocked_allergens_json, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?)
  `).run(
    code,
    host.id,
    title,
    city,
    dietLock,
    JSON.stringify(blockedAllergens),
    new Date().toISOString()
  );

  return getGroupOrder(code);
}

export function getGroupOrder(code: string): GroupOrderView {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM group_orders WHERE UPPER(code) = UPPER(?)")
    .get(code.trim()) as unknown as GroupRow | undefined;

  if (!row) {
    throw Object.assign(new Error(`Group order "${code}" not found`), {
      status: 404,
    });
  }

  const itemRows = db
    .prepare("SELECT * FROM group_order_items WHERE group_code = ? ORDER BY added_at ASC")
    .all(row.code) as unknown as GroupItemRow[];

  const items: GroupOrderView["items"] = [];
  let total = 0;

  for (const ir of itemRows) {
    const entry = getDishWithRestaurant(ir.dish_id);
    if (!entry) continue;
    const lineTotal = Math.round(entry.dish.price * ir.quantity * 100) / 100;
    total += lineTotal;
    items.push({
      id: ir.id,
      participant_name: ir.participant_name,
      dish_id: entry.dish.id,
      dish_name: entry.dish.name,
      restaurant_name: entry.restaurant.name,
      unit_price: entry.dish.price,
      quantity: ir.quantity,
      line_total: lineTotal,
    });
  }

  return {
    code: row.code,
    host_user_id: row.host_user_id,
    title: row.title,
    city: row.city,
    diet_lock: (row.diet_lock as Diet) || null,
    blocked_allergens: JSON.parse(row.blocked_allergens_json || "[]") as string[],
    status: row.status,
    share_path: `/group/${row.code}`,
    share_url: buildShareUrl(`/group/${row.code}`),
    items,
    total: Math.round(total * 100) / 100,
    created_at: row.created_at,
  };
}

export function addGroupOrderItem(
  code: string,
  input: { participant_name: string; dish_id: string; quantity?: number }
): GroupOrderView {
  const group = getGroupOrder(code);
  if (group.status !== "OPEN") {
    throw Object.assign(new Error("This group order is already finalized"), {
      status: 400,
    });
  }

  const entry = getDishWithRestaurant(input.dish_id);
  if (!entry) {
    throw Object.assign(new Error(`Dish "${input.dish_id}" not found`), {
      status: 404,
    });
  }

  const safety = checkDishSafety(
    {
      diet: group.diet_lock ?? "nonveg",
      allergens: group.blocked_allergens,
    },
    entry.dish,
    entry.restaurant
  );
  if (!safety.allowed) {
    throw new GuardrailError(safety.violations, 400);
  }

  const rawQty = Number(input.quantity ?? 1);
  if (!Number.isFinite(rawQty) || rawQty < 1) {
    throw Object.assign(new Error("Quantity must be a positive number"), {
      status: 400,
    });
  }
  const qty = Math.max(1, Math.min(20, Math.floor(rawQty)));
  const db = getDb();
  db.prepare(`
    INSERT INTO group_order_items (id, group_code, participant_name, dish_id, quantity, added_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    `gi_${randomUUID().slice(0, 10)}`,
    group.code,
    input.participant_name.trim() || "Friend",
    entry.dish.id,
    qty,
    new Date().toISOString()
  );

  return getGroupOrder(group.code);
}

function assertGroupStatusImportable(code: string, status: string): void {
  if (status === "OPEN") return;
  if (status === "IMPORTING") {
    throw Object.assign(
      new Error(`Group order "${code}" import is already in progress. Please wait and try again.`),
      { status: 409, code: "GROUP_IMPORT_IN_PROGRESS" }
    );
  }
  if (status === "IMPORTED") {
    throw Object.assign(
      new Error(`Group order "${code}" has already been imported`),
      { status: 409, code: "GROUP_ALREADY_IMPORTED" }
    );
  }
  throw Object.assign(
    new Error(`Group order "${code}" cannot be imported in status "${status}"`),
    { status: 409, code: "GROUP_NOT_OPEN" }
  );
}

export function finalizeGroupOrderToHostCart(
  host: UserProfile,
  code: string
): { group: GroupOrderView; added_count: number } {
  const db = getDb();
  let added = 0;
  let canonicalCode = code.trim();
  let txActive = false;

  db.exec("BEGIN IMMEDIATE TRANSACTION;");
  txActive = true;
  try {
    const group = getGroupOrder(canonicalCode);
    canonicalCode = group.code;

    if (group.host_user_id !== host.id) {
      throw Object.assign(new Error("Only the host can import this group order"), {
        status: 403,
        code: "FORBIDDEN",
      });
    }

    assertGroupStatusImportable(group.code, group.status);

    if (group.items.length === 0) {
      throw Object.assign(new Error("Group order has no items to import"), {
        status: 400,
        code: "EMPTY_GROUP_ORDER",
      });
    }

    // Atomically transition OPEN -> IMPORTING within the transaction
    const claim = db
      .prepare(
        "UPDATE group_orders SET status = 'IMPORTING' WHERE code = ? AND status = 'OPEN'"
      )
      .run(group.code);
    if (Number(claim.changes) === 0) {
      const latest = db
        .prepare("SELECT status FROM group_orders WHERE code = ?")
        .get(group.code) as unknown as { status: string } | undefined;
      assertGroupStatusImportable(group.code, latest?.status ?? "IMPORTED");
    }

    // Validate & apply every item inside the SAME SQLite transaction.
    // Any failure (guardrail, >50 qty cap, missing dish, DB error) triggers ROLLBACK,
    // undoing ALL cart changes made by this import and restoring status to OPEN
    // while leaving pre-existing host cart items untouched.
    for (const item of group.items) {
      addToCart(host, item.dish_id, item.quantity);
      added += item.quantity;
    }

    db.prepare("UPDATE group_orders SET status = 'IMPORTED' WHERE code = ?").run(
      group.code
    );

    db.exec("COMMIT;");
    txActive = false;
  } catch (err) {
    if (txActive) {
      db.exec("ROLLBACK;");
      txActive = false;
    }
    throw err;
  }

  return { group: getGroupOrder(canonicalCode), added_count: added };
}
