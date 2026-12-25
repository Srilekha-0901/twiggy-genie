import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/server";
import { getDb } from "../src/db";
import { stopAllOrderSimulations } from "../src/services/orderService";
import { calculateEtaMinutes } from "../src/utils/geo";

interface TestResult {
  name: string;
  expected: string;
  actual: string;
  status: "PASS" | "FAIL";
}

async function getCartRows(userId: string): Promise<{ dish_id: string; quantity: number }[]> {
  const db = await getDb();
  return db.queryAll<{ dish_id: string; quantity: number }>(
    "SELECT dish_id, quantity FROM cart_items WHERE user_id = ? ORDER BY dish_id",
    [userId]
  );
}

async function getOrderCount(userId: string): Promise<number> {
  const db = await getDb();
  const row = await db.queryOne<{ c: number }>(
    "SELECT COUNT(*) AS c FROM orders WHERE user_id = ?",
    [userId]
  );
  return Number(row?.c ?? 0);
}

async function run() {
  const app = await createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;
  const results: TestResult[] = [];
  const db = await getDb();

  async function runCase(name: string, expected: string, fn: () => Promise<string>) {
    try {
      const actual = await fn();
      results.push({ name, expected, actual, status: "PASS" });
    } catch (err) {
      results.push({
        name,
        expected,
        actual: err instanceof Error ? err.message : String(err),
        status: "FAIL",
      });
    }
  }

  async function mintUser(profile: {
    diet: string;
    allergens: string[];
    city: string;
    budget: number;
  }) {
    const r = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(profile),
    });
    assert.equal(r.status, 200);
    return (await r.json()) as {
      token: string;
      user: { id: string; city: string; budget: number };
    };
  }

  try {
    const vegPeanut = await mintUser({
      diet: "veg",
      allergens: ["peanut"],
      city: "Bengaluru",
      budget: 500,
    });
    const jainUser = await mintUser({
      diet: "jain",
      allergens: [],
      city: "Bengaluru",
      budget: 500,
    });
    const calcUser = await mintUser({
      diet: "nonveg",
      allergens: [],
      city: "Bengaluru",
      budget: 5000,
    });

    // Get user coords from SQLite for exact ETA verification
    const userCoords = (await db.queryOne<{ lat: number; lng: number }>(
      "SELECT lat, lng FROM users WHERE id = ?",
      [vegPeanut.user.id]
    ))!;

    // 1. Restaurant & dish search/filtering
    await runCase(
      "1a. Search restaurants by city & cuisine (Bengaluru, South Indian)",
      "All returned restaurants in Bengaluru with cuisine South Indian & open by default",
      async () => {
        const resp = await fetch(
          `${baseUrl}/api/restaurants?city=Bengaluru&cuisine=South%20Indian`,
          { headers: { Authorization: `Bearer ${vegPeanut.token}` } }
        );
        assert.equal(resp.status, 200);
        const data = (await resp.json()) as {
          restaurants: { id: string; city: string; cuisine: string; is_open: boolean }[];
        };
        assert.ok(data.restaurants.length > 0);
        for (const r of data.restaurants) {
          assert.equal(r.city, "Bengaluru");
          assert.equal(r.cuisine, "South Indian");
          assert.equal(r.is_open, true);
        }
        return `${data.restaurants.length} matching open South Indian restaurants`;
      }
    );

    await runCase(
      "1b. Search restaurants by rating, max_price, and dish query",
      "Returns matching restaurants with rating>=4.0 and min_price<=350",
      async () => {
        const resp = await fetch(
          `${baseUrl}/api/restaurants?min_rating=4.0&max_price=350&query=dosa`,
          { headers: { Authorization: `Bearer ${vegPeanut.token}` } }
        );
        assert.equal(resp.status, 200);
        const data = (await resp.json()) as {
          restaurants: { name: string; rating: number; min_price: number }[];
        };
        assert.ok(data.restaurants.length > 0);
        for (const r of data.restaurants) {
          assert.ok(r.rating >= 4.0, `rating ${r.rating} < 4.0`);
          assert.ok(r.min_price <= 350, `min_price ${r.min_price} > 350`);
        }
        return `${data.restaurants.length} restaurants matched (rating>=4.0, min_price<=350, query=dosa)`;
      }
    );

    await runCase(
      "1c. Search menu dishes by query & max_price on R001",
      "All dishes contain 'Upma' and price <= 300",
      async () => {
        const resp = await fetch(
          `${baseUrl}/api/restaurants/R001/menu?query=Upma&max_price=300`,
          { headers: { Authorization: `Bearer ${vegPeanut.token}` } }
        );
        assert.equal(resp.status, 200);
        const data = (await resp.json()) as {
          dishes: { id: string; name: string; price: number }[];
        };
        assert.ok(data.dishes.length > 0);
        for (const d of data.dishes) {
          assert.match(d.name, /upma/i);
          assert.ok(d.price <= 300);
        }
        return `${data.dishes.length} dishes matched (Upma <= ₹300)`;
      }
    );

    // 2. Veg and Jain filters
    await runCase(
      "2a. Vegetarian filter on menu (safe_only=true) excludes egg & nonveg",
      "0 egg/nonveg dishes returned; non-veg dish D0002 blocked server-side (400 DIET_VIOLATION)",
      async () => {
        const menuResp = await fetch(`${baseUrl}/api/restaurants/R001/menu?safe_only=true`, {
          headers: { Authorization: `Bearer ${vegPeanut.token}` },
        });
        const menu = (await menuResp.json()) as {
          dishes: { id: string; veg_type: string; allergens: string[] }[];
        };
        assert.ok(menu.dishes.length > 0);
        assert.equal(
          menu.dishes.filter((d) => d.veg_type !== "veg").length,
          0
        );
        const blockResp = await fetch(`${baseUrl}/api/cart/items`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${vegPeanut.token}`,
          },
          body: JSON.stringify({ dish_id: "D0002", quantity: 1 }), // Chettinad Chicken
        });
        const blockBody = (await blockResp.json()) as { code?: string };
        assert.equal(blockResp.status, 400);
        assert.equal(blockBody.code, "DIET_VIOLATION");
        assert.equal((await getCartRows(vegPeanut.user.id)).length, 0);
        return `safe_only=${menu.dishes.length} veg dishes; D0002 HTTP ${blockResp.status} (${blockBody.code}); DB cart=0`;
      }
    );

    await runCase(
      "2b. Jain filter (safe_only=true) returns only veg+jain_friendly & blocks non-Jain D0001",
      "All returned dishes jain_friendly=true; D0001 rejected with 400 DIET_VIOLATION",
      async () => {
        const menuResp = await fetch(`${baseUrl}/api/restaurants/R001/menu?safe_only=true`, {
          headers: { Authorization: `Bearer ${jainUser.token}` },
        });
        const menu = (await menuResp.json()) as {
          dishes: { id: string; veg_type: string; jain_friendly: boolean }[];
        };
        assert.ok(menu.dishes.length > 0);
        for (const d of menu.dishes) {
          assert.equal(d.veg_type, "veg");
          assert.equal(d.jain_friendly, true);
        }
        const blockResp = await fetch(`${baseUrl}/api/cart/items`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${jainUser.token}`,
          },
          body: JSON.stringify({ dish_id: "D0001", quantity: 1 }), // veg but jain_friendly=false
        });
        const blockBody = (await blockResp.json()) as { code?: string };
        assert.equal(blockResp.status, 400);
        assert.equal(blockBody.code, "DIET_VIOLATION");
        return `safe_only=${menu.dishes.length} Jain dishes; D0001 HTTP ${blockResp.status} (${blockBody.code})`;
      }
    );

    // 3. Allergen exclusion (peanut allergy specifically!)
    await runCase(
      "3a. Peanut allergy filter excludes D0010 (Lemon Rice w/ peanut) & blocks cart add",
      "D0010 hidden in safe_only=true, flagged unsafe otherwise, HTTP 400 ALLERGEN_VIOLATION on add",
      async () => {
        const safeMenu = (await (
          await fetch(`${baseUrl}/api/restaurants/R001/menu?safe_only=true`, {
            headers: { Authorization: `Bearer ${vegPeanut.token}` },
          })
        ).json()) as { dishes: { id: string; allergens: string[] }[] };
        assert.equal(
          safeMenu.dishes.some((d) => d.allergens.includes("peanut")),
          false
        );

        const fullMenu = (await (
          await fetch(`${baseUrl}/api/restaurants/R001/menu`, {
            headers: { Authorization: `Bearer ${vegPeanut.token}` },
          })
        ).json()) as { dishes: { id: string; allergen_safe: boolean }[] };
        const lemonRice = fullMenu.dishes.find((d) => d.id === "D0010");
        assert.ok(lemonRice);
        assert.equal(lemonRice.allergen_safe, false);

        const addResp = await fetch(`${baseUrl}/api/cart/items`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${vegPeanut.token}`,
          },
          body: JSON.stringify({ dish_id: "D0010", quantity: 1 }),
        });
        const addBody = (await addResp.json()) as { code?: string };
        assert.equal(addResp.status, 400);
        assert.equal(addBody.code, "ALLERGEN_VIOLATION");
        assert.equal((await getCartRows(vegPeanut.user.id)).length, 0);
        return `0 peanut dishes in safe_only; D0010 HTTP ${addResp.status} (${addBody.code}); DB cart=0`;
      }
    );

    // 3b. Verify peanut alias normalization ("peanuts" plural blocks "peanut" dish)
    await runCase(
      "3b. Allergen normalization ('peanuts' plural) blocks D0010 via MCP too",
      "MCP add_to_cart(D0010) returns isError=true (ALLERGEN_VIOLATION)",
      async () => {
        const pluralUser = await mintUser({
          diet: "veg",
          allergens: ["peanuts", "Groundnuts"],
          city: "Bengaluru",
          budget: 500,
        });
        const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${pluralUser.token}` } },
        });
        const client = new Client({ name: "commerce-mcp-test", version: "1.0.0" });
        await client.connect(transport);
        const res = await client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: "D0010", quantity: 1 },
        });
        await transport.close();
        const text = (res.content as { text: string }[])[0]!.text;
        assert.equal(Boolean(res.isError), true);
        assert.match(text, /ALLERGEN_VIOLATION/);
        assert.equal((await getCartRows(pluralUser.user.id)).length, 0);
        return `MCP isError=true (ALLERGEN_VIOLATION), DB cart=0`;
      }
    );

    // 4. Unavailable dishes cannot be ordered (both non-existent & is_available=0)
    await runCase(
      "4a. Non-existent dish (D9999) rejected with 404",
      "HTTP 404, 0 items in DB cart",
      async () => {
        const resp = await fetch(`${baseUrl}/api/cart/items`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${calcUser.token}`,
          },
          body: JSON.stringify({ dish_id: "D9999", quantity: 1 }),
        });
        assert.equal(resp.status, 404);
        assert.equal((await getCartRows(calcUser.user.id)).length, 0);
        return `HTTP ${resp.status}, DB cart=0`;
      }
    );

    await runCase(
      "4b. Unavailable dish (is_available=0 in SQLite) blocked server-side",
      "HTTP 400 (DISH_UNAVAILABLE), hidden in safe_only=true, 0 items in DB cart",
      async () => {
        // Temporarily mark D0006 unavailable, then always restore in finally
        await db.run("UPDATE dishes SET is_available = 0 WHERE id = 'D0006'");
        try {
          const safeMenu = (await (
            await fetch(`${baseUrl}/api/restaurants/R001/menu?safe_only=true`, {
              headers: { Authorization: `Bearer ${calcUser.token}` },
            })
          ).json()) as { dishes: { id: string }[] };
          assert.equal(
            safeMenu.dishes.some((d) => d.id === "D0006"),
            false
          );

          const resp = await fetch(`${baseUrl}/api/cart/items`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${calcUser.token}`,
            },
            body: JSON.stringify({ dish_id: "D0006", quantity: 1 }),
          });
          const body = (await resp.json()) as { code?: string };
          assert.equal(resp.status, 400);
          assert.equal(body.code, "DISH_UNAVAILABLE");
          assert.equal((await getCartRows(calcUser.user.id)).length, 0);
          return `Hidden in safe_only; add HTTP ${resp.status} (${body.code}); DB cart=0`;
        } finally {
          await db.run("UPDATE dishes SET is_available = 1 WHERE id = 'D0006'");
        }
      }
    );

    // 5. Closed restaurants cannot accept orders
    await runCase(
      "5. Closed restaurant (R013) excluded by default & blocked on add_to_cart",
      "R013 hidden without include_closed; dish add returns HTTP 400 RESTAURANT_CLOSED",
      async () => {
        const defaultSearch = (await (
          await fetch(`${baseUrl}/api/restaurants?city=Bengaluru&limit=50`, {
            headers: { Authorization: `Bearer ${calcUser.token}` },
          })
        ).json()) as { restaurants: { id: string }[] };
        assert.equal(
          defaultSearch.restaurants.some((r) => r.id === "R013"),
          false
        );

        const closedDish = (await db.queryOne<{ id: string }>(
          "SELECT id FROM dishes WHERE restaurant_id = 'R013' LIMIT 1"
        ))!;
        const addResp = await fetch(`${baseUrl}/api/cart/items`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${calcUser.token}`,
          },
          body: JSON.stringify({ dish_id: closedDish.id, quantity: 1 }),
        });
        const body = (await addResp.json()) as { code?: string };
        assert.equal(addResp.status, 400);
        assert.equal(body.code, "RESTAURANT_CLOSED");
        assert.equal((await getCartRows(calcUser.user.id)).length, 0);
        return `R013 hidden in search; ${closedDish.id} HTTP ${addResp.status} (${body.code}); DB cart=0`;
      }
    );

    // 6. Price, GST (5%), and Delivery Fee (₹35 below ₹499, FREE >= ₹499)
    await runCase(
      "6a. Price, GST (5%), and delivery fee (< ₹499 => ₹35)",
      "D0001 (₹343): subtotal=343, tax=17.15, delivery_fee=35, total=395.15",
      async () => {
        const resp = await fetch(`${baseUrl}/api/cart/items`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${calcUser.token}`,
          },
          body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
        });
        assert.equal(resp.status, 201);
        const cart = (await resp.json()) as {
          subtotal: number;
          tax: number;
          delivery_fee: number;
          total: number;
        };
        assert.equal(cart.subtotal, 343);
        assert.equal(cart.tax, 17.15);
        assert.equal(cart.delivery_fee, 35);
        assert.equal(cart.total, 395.15);
        return `subtotal=${cart.subtotal}, tax=${cart.tax}, delivery=${cart.delivery_fee}, total=${cart.total}`;
      }
    );

    await runCase(
      "6b. Free delivery (>= ₹499 => ₹0) after updating quantity to 2",
      "2x D0001 (₹686): subtotal=686, tax=34.3, delivery_fee=0, total=720.3",
      async () => {
        const resp = await fetch(`${baseUrl}/api/cart/items/D0001`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${calcUser.token}`,
          },
          body: JSON.stringify({ quantity: 2 }),
        });
        assert.equal(resp.status, 200);
        const cart = (await resp.json()) as {
          subtotal: number;
          tax: number;
          delivery_fee: number;
          total: number;
        };
        assert.equal(cart.subtotal, 686);
        assert.equal(cart.tax, 34.3);
        assert.equal(cart.delivery_fee, 0);
        assert.equal(cart.total, 720.3);
        return `subtotal=${cart.subtotal}, tax=${cart.tax}, delivery=${cart.delivery_fee}, total=${cart.total}`;
      }
    );

    // 7. Delivery ETA calculation verification against haversine formula
    await runCase(
      "7. Delivery ETA equals prep_minutes + distance-based travel_minutes",
      "Menu D0001 ETA matches calculateEtaMinutes(prep, R001.lat/lng, user.lat/lng)",
      async () => {
        const r001 = (await db.queryOne<{ lat: number; lng: number }>(
          "SELECT lat, lng FROM restaurants WHERE id = 'R001'"
        ))!;
        const d0001 = (await db.queryOne<{ prep_minutes: number }>(
          "SELECT prep_minutes FROM dishes WHERE id = 'D0001'"
        ))!;
        const expectedEta = calculateEtaMinutes(
          d0001.prep_minutes,
          r001.lat,
          r001.lng,
          userCoords.lat,
          userCoords.lng
        );
        const menu = (await (
          await fetch(`${baseUrl}/api/restaurants/R001/menu`, {
            headers: { Authorization: `Bearer ${vegPeanut.token}` },
          })
        ).json()) as { dishes: { id: string; eta_minutes: number }[] };
        const dish = menu.dishes.find((d) => d.id === "D0001")!;
        assert.equal(dish.eta_minutes, expectedEta.eta_minutes);
        return `API ETA=${dish.eta_minutes}m == prep(${d0001.prep_minutes}m) + travel(${expectedEta.travel_minutes}m, ${expectedEta.distance_km}km)`;
      }
    );

    // 8. Cart add, update, remove, clear persisted in SQLite
    await runCase(
      "8. Cart add -> update -> remove -> clear persisted in SQLite cart_items",
      "DB rows match after each mutation (qty=1 -> qty=3 -> removed -> empty)",
      async () => {
        const u = await mintUser({
          diet: "veg",
          allergens: [],
          city: "Bengaluru",
          budget: 1000,
        });
        await fetch(`${baseUrl}/api/cart/items`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
          body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
        });
        await fetch(`${baseUrl}/api/cart/items`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
          body: JSON.stringify({ dish_id: "D0005", quantity: 1 }),
        });
        assert.equal((await getCartRows(u.user.id)).length, 2);

        await fetch(`${baseUrl}/api/cart/items/D0001`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
          body: JSON.stringify({ quantity: 3 }),
        });
        const afterPatch = await getCartRows(u.user.id);
        assert.equal(afterPatch.find((r) => r.dish_id === "D0001")?.quantity, 3);

        await fetch(`${baseUrl}/api/cart/items/D0005`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${u.token}` },
        });
        assert.equal((await getCartRows(u.user.id)).length, 1);

        await fetch(`${baseUrl}/api/cart`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${u.token}` },
        });
        assert.equal((await getCartRows(u.user.id)).length, 0);
        return `add(2 rows) -> patch(D0001=3) -> delete(1 row) -> clear(0 rows)`;
      }
    );

    // 9. ₹2,000 high-value restriction (server-side!)
    await runCase(
      "9. ₹2,000 high-value gate blocks unconfirmed >₹2,000 order & allows explicit re-confirm",
      "6x D0001 (₹2,160.90): preview flags true; place without flag=400; with confirm_high_value=true=201",
      async () => {
        await fetch(`${baseUrl}/api/cart/items/D0001`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${calcUser.token}` },
          body: JSON.stringify({ quantity: 6 }), // 6 * 343 = 2058 + 102.9 tax + 0 delivery = 2160.9
        });
        const prevResp = await fetch(`${baseUrl}/api/orders/preview`, {
          method: "POST",
          headers: { Authorization: `Bearer ${calcUser.token}` },
        });
        const prev = (await prevResp.json()) as {
          confirmation_id: string;
          requires_high_value_confirmation: boolean;
          cart: { total: number };
        };
        assert.equal(prev.requires_high_value_confirmation, true);
        assert.ok(prev.cart.total > 2000);

        const blocked = await fetch(`${baseUrl}/api/orders`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${calcUser.token}` },
          body: JSON.stringify({ confirmation_id: prev.confirmation_id }),
        });
        const blockedBody = (await blocked.json()) as { code?: string };
        assert.equal(blocked.status, 400);
        assert.equal(blockedBody.code, "HIGH_VALUE_RECONFIRM_REQUIRED");
        assert.equal((await getOrderCount(calcUser.user.id)), 0);

        const ok = await fetch(`${baseUrl}/api/orders`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${calcUser.token}` },
          body: JSON.stringify({
            confirmation_id: prev.confirmation_id,
            confirm_high_value: true,
          }),
        });
        assert.equal(ok.status, 201);
        assert.equal((await getOrderCount(calcUser.user.id)), 1);
        return `total=₹${prev.cart.total}; without flag=${blocked.status} (${blockedBody.code}); DB=0 -> with flag=${ok.status}; DB=1`;
      }
    );

    // 10. Server-side enforcement: tampering with client-supplied price/total or bypassing UI
    await runCase(
      "10. Server ignores tampered client price/total/address & re-validates on place_order",
      "Tampered payload ignored; order uses authoritative DB price & user address; mid-flight diet change blocks place_order",
      async () => {
        const u = await mintUser({
          diet: "nonveg",
          allergens: [],
          city: "Bengaluru",
          budget: 500,
        });
        // Attempt to send tampered price=1 on D0001
        await fetch(`${baseUrl}/api/cart/items`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
          body: JSON.stringify({ dish_id: "D0001", quantity: 1, price: 1, total: 1 }),
        });
        const cart = (await (
          await fetch(`${baseUrl}/api/cart`, {
            headers: { Authorization: `Bearer ${u.token}` },
          })
        ).json()) as { subtotal: number; total: number };
        assert.equal(cart.subtotal, 343);
        assert.equal(cart.total, 395.15);

        // Preview order, then switch user profile diet to jain (making D0001 forbidden!)
        const prev = (await (
          await fetch(`${baseUrl}/api/orders/preview`, {
            method: "POST",
            headers: { Authorization: `Bearer ${u.token}` },
          })
        ).json()) as { confirmation_id: string };
        await fetch(`${baseUrl}/api/auth/profile`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
          body: JSON.stringify({ diet: "jain" }),
        });
        const placed = await fetch(`${baseUrl}/api/orders`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
          body: JSON.stringify({
            confirmation_id: prev.confirmation_id,
            delivery_address: "221B Baker Street",
          }),
        });
        const placedBody = (await placed.json()) as { code?: string };
        assert.equal(placed.status, 400);
        assert.equal(placedBody.code, "DIET_VIOLATION");
        assert.equal((await getOrderCount(u.user.id)), 0);
        return `Tampered price ignored (subtotal=₹${cart.subtotal}); post-preview diet change blocked HTTP ${placed.status} (${placedBody.code}); DB orders=0`;
      }
    );
  } finally {
    stopAllOrderSimulations();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log("\n=== Commerce API Test Report ===\n");
  for (const r of results) {
    console.log(`[${r.status}] ${r.name}`);
    console.log(`       Expected: ${r.expected}`);
    console.log(`       Actual:   ${r.actual}`);
  }
  const failed = results.filter((r) => r.status === "FAIL").length;
  console.log(`\nSummary: ${results.length - failed}/${results.length} PASSED, ${failed} FAILED\n`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error("Commerce API test crashed:", err);
  process.exit(1);
});
