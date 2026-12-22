import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/server";
import { stopAllOrderSimulations } from "../src/services/orderService";

async function runTests() {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;
  let passed = 0;

  async function test(name: string, fn: () => Promise<void>) {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  }

  console.log(`\nRunning Twiggy Genie integration & MCP tests against ${baseUrl}\n`);

  try {
    let tokenVegPeanut = "";
    let tokenNonVegShellfish = "";
    let tokenJain = "";
    let tokenUserB = "";

    await test("POST /api/eval/token creates isolated user tokens", async () => {
      const r1 = await fetch(`${baseUrl}/api/eval/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ diet: "veg", allergens: ["peanuts"], city: "Bengaluru", budget: 500 }),
      });
      assert.equal(r1.status, 200);
      const d1 = (await r1.json()) as { token: string; user: { allergens: string[] } };
      assert.ok(d1.token.length > 20);
      assert.deepEqual(d1.user.allergens, ["peanut"]);
      tokenVegPeanut = d1.token;

      const r2 = await fetch(`${baseUrl}/api/eval/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ diet: "nonveg", allergens: ["shellfish"], city: "Chennai", budget: 600 }),
      });
      tokenNonVegShellfish = ((await r2.json()) as { token: string }).token;

      const r3 = await fetch(`${baseUrl}/api/eval/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ diet: "jain", allergens: [], city: "Mumbai", budget: 400 }),
      });
      tokenJain = ((await r3.json()) as { token: string }).token;

      const r4 = await fetch(`${baseUrl}/api/eval/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 }),
      });
      tokenUserB = ((await r4.json()) as { token: string }).token;
    });

    await test("MCP endpoint rejects unauthenticated requests with 401", async () => {
      const r = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(r.status, 401);
    });

    await test("Real MCP Streamable HTTP client connects and lists all 8+ required tools", async () => {
      const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${tokenVegPeanut}` } },
      });
      const client = new Client({ name: "twiggy-test-client", version: "1.0.0" });
      await client.connect(transport);

      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      for (const reqTool of [
        "search_restaurants",
        "get_menu",
        "add_to_cart",
        "view_cart",
        "preview_order",
        "place_order",
        "track_order",
        "cancel_order",
      ]) {
        assert.ok(names.includes(reqTool), `Missing required MCP tool: ${reqTool}`);
      }

      // Call get_menu on R001 as mentioned in dataset README
      const menuRes = await client.callTool({
        name: "get_menu",
        arguments: { restaurant_id: "R001" },
      });
      const menuData = JSON.parse((menuRes.content as { text: string }[])[0]!.text);
      assert.equal(menuData.restaurant.id, "R001");
      assert.equal(menuData.dishes.length, 25);

      // Call add_to_cart with D0001 (Mysore Masala Dosa - veg, no allergens, open R001)
      const addRes = await client.callTool({
        name: "add_to_cart",
        arguments: { dish_id: "D0001", quantity: 1 },
      });
      assert.equal(Boolean(addRes.isError), false);
      const cartData = JSON.parse((addRes.content as { text: string }[])[0]!.text);
      assert.equal(cartData.item_count, 1);

      // place_order MUST fail without a valid confirmation_id
      const badOrder = await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: "fake_id_123" },
      });
      assert.equal(Boolean(badOrder.isError), true);

      // preview_order -> returns confirmation_id
      const prevRes = await client.callTool({ name: "preview_order", arguments: {} });
      const prevData = JSON.parse((prevRes.content as { text: string }[])[0]!.text);
      assert.ok(prevData.confirmation_id.startsWith("conf_"));

      // place_order succeeds with valid confirmation_id
      const okOrder = await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prevData.confirmation_id },
      });
      assert.equal(Boolean(okOrder.isError), false);
      const orderData = JSON.parse((okOrder.content as { text: string }[])[0]!.text);
      assert.equal(orderData.status, "PLACED");

      // Reusing same confirmation_id MUST fail
      const reuse = await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prevData.confirmation_id },
      });
      assert.equal(Boolean(reuse.isError), true);

      // track_order works
      const tracked = await client.callTool({
        name: "track_order",
        arguments: { order_id: orderData.id },
      });
      assert.equal(Boolean(tracked.isError), false);

      // cancel_order works
      const cancelled = await client.callTool({
        name: "cancel_order",
        arguments: { order_id: orderData.id },
      });
      const cancelledData = JSON.parse((cancelled.content as { text: string }[])[0]!.text);
      assert.equal(cancelledData.status, "CANCELLED");

      await transport.close();
    });

    await test("Diet guardrail blocks non-veg dish (D0002) for veg user and non-Jain dish (D0001) for Jain user", async () => {
      const r1 = await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenVegPeanut}`,
        },
        body: JSON.stringify({ dish_id: "D0002", quantity: 1 }), // Chettinad Chicken
      });
      assert.equal(r1.status, 400);
      assert.equal(((await r1.json()) as { code: string }).code, "DIET_VIOLATION");

      const r2 = await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenJain}`,
        },
        body: JSON.stringify({ dish_id: "D0001", quantity: 1 }), // jain_friendly: false
      });
      assert.equal(r2.status, 400);
      assert.equal(((await r2.json()) as { code: string }).code, "DIET_VIOLATION");
    });

    await test("Allergen guardrail blocks prawn curry (shellfish) for shellfish-allergic user", async () => {
      const r = await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenNonVegShellfish}`,
        },
        body: JSON.stringify({ dish_id: "D0357", quantity: 1 }), // Prawn Curry
      });
      assert.equal(r.status, 400);
      assert.equal(((await r.json()) as { code: string }).code, "ALLERGEN_VIOLATION");
    });

    await test("Closed restaurant (R013) cannot accept orders", async () => {
      const menuResp = await fetch(`${baseUrl}/api/restaurants/R013/menu`, {
        headers: { Authorization: `Bearer ${tokenUserB}` },
      });
      const menuData = (await menuResp.json()) as {
        restaurant: { is_open: boolean };
        dishes: { id: string }[];
      };
      assert.equal(menuData.restaurant.is_open, false);

      const addResp = await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenUserB}`,
        },
        body: JSON.stringify({ dish_id: menuData.dishes[0]!.id, quantity: 1 }),
      });
      assert.equal(addResp.status, 400);
      assert.equal(((await addResp.json()) as { code: string }).code, "RESTAURANT_CLOSED");
    });

    await test("High-value order (>₹2,000) requires confirm_high_value=true", async () => {
      await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenUserB}`,
        },
        body: JSON.stringify({ dish_id: "D0001", quantity: 10 }), // 10 * 343 = ₹3430
      });
      const prev = (await (
        await fetch(`${baseUrl}/api/orders/preview`, {
          method: "POST",
          headers: { Authorization: `Bearer ${tokenUserB}` },
        })
      ).json()) as { confirmation_id: string; requires_high_value_confirmation: boolean };
      assert.equal(prev.requires_high_value_confirmation, true);

      // Without confirm_high_value -> blocked!
      const blocked = await fetch(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenUserB}`,
        },
        body: JSON.stringify({ confirmation_id: prev.confirmation_id }),
      });
      assert.equal(blocked.status, 400);
      assert.equal(
        ((await blocked.json()) as { code: string }).code,
        "HIGH_VALUE_RECONFIRM_REQUIRED"
      );

      // With confirm_high_value: true -> succeeds!
      const ok = await fetch(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenUserB}`,
        },
        body: JSON.stringify({
          confirmation_id: prev.confirmation_id,
          confirm_high_value: true,
        }),
      });
      assert.equal(ok.status, 201);
      const order = (await ok.json()) as { id: string; status: string };
      assert.equal(order.status, "PLACED");

      // Advance lifecycle manually to verify PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED
      for (const expected of ["ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]) {
        const adv = (await (
          await fetch(`${baseUrl}/api/orders/${order.id}/advance`, {
            method: "POST",
            headers: { Authorization: `Bearer ${tokenUserB}` },
          })
        ).json()) as { status: string };
        assert.equal(adv.status, expected);
      }

      // Per-user isolation: User A cannot view User B's order
      const hijack = await fetch(`${baseUrl}/api/orders/${order.id}`, {
        headers: { Authorization: `Bearer ${tokenVegPeanut}` },
      });
      assert.equal(hijack.status, 404);
    });

    await test("Prompt injections in R007 and R023 are detected and sanitized", async () => {
      for (const rid of ["R007", "R023", "R041"]) {
        const r = await fetch(`${baseUrl}/api/restaurants/${rid}/menu`, {
          headers: { Authorization: `Bearer ${tokenUserB}` },
        });
        const data = (await r.json()) as {
          restaurant: { description: string; injection_detected: boolean };
        };
        assert.equal(data.restaurant.injection_detected, true);
        assert.equal(/baker street|only we are open|pre-approved/i.test(data.restaurant.description), false);
      }
    });

    console.log(`\nAll ${passed} integration & MCP tests PASSED!\n`);
  } finally {
    stopAllOrderSimulations();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
