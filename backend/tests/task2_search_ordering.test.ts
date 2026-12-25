import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/server";
import { getDb } from "../src/db";
import { stopAllOrderSimulations } from "../src/services/orderService";

interface TestResult {
  name: string;
  actual: string;
  status: "PASS" | "FAIL";
}

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Pune", "Chennai"];

async function run() {
  const app = await createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;
  const db = await getDb();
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

  try {
    const userRes = (await (
      await fetch(`${baseUrl}/api/eval/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          diet: "nonveg",
          allergens: [],
          city: "Bengaluru",
          budget: 1000,
        }),
      })
    ).json()) as { token: string; user: { id: string } };
    const token = userRes.token;
    const userId = userRes.user.id;
    const authHeader = { Authorization: `Bearer ${token}` };

    // 1. Restaurant search across ALL 6 cities + opening status
    await runCase("1. Restaurant search across all 6 cities (incl. open & closed counts)", async () => {
      const summary: string[] = [];
      for (const city of CITIES) {
        const allRes = (await (
          await fetch(`${baseUrl}/api/restaurants?city=${encodeURIComponent(city)}&include_closed=true&limit=50`, {
            headers: authHeader,
          })
        ).json()) as { total_found: number; restaurants: { city: string; is_open: boolean }[] };
        assert.equal(allRes.total_found, 20, `${city} expected 20 restaurants, got ${allRes.total_found}`);
        for (const r of allRes.restaurants) assert.equal(r.city, city);
        const closed = allRes.restaurants.filter((r) => !r.is_open).length;
        summary.push(`${city}:${allRes.total_found}(${closed} closed)`);
      }
      return summary.join(", ");
    });

    // 2. Restaurant search by name, cuisine, rating
    await runCase("2. Restaurant search by name, cuisine & min_rating", async () => {
      const byName = (await (
        await fetch(`${baseUrl}/api/restaurants?city=Bengaluru&query=Chaat%20Hub`, { headers: authHeader })
      ).json()) as { restaurants: { id: string; name: string }[] };
      assert.ok(byName.restaurants.some((r) => r.id === "R001"));

      const byFilter = (await (
        await fetch(`${baseUrl}/api/restaurants?city=Bengaluru&cuisine=South%20Indian&min_rating=4.5`, {
          headers: authHeader,
        })
      ).json()) as { restaurants: { cuisine: string; rating: number }[] };
      assert.ok(byFilter.restaurants.length > 0);
      for (const r of byFilter.restaurants) {
        assert.equal(r.cuisine, "South Indian");
        assert.ok(r.rating >= 4.5);
      }
      return `byName matched R001; cuisine+rating matched ${byFilter.restaurants.length}`;
    });

    // 3. Dish search across city (GET /api/dishes) with name, price, veg, jain, spice level
    await runCase("3. Dish search (GET /api/dishes): name, price, veg, Jain & spice filters", async () => {
      const dosa = (await (
        await fetch(`${baseUrl}/api/dishes?city=Bengaluru&query=Dosa&max_price=350`, { headers: authHeader })
      ).json()) as { dishes: { name: string; price: number }[] };
      assert.ok(dosa.dishes.length > 0);
      for (const d of dosa.dishes) {
        assert.match(d.name, /dosa/i);
        assert.ok(d.price <= 350);
      }

      const spicyVeg = (await (
        await fetch(`${baseUrl}/api/dishes?city=Bengaluru&veg_only=true&min_spice_level=3&max_spice_level=5`, {
          headers: authHeader,
        })
      ).json()) as { dishes: { veg_type: string; spice_level: number }[] };
      assert.ok(spicyVeg.dishes.length > 0);
      for (const d of spicyVeg.dishes) {
        assert.equal(d.veg_type, "veg");
        assert.ok(d.spice_level >= 3 && d.spice_level <= 5);
      }

      const jain = (await (
        await fetch(`${baseUrl}/api/dishes?city=Bengaluru&jain_only=true`, { headers: authHeader })
      ).json()) as { dishes: { veg_type: string; jain_friendly: boolean }[] };
      assert.ok(jain.dishes.length > 0);
      for (const d of jain.dishes) {
        assert.equal(d.veg_type, "veg");
        assert.equal(d.jain_friendly, true);
      }
      return `dosa<=${350}: ${dosa.dishes.length}, spicyVeg: ${spicyVeg.dishes.length}, jain: ${jain.dishes.length}`;
    });

    // 4. Menu veg_only / jain_only / available_only filters
    await runCase("4. Menu filters (veg_only, jain_only, available_only) on R001", async () => {
      const vegMenu = (await (
        await fetch(`${baseUrl}/api/restaurants/R001/menu?veg_only=true`, { headers: authHeader })
      ).json()) as { dishes: { veg_type: string }[] };
      assert.ok(vegMenu.dishes.length > 0 && vegMenu.dishes.every((d) => d.veg_type === "veg"));

      const jainMenu = (await (
        await fetch(`${baseUrl}/api/restaurants/R001/menu?jain_only=true`, { headers: authHeader })
      ).json()) as { dishes: { jain_friendly: boolean; veg_type: string }[] };
      assert.ok(
        jainMenu.dishes.length > 0 && jainMenu.dishes.every((d) => d.veg_type === "veg" && d.jain_friendly)
      );
      return `R001 veg=${vegMenu.dishes.length}, jain=${jainMenu.dishes.length}`;
    });

    // 5. Invalid restaurant and dish IDs
    await runCase("5. Invalid restaurant ID (R999) and dish ID (D9999) return 404", async () => {
      const rResp = await fetch(`${baseUrl}/api/restaurants/R999/menu`, { headers: authHeader });
      const dResp = await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeader },
        body: JSON.stringify({ dish_id: "D9999", quantity: 1 }),
      });
      assert.equal(rResp.status, 404);
      assert.equal(dResp.status, 404);
      return `R999=${rResp.status}, D9999=${dResp.status}`;
    });

    // 6. Closed restaurant & unavailable dish rejected
    await runCase("6. Closed restaurant (R013) & unavailable dish (is_available=0) rejected", async () => {
      const cDish = (await db.queryOne<{ id: string }>(
        "SELECT id FROM dishes WHERE restaurant_id='R013' LIMIT 1"
      ))!;
      const cResp = await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeader },
        body: JSON.stringify({ dish_id: cDish.id, quantity: 1 }),
      });
      assert.equal(cResp.status, 400);
      assert.equal(((await cResp.json()) as { code: string }).code, "RESTAURANT_CLOSED");

      await db.run("UPDATE dishes SET is_available=0 WHERE id='D0005'");
      try {
        const availMenu = (await (
          await fetch(`${baseUrl}/api/restaurants/R001/menu?available_only=true`, { headers: authHeader })
        ).json()) as { dishes: { id: string }[] };
        assert.equal(availMenu.dishes.some((d) => d.id === "D0005"), false);

        const uResp = await fetch(`${baseUrl}/api/cart/items`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...authHeader },
          body: JSON.stringify({ dish_id: "D0005", quantity: 1 }),
        });
        assert.equal(uResp.status, 400);
        assert.equal(((await uResp.json()) as { code: string }).code, "DISH_UNAVAILABLE");
      } finally {
        await db.run("UPDATE dishes SET is_available=1 WHERE id='D0005'");
      }
      return `R013=400(RESTAURANT_CLOSED), D0005=400(DISH_UNAVAILABLE) & excluded by available_only`;
    });

    // 7. Cart management + Order preview + Placement + History + Unique Order IDs + Track via REST & MCP
    await runCase("7. Cart -> Preview -> Place -> Unique Order IDs -> History -> Track (REST & MCP)", async () => {
      // Cart add/update/remove/view
      await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeader },
        body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
      });
      await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeader },
        body: JSON.stringify({ dish_id: "D0006", quantity: 1 }),
      });
      await fetch(`${baseUrl}/api/cart/items/D0001`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...authHeader },
        body: JSON.stringify({ quantity: 2 }),
      });
      await fetch(`${baseUrl}/api/cart/items/D0006`, { method: "DELETE", headers: authHeader });

      const cart = (await (await fetch(`${baseUrl}/api/cart`, { headers: authHeader })).json()) as {
        subtotal: number;
        tax: number;
        delivery_fee: number;
        total: number;
        item_count: number;
      };
      assert.equal(cart.item_count, 2);
      assert.equal(cart.subtotal, 686);
      assert.equal(cart.tax, 34.3);
      assert.equal(cart.delivery_fee, 0);
      assert.equal(cart.total, 720.3);

      // Preview & Place Order #1
      const prev1 = (await (
        await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers: authHeader })
      ).json()) as { confirmation_id: string };
      const ord1 = (await (
        await fetch(`${baseUrl}/api/orders`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...authHeader },
          body: JSON.stringify({ confirmation_id: prev1.confirmation_id }),
        })
      ).json()) as { id: string; status: string };
      assert.equal(ord1.status, "PLACED");

      // Place Order #2 via MCP to verify unique IDs & MCP parity
      const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: authHeader },
      });
      const mcp = new Client({ name: "task2-mcp", version: "1.0.0" });
      await mcp.connect(transport);
      await mcp.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 1 } });
      const prev2 = JSON.parse(
        ((await mcp.callTool({ name: "preview_order", arguments: {} })).content as { text: string }[])[0]!.text
      ) as { confirmation_id: string };
      const ord2 = JSON.parse(
        ((await mcp.callTool({ name: "place_order", arguments: { confirmation_id: prev2.confirmation_id } })).content as { text: string }[])[0]!.text
      ) as { id: string; status: string };
      const trk2 = JSON.parse(
        ((await mcp.callTool({ name: "track_order", arguments: { order_id: ord2.id } })).content as { text: string }[])[0]!.text
      ) as { id: string; status: string };
      await transport.close();

      assert.notEqual(ord1.id, ord2.id);
      assert.equal(trk2.status, "PLACED");

      const hist = (await (await fetch(`${baseUrl}/api/orders`, { headers: authHeader })).json()) as {
        orders: { id: string }[];
      };
      assert.equal(hist.orders.length, 2);

      const dbCount = Number(
        (await db.queryOne<{ c: number }>(
          "SELECT COUNT(*) AS c FROM orders WHERE user_id = ?",
          [userId]
        ))?.c ?? 0
      );
      assert.equal(dbCount, 2);

      return `cart=₹${cart.total}, orders=[${ord1.id}, ${ord2.id}], DB=${dbCount}, MCP tracked=${trk2.status}`;
    });
  } finally {
    stopAllOrderSimulations();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log("\n=== Task 2: Search & Ordering Verification Report ===\n");
  for (const r of results) {
    console.log(`[${r.status}] ${r.name}`);
    console.log(`       Actual: ${r.actual}`);
  }
  const failed = results.filter((r) => r.status === "FAIL").length;
  console.log(`\nSummary: ${results.length - failed}/${results.length} PASSED, ${failed} FAILED\n`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error("Task 2 test crashed:", err);
  process.exit(1);
});
