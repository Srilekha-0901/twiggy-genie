import { randomBytes, randomUUID } from "node:crypto";
import { CONFIG } from "../config";
import { getDb, type DbExecutor } from "../db";
import type { Dish, Diet, Restaurant, UserProfile } from "../types";
import { normalizeAllergens, normalizeCity, normalizeDiet } from "../utils/normalize";
import { getPrimaryFrontendOrigin } from "../utils/cors";
import { getDishWithRestaurant, rowToDish, rowToRestaurant } from "./catalogService";
import { checkDishSafety, GuardrailError } from "./guardrails";

function buildShareUrl(sharePath: string): string | undefined {
  const origin = getPrimaryFrontendOrigin(CONFIG.FRONTEND_ORIGIN);
  return origin ? `${origin}${sharePath}` : undefined;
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

export async function createGroupOrder(
  host: UserProfile,
  input: {
    title?: string;
    city?: string;
    diet_lock?: string | null;
    blocked_allergens?: string[];
  } = {}
): Promise<GroupOrderView> {
  const code = randomBytes(4).toString("hex").toUpperCase();
  const title = input.title?.trim() || `${host.name}'s Group Order`;
  const city = (input.city ? normalizeCity(input.city) : null) ?? host.city;
  const dietLock =
    (input.diet_lock ? normalizeDiet(input.diet_lock) : null) ?? host.diet;
  const blockedAllergens = Array.isArray(input.blocked_allergens)
    ? normalizeAllergens(input.blocked_allergens)
    : host.allergens;

  const db = await getDb();
  await db.run(
    `INSERT INTO group_orders (code, host_user_id, title, city, diet_lock, blocked_allergens_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?)`,
    [
      code,
      host.id,
      title,
      city,
      dietLock,
      JSON.stringify(blockedAllergens),
      new Date().toISOString(),
    ]
  );

  return getGroupOrder(code, db);
}

export async function getGroupOrder(
  code: string,
  exec?: DbExecutor
): Promise<GroupOrderView> {
  const db = exec ?? (await getDb());
  const row = await db.queryOne<GroupRow>(
    "SELECT * FROM group_orders WHERE UPPER(code) = UPPER(?)",
    [code.trim()]
  );

  if (!row) {
    throw Object.assign(new Error(`Group order "${code}" not found`), {
      status: 404,
    });
  }

  const itemRows = await db.queryAll<GroupItemRow>(
    "SELECT * FROM group_order_items WHERE group_code = ? ORDER BY added_at ASC",
    [row.code]
  );

  const items: GroupOrderView["items"] = [];
  let total = 0;

  for (const ir of itemRows) {
    const entry = await getDishWithRestaurant(ir.dish_id, db);
    if (!entry) continue;
    const qty = Number(ir.quantity);
    const lineTotal = Math.round(entry.dish.price * qty * 100) / 100;
    total += lineTotal;
    items.push({
      id: ir.id,
      participant_name: ir.participant_name,
      dish_id: entry.dish.id,
      dish_name: entry.dish.name,
      restaurant_name: entry.restaurant.name,
      unit_price: entry.dish.price,
      quantity: qty,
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

export async function addGroupOrderItem(
  code: string,
  input: { participant_name: string; dish_id: string; quantity?: number }
): Promise<GroupOrderView> {
  const rawQty = Number(input.quantity ?? 1);
  if (!Number.isFinite(rawQty) || rawQty < 1) {
    throw Object.assign(new Error("Quantity must be a positive number"), {
      status: 400,
    });
  }
  const qty = Math.max(1, Math.min(20, Math.floor(rawQty)));
  const db = await getDb();

  return db.transaction(async (tx) => {
    const groupRow = await tx.queryOne<GroupRow>(
      "SELECT * FROM group_orders WHERE UPPER(code) = UPPER(?)",
      [code.trim()]
    );
    if (!groupRow) {
      throw Object.assign(new Error(`Group order "${code}" not found`), {
        status: 404,
      });
    }
    if (groupRow.status !== "OPEN") {
      throw Object.assign(new Error("This group order is already finalized"), {
        status: 400,
      });
    }

    const entry = await getDishWithRestaurant(input.dish_id, tx);
    if (!entry) {
      throw Object.assign(new Error(`Dish "${input.dish_id}" not found`), {
        status: 404,
      });
    }

    const safety = checkDishSafety(
      {
        diet: (groupRow.diet_lock as Diet) || "nonveg",
        allergens: JSON.parse(groupRow.blocked_allergens_json || "[]") as string[],
      },
      entry.dish,
      entry.restaurant
    );
    if (!safety.allowed) {
      throw new GuardrailError(safety.violations, 400);
    }

    const ins = await tx.run(
      `INSERT INTO group_order_items (id, group_code, participant_name, dish_id, quantity, added_at)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM group_orders WHERE code = ? AND status = 'OPEN')`,
      [
        `gi_${randomUUID().slice(0, 10)}`,
        groupRow.code,
        input.participant_name.trim() || "Friend",
        entry.dish.id,
        qty,
        new Date().toISOString(),
        groupRow.code,
      ]
    );
    if (ins.rowsAffected === 0) {
      throw Object.assign(new Error("This group order is already finalized"), {
        status: 400,
      });
    }

    return getGroupOrder(groupRow.code, tx);
  }, "write");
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

interface JoinedDishRestaurantRow {
  d_id: string;
  d_restaurant_id: string;
  d_name: string;
  d_veg_type: string;
  d_jain_friendly: number;
  d_spice_level: number;
  d_allergens_json: string;
  d_price: number;
  d_prep_minutes: number;
  d_rating: number;
  d_is_available?: number;
  r_id: string;
  r_name: string;
  r_city: string;
  r_cuisine: string;
  r_description: string;
  r_lat: number;
  r_lng: number;
  r_rating: number;
  r_open_hours: string;
  r_is_open: number;
  r_price_band: number;
}

export async function finalizeGroupOrderToHostCart(
  host: UserProfile,
  code: string
): Promise<{ group: GroupOrderView; added_count: number }> {
  const db = await getDb();
  const lookupCode = code.trim();

  return db.transaction(async (tx) => {
    const groupRow = await tx.queryOne<GroupRow>(
      "SELECT * FROM group_orders WHERE UPPER(code) = UPPER(?)",
      [lookupCode]
    );
    if (!groupRow) {
      throw Object.assign(new Error(`Group order "${lookupCode}" not found`), {
        status: 404,
      });
    }

    if (groupRow.host_user_id !== host.id) {
      throw Object.assign(new Error("Only the host can import this group order"), {
        status: 403,
        code: "FORBIDDEN",
      });
    }

    assertGroupStatusImportable(groupRow.code, groupRow.status);

    const itemRows = await tx.queryAll<GroupItemRow>(
      "SELECT * FROM group_order_items WHERE group_code = ? ORDER BY added_at ASC",
      [groupRow.code]
    );
    if (itemRows.length === 0) {
      throw Object.assign(new Error("Group order has no items to import"), {
        status: 400,
        code: "EMPTY_GROUP_ORDER",
      });
    }

    // Atomically transition OPEN -> IMPORTING within the same write transaction
    const claim = await tx.run(
      "UPDATE group_orders SET status = 'IMPORTING' WHERE code = ? AND status = 'OPEN'",
      [groupRow.code]
    );
    if (claim.rowsAffected === 0) {
      const latest = await tx.queryOne<{ status: string }>(
        "SELECT status FROM group_orders WHERE code = ?",
        [groupRow.code]
      );
      assertGroupStatusImportable(groupRow.code, latest?.status ?? "IMPORTED");
    }

    // Bulk-load all distinct dishes + restaurants in a single JOIN query (eliminates N+1 / O(N²) lookups)
    const distinctDishIds = Array.from(new Set(itemRows.map((ir) => ir.dish_id)));
    const placeholders = distinctDishIds.map(() => "?").join(", ");
    const joinedRows = await tx.queryAll<JoinedDishRestaurantRow>(
      `SELECT
         d.id AS d_id, d.restaurant_id AS d_restaurant_id, d.name AS d_name,
         d.veg_type AS d_veg_type, d.jain_friendly AS d_jain_friendly,
         d.spice_level AS d_spice_level, d.allergens_json AS d_allergens_json,
         d.price AS d_price, d.prep_minutes AS d_prep_minutes, d.rating AS d_rating,
         d.is_available AS d_is_available,
         r.id AS r_id, r.name AS r_name, r.city AS r_city, r.cuisine AS r_cuisine,
         r.description AS r_description, r.lat AS r_lat, r.lng AS r_lng,
         r.rating AS r_rating, r.open_hours AS r_open_hours, r.is_open AS r_is_open,
         r.price_band AS r_price_band
       FROM dishes d
       JOIN restaurants r ON r.id = d.restaurant_id
       WHERE d.id IN (${placeholders})`,
      distinctDishIds
    );
    const dishMap = new Map<string, { dish: Dish; restaurant: Restaurant }>();
    for (const jr of joinedRows) {
      dishMap.set(jr.d_id, {
        dish: rowToDish({
          id: jr.d_id,
          restaurant_id: jr.d_restaurant_id,
          name: jr.d_name,
          veg_type: jr.d_veg_type,
          jain_friendly: jr.d_jain_friendly,
          spice_level: jr.d_spice_level,
          allergens_json: jr.d_allergens_json,
          price: jr.d_price,
          prep_minutes: jr.d_prep_minutes,
          rating: jr.d_rating,
          is_available: jr.d_is_available,
        }),
        restaurant: rowToRestaurant({
          id: jr.r_id,
          name: jr.r_name,
          city: jr.r_city,
          cuisine: jr.r_cuisine,
          description: jr.r_description,
          lat: jr.r_lat,
          lng: jr.r_lng,
          rating: jr.r_rating,
          open_hours: jr.r_open_hours,
          is_open: jr.r_is_open,
          price_band: jr.r_price_band,
        }),
      });
    }

    // Bulk-load existing host cart quantities for those distinct dishes in a single query
    const existingCartRows = await tx.queryAll<{ dish_id: string; quantity: number }>(
      `SELECT dish_id, quantity FROM cart_items WHERE user_id = ? AND dish_id IN (${placeholders})`,
      [host.id, ...distinctDishIds]
    );
    const existingQtyByDish = new Map<string, number>();
    for (const cr of existingCartRows) {
      existingQtyByDish.set(cr.dish_id, Number(cr.quantity));
    }

    // Validate every item and aggregate final per-dish quantities in memory before writing
    const runningQtyByDish = new Map<string, number>();
    const viewItems: GroupOrderView["items"] = [];
    let total = 0;
    let added = 0;

    for (const ir of itemRows) {
      const entry = dishMap.get(ir.dish_id);
      if (!entry) continue;

      const qty = Math.floor(Number(ir.quantity));
      if (!Number.isFinite(qty) || qty < 1 || qty > 50) {
        throw Object.assign(new Error("Quantity must be between 1 and 50"), {
          status: 400,
        });
      }

      const safety = checkDishSafety(host, entry.dish, entry.restaurant);
      if (!safety.allowed) {
        throw new GuardrailError(safety.violations, 400);
      }

      const prevQty =
        runningQtyByDish.get(entry.dish.id) ??
        existingQtyByDish.get(entry.dish.id) ??
        0;
      const newQty = prevQty + qty;
      if (newQty > 50) {
        throw Object.assign(new Error("Maximum 50 units per dish in cart"), {
          status: 400,
        });
      }
      runningQtyByDish.set(entry.dish.id, newQty);

      const lineTotal = Math.round(entry.dish.price * qty * 100) / 100;
      total += lineTotal;
      added += qty;
      viewItems.push({
        id: ir.id,
        participant_name: ir.participant_name,
        dish_id: entry.dish.id,
        dish_name: entry.dish.name,
        restaurant_name: entry.restaurant.name,
        unit_price: entry.dish.price,
        quantity: qty,
        line_total: lineTotal,
      });
    }

    if (viewItems.length === 0) {
      throw Object.assign(new Error("Group order has no items to import"), {
        status: 400,
        code: "EMPTY_GROUP_ORDER",
      });
    }

    // Apply one upsert per distinct dish inside the SAME transaction; any failure rolls back completely.
    const nowIso = new Date().toISOString();
    for (const [dishId, finalQty] of runningQtyByDish.entries()) {
      await tx.run(
        `INSERT INTO cart_items (user_id, dish_id, quantity, added_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = excluded.quantity`,
        [host.id, dishId, finalQty, nowIso]
      );
    }

    await tx.run("UPDATE group_orders SET status = 'IMPORTED' WHERE code = ?", [
      groupRow.code,
    ]);

    const groupView: GroupOrderView = {
      code: groupRow.code,
      host_user_id: groupRow.host_user_id,
      title: groupRow.title,
      city: groupRow.city,
      diet_lock: (groupRow.diet_lock as Diet) || null,
      blocked_allergens: JSON.parse(groupRow.blocked_allergens_json || "[]") as string[],
      status: "IMPORTED",
      share_path: `/group/${groupRow.code}`,
      share_url: buildShareUrl(`/group/${groupRow.code}`),
      items: viewItems,
      total: Math.round(total * 100) / 100,
      created_at: groupRow.created_at,
    };

    return { group: groupView, added_count: added };
  }, "write");
}
