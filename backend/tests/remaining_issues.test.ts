import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../src/server";
import { getDb } from "../src/db";
import { runGenieTurn } from "../src/agent/genieAgent";
import { getUserById } from "../src/services/authService";
import { getCart } from "../src/services/cartService";
import { listOrders, stopAllOrderSimulations } from "../src/services/orderService";

interface TestResult {
  name: string;
  actual: string;
  status: "PASS" | "FAIL";
}

async function getCartCount(userId: string): Promise<number> {
  const db = await getDb();
  const row = await db.queryOne<{ c: number }>(
    "SELECT COUNT(*) AS c FROM cart_items WHERE user_id = ?",
    [userId]
  );
  return Number(row?.c ?? 0);
}

async function getDbOrderStatus(
  orderId: string
): Promise<{ status: string; historyLen: number }> {
  const db = await getDb();
  const row = (await db.queryOne<{ status: string; status_history_json: string }>(
    "SELECT status, status_history_json FROM orders WHERE id = ?",
    [orderId]
  ))!;
  return { status: row.status, historyLen: JSON.parse(row.status_history_json).length };
}

async function run() {
  const app = await createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;
  const results: TestResult[] = [];

  async function runCase(name: string, fn: () => Promise<string>) {
    try {
      const actual = await fn();
      results.push({ name, actual, status: "PASS" });
    } catch (err) {
      results.push({
        name,
        actual: err instanceof Error ? err.message : String(err),
        status: "FAIL",
      });
    }
  }

  async function mint(diet = "veg", allergens: string[] = ["peanut"]) {
    const r = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet, allergens, city: "Bengaluru", budget: 1000 }),
    });
    assert.equal(r.status, 200);
    return (await r.json()) as { token: string; user: { id: string } };
  }

  try {
    // 1. Clear cart functionality (REST + Genie chat)
    await runCase("1. Clear cart (REST DELETE /api/cart + Genie chat 'clear cart')", async () => {
      const u = await mint();
      const auth = { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` };
      await fetch(`${baseUrl}/api/cart/items`, { method: "POST", headers: auth, body: JSON.stringify({ dish_id: "D0001", quantity: 2 }) });
      await fetch(`${baseUrl}/api/cart/items`, { method: "POST", headers: auth, body: JSON.stringify({ dish_id: "D0005", quantity: 1 }) });
      assert.equal(await getCartCount(u.user.id), 2);

      const delResp = await fetch(`${baseUrl}/api/cart`, { method: "DELETE", headers: { Authorization: `Bearer ${u.token}` } });
      assert.equal(delResp.status, 200);
      assert.equal(await getCartCount(u.user.id), 0);

      // Now test via Genie chat with active preview
      await fetch(`${baseUrl}/api/cart/items`, { method: "POST", headers: auth, body: JSON.stringify({ dish_id: "D0001", quantity: 1 }) });
      await fetch(`${baseUrl}/api/cart/items`, { method: "POST", headers: auth, body: JSON.stringify({ dish_id: "D0006", quantity: 1 }) });
      const userObj = (await getUserById(u.user.id))!;
      const out = await runGenieTurn(userObj, "clear my cart");
      assert.equal(await getCartCount(u.user.id), 0);
      assert.equal(out.preview, null);
      assert.match(out.reply, /cleared your cart/i);
      return `REST cleared 2->0; Genie 'clear my cart' cleared 2->0 & nulled preview`;
    });

    // 2. Individual & multiple item removal (REST + Genie chat)
    await runCase("2. Individual & multiple item removal (REST + Genie chat)", async () => {
      const u = await mint();
      const userObj = (await getUserById(u.user.id))!;
      const auth = { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` };

      // Add 3 dishes at R001: D0001 (Mysore Masala Dosa), D0005 (Idli Sambar), D0006 (Medu Vada)
      await fetch(`${baseUrl}/api/cart/items`, { method: "POST", headers: auth, body: JSON.stringify({ dish_id: "D0001", quantity: 1 }) });
      await fetch(`${baseUrl}/api/cart/items`, { method: "POST", headers: auth, body: JSON.stringify({ dish_id: "D0005", quantity: 1 }) });
      await fetch(`${baseUrl}/api/cart/items`, { method: "POST", headers: auth, body: JSON.stringify({ dish_id: "D0006", quantity: 1 }) });
      assert.equal(await getCartCount(u.user.id), 3);

      // Remove 1 item via Genie chat: "remove the dosa"
      const r1 = await runGenieTurn(userObj, "remove the dosa");
      assert.equal(await getCartCount(u.user.id), 2);
      assert.equal((await getCart(userObj)).items.some((i) => i.dish_id === "D0001"), false);
      assert.ok(r1.preview, "Preview should refresh for remaining 2 items");

      // Remove 2 items at once via Genie chat: "remove idli and vada"
      const r2 = await runGenieTurn(userObj, "remove idli and vada");
      assert.equal(await getCartCount(u.user.id), 0);
      assert.equal(r2.preview, null);
      assert.match(r2.reply, /empty/i);
      return `3 -> remove 'dosa' (2, preview refreshed) -> remove 'idli and vada' (0, empty)`;
    });

    // 3. Cancel unconfirmed order preview invalidates confirmation_id & creates 0 orders
    await runCase("3. Cancel unconfirmed order preview invalidates confirmation_id", async () => {
      const u = await mint();
      const userObj = (await getUserById(u.user.id))!;
      const t1 = await runGenieTurn(userObj, "order something spicy under 300");
      assert.ok(t1.preview?.confirmation_id);
      const oldConf = t1.preview!.confirmation_id;

      const t2 = await runGenieTurn(userObj, "cancel this order");
      assert.equal(t2.preview, null);
      assert.equal((await listOrders(userObj)).length, 0);
      assert.match(t2.reply, /cancelled your unconfirmed order preview/i);

      // Trying to place with cancelled preview's confirmation_id MUST fail (expired!)
      const hijack = await fetch(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
        body: JSON.stringify({ confirmation_id: oldConf }),
      });
      assert.equal(hijack.status, 400);
      assert.equal(((await hijack.json()) as { code: string }).code, "CONFIRMATION_EXPIRED");
      assert.equal((await listOrders(userObj)).length, 0);
      return `Preview ${oldConf} cancelled -> orders=0; replay rejected 400 (CONFIRMATION_EXPIRED)`;
    });

    // 4. Cancel already-placed order (Genie chat & REST)
    await runCase("4. Cancel already-placed order via Genie chat (no active preview)", async () => {
      const u = await mint();
      const userObj = (await getUserById(u.user.id))!;
      const t1 = await runGenieTurn(userObj, "order something spicy under 300");
      assert.ok(t1.preview);
      const t2 = await runGenieTurn(userObj, "yes");
      const ordId = t2.order!.id;
      assert.equal((await getDbOrderStatus(ordId)).status, "PLACED");

      const t3 = await runGenieTurn(userObj, "cancel my order");
      assert.equal(t3.order?.status, "CANCELLED");
      assert.equal((await getDbOrderStatus(ordId)).status, "CANCELLED");
      return `Order ${ordId}: PLACED -> CANCELLED persisted in SQLite`;
    });

    // 5 & 6 & 7. Full lifecycle PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED + DB + Refresh
    await runCase("5-7. Complete lifecycle saved in DB & preserved across simulated browser refresh", async () => {
      const u = await mint();
      const auth = { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` };
      await fetch(`${baseUrl}/api/cart/items`, { method: "POST", headers: auth, body: JSON.stringify({ dish_id: "D0001", quantity: 1 }) });
      const prev = (await (await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers: { Authorization: `Bearer ${u.token}` } })).json()) as { confirmation_id: string };
      const ord = (await (await fetch(`${baseUrl}/api/orders`, { method: "POST", headers: auth, body: JSON.stringify({ confirmation_id: prev.confirmation_id }) })).json()) as { id: string; status: string };
      assert.equal(ord.status, "PLACED");

      const stages = ["ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
      for (let i = 0; i < stages.length; i++) {
        const expected = stages[i]!;
        const upd = await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
          method: "PATCH",
          headers: auth,
          body: JSON.stringify({ status: expected }),
        });
        assert.equal(upd.status, 200);
        const dbState = await getDbOrderStatus(ord.id);
        assert.equal(dbState.status, expected);
        assert.equal(dbState.historyLen, i + 2);

        // Simulated browser refresh fetch
        const listResp = (await (await fetch(`${baseUrl}/api/orders`, { headers: { Authorization: `Bearer ${u.token}` } })).json()) as {
          orders: { id: string; status: string }[];
        };
        assert.equal(listResp.orders.find((o) => o.id === ord.id)?.status, expected);
      }
      return `${ord.id}: PLACED->ACCEPTED->PREPARING->OUT_FOR_DELIVERY->DELIVERED (DB history=5, refresh synced)`;
    });

    // 8 & 9. Unique order IDs & previous order does NOT interfere with new order or pending preview cancel
    await runCase("8-9. Previous order does NOT interfere with new preview/cancel/order; unique IDs", async () => {
      const u = await mint();
      const userObj = (await getUserById(u.user.id))!;

      // Place Order #1 and advance to ACCEPTED
      await runGenieTurn(userObj, "order something spicy under 300");
      const o1Turn = await runGenieTurn(userObj, "yes");
      const order1Id = o1Turn.order!.id;
      await fetch(`${baseUrl}/api/orders/${order1Id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
        body: JSON.stringify({ status: "ACCEPTED" }),
      });
      assert.equal((await getDbOrderStatus(order1Id)).status, "ACCEPTED");

      // Start Order #2 preview, then say "cancel order" -> MUST cancel ONLY preview #2, NOT Order #1!
      const p2 = await runGenieTurn(userObj, "order something spicy under 300");
      assert.ok(p2.preview);
      const cancelPrev = await runGenieTurn(userObj, "cancel order");
      assert.equal(cancelPrev.preview, null);
      assert.equal((await getDbOrderStatus(order1Id)).status, "ACCEPTED", "Order #1 MUST NOT be cancelled when cancelling preview #2!");
      assert.equal((await listOrders(userObj)).length, 1);

      // Now place Order #2 -> gets unique ID while Order #1 stays ACCEPTED
      const p3 = await runGenieTurn(userObj, "yes"); // re-previews since old preview was cancelled
      assert.ok(p3.preview, "After cancelling preview, 'yes' should ask to confirm new preview first");
      const o2Turn = await runGenieTurn(userObj, "yes");
      const order2Id = o2Turn.order!.id;
      assert.notEqual(order1Id, order2Id);
      assert.equal((await getDbOrderStatus(order1Id)).status, "ACCEPTED");
      assert.equal((await getDbOrderStatus(order2Id)).status, "PLACED");
      assert.equal((await listOrders(userObj)).length, 2);

      return `Order1=${order1Id}(ACCEPTED untouched), preview cancelled cleanly, Order2=${order2Id}(PLACED, unique)`;
    });
  } finally {
    stopAllOrderSimulations();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log("\n=== Remaining Issues Verification Report ===\n");
  for (const r of results) {
    console.log(`[${r.status}] ${r.name}`);
    console.log(`       Actual: ${r.actual}`);
  }
  const failed = results.filter((r) => r.status === "FAIL").length;
  console.log(`\nSummary: ${results.length - failed}/${results.length} PASSED, ${failed} FAILED\n`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error("Remaining issues test crashed:", err);
  process.exit(1);
});
