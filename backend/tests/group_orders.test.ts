import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/server";
import { getDb } from "../src/db";
import { stopAllOrderSimulations } from "../src/services/orderService";

async function runTests() {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;
  let passed = 0;

  async function test(name: string, fn: () => Promise<void>) {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  }

  console.log(`\nRunning Group Orders regression tests against ${baseUrl}\n`);

  try {
    const mint = async (diet: string, allergens: string[], city = "Bengaluru") => {
      const r = await fetch(`${baseUrl}/api/eval/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ diet, allergens, city, budget: 600 }),
      });
      assert.equal(r.status, 200);
      return (await r.json()) as { token: string; user: { id: string } };
    };

    const host = await mint("veg", ["peanut"]);
    const otherUser = await mint("veg", []);
    let groupCode = "";

    await test("1. Host creates group order locked to host diet & allergens", async () => {
      const r = await fetch(`${baseUrl}/api/group-orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${host.token}`,
        },
        body: JSON.stringify({ title: "Team Lunch" }),
      });
      assert.equal(r.status, 201);
      const group = (await r.json()) as {
        code: string;
        diet_lock: string;
        blocked_allergens: string[];
        status: string;
      };
      assert.ok(group.code.length >= 6);
      assert.equal(group.diet_lock, "veg");
      assert.deepEqual(group.blocked_allergens, ["peanut"]);
      assert.equal(group.status, "OPEN");
      groupCode = group.code;
    });

    await test("2. Invalid group code returns 404 on finalize", async () => {
      const r = await fetch(`${baseUrl}/api/group-orders/NOPE1234/finalize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${host.token}` },
      });
      assert.equal(r.status, 404);
    });

    await test("3. Empty group order cannot be finalized (400 EMPTY_GROUP_ORDER)", async () => {
      const r = await fetch(`${baseUrl}/api/group-orders/${groupCode}/finalize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${host.token}` },
      });
      assert.equal(r.status, 400);
      assert.equal(((await r.json()) as { code: string }).code, "EMPTY_GROUP_ORDER");
    });

    await test("4. Guest blocked from adding non-veg (D0002), allergen (D0010), and closed restaurant dish", async () => {
      const nonVeg = await fetch(`${baseUrl}/api/group-orders/${groupCode}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participant_name: "Sam", dish_id: "D0002", quantity: 1 }),
      });
      assert.equal(nonVeg.status, 400);
      assert.equal(((await nonVeg.json()) as { code: string }).code, "DIET_VIOLATION");

      const peanut = await fetch(`${baseUrl}/api/group-orders/${groupCode}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participant_name: "Sam", dish_id: "D0010", quantity: 1 }),
      });
      assert.equal(peanut.status, 400);
      assert.equal(((await peanut.json()) as { code: string }).code, "ALLERGEN_VIOLATION");

      const closedDish = getDb()
        .prepare("SELECT id FROM dishes WHERE restaurant_id = 'R013' LIMIT 1")
        .get() as { id: string };
      const closed = await fetch(`${baseUrl}/api/group-orders/${groupCode}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participant_name: "Sam", dish_id: closedDish.id, quantity: 1 }),
      });
      assert.equal(closed.status, 400);
      assert.equal(((await closed.json()) as { code: string }).code, "RESTAURANT_CLOSED");
    });

    await test("5. Guest adds safe veg peanut-free dish (D0001 x2) & non-host cannot finalize (403)", async () => {
      const add = await fetch(`${baseUrl}/api/group-orders/${groupCode}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participant_name: "Rohan", dish_id: "D0001", quantity: 2 }),
      });
      assert.equal(add.status, 201);

      const hijack = await fetch(`${baseUrl}/api/group-orders/${groupCode}/finalize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${otherUser.token}` },
      });
      assert.equal(hijack.status, 403);
    });

    await test("6. Concurrent double-finalize imports ONCE ([200, 409]) with zero duplicate items", async () => {
      const [r1, r2] = await Promise.all([
        fetch(`${baseUrl}/api/group-orders/${groupCode}/finalize`, {
          method: "POST",
          headers: { Authorization: `Bearer ${host.token}` },
        }),
        fetch(`${baseUrl}/api/group-orders/${groupCode}/finalize`, {
          method: "POST",
          headers: { Authorization: `Bearer ${host.token}` },
        }),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409]);

      const cart = (await (
        await fetch(`${baseUrl}/api/cart`, {
          headers: { Authorization: `Bearer ${host.token}` },
        })
      ).json()) as { item_count: number };
      assert.equal(cart.item_count, 2);
    });

    await test("7. Re-importing already IMPORTED group order is rejected (409 GROUP_ALREADY_IMPORTED)", async () => {
      const again = await fetch(`${baseUrl}/api/group-orders/${groupCode}/finalize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${host.token}` },
      });
      assert.equal(again.status, 409);
      assert.equal(((await again.json()) as { code: string }).code, "GROUP_ALREADY_IMPORTED");

      const cart = (await (
        await fetch(`${baseUrl}/api/cart`, {
          headers: { Authorization: `Bearer ${host.token}` },
        })
      ).json()) as { item_count: number };
      assert.equal(cart.item_count, 2);
    });

    await test("8. Adding items to already IMPORTED group order is rejected (400)", async () => {
      const addAfter = await fetch(`${baseUrl}/api/group-orders/${groupCode}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participant_name: "Late", dish_id: "D0005", quantity: 1 }),
      });
      assert.equal(addAfter.status, 400);
    });

    await test("9. Restaurant closing after item added blocks finalize atomically & keeps status OPEN", async () => {
      const g2Res = await fetch(`${baseUrl}/api/group-orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${otherUser.token}`,
        },
        body: JSON.stringify({ title: "Close Test" }),
      });
      const g2 = (await g2Res.json()) as { code: string };
      await fetch(`${baseUrl}/api/group-orders/${g2.code}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participant_name: "Guest", dish_id: "D0001", quantity: 1 }),
      });

      const db = getDb();
      db.prepare("UPDATE restaurants SET is_open = 0 WHERE id = 'R001'").run();
      try {
        const fin = await fetch(`${baseUrl}/api/group-orders/${g2.code}/finalize`, {
          method: "POST",
          headers: { Authorization: `Bearer ${otherUser.token}` },
        });
        assert.equal(fin.status, 400);
        assert.equal(((await fin.json()) as { code: string }).code, "RESTAURANT_CLOSED");
        const statusRow = db
          .prepare("SELECT status FROM group_orders WHERE code = ?")
          .get(g2.code) as { status: string };
        assert.equal(statusRow.status, "OPEN");
      } finally {
        db.prepare("UPDATE restaurants SET is_open = 1 WHERE id = 'R001'").run();
      }
    });

    await test("10. Partial import failure (>50 qty cap on item 2) rolls back item 1, preserves pre-existing cart, stays OPEN, and retry succeeds", async () => {
      const u = await mint("veg", ["peanut"]);
      const db = getDb();

      // Host pre-existing cart: D0005 x 35, D0006 x 1 (must be completely preserved on failure!)
      await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
        body: JSON.stringify({ dish_id: "D0005", quantity: 35 }),
      });
      await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
        body: JSON.stringify({ dish_id: "D0006", quantity: 1 }),
      });

      const gRes = await fetch(`${baseUrl}/api/group-orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
        body: JSON.stringify({ title: "Qty Cap Rollback Test" }),
      });
      const g = (await gRes.json()) as { code: string };

      // Item 1: D0001 x 2 (valid)
      await fetch(`${baseUrl}/api/group-orders/${g.code}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participant_name: "A", dish_id: "D0001", quantity: 2 }),
      });
      // Item 2: D0005 x 20 (35 + 20 = 55 > 50 cap -> FAILS MIDWAY!)
      await fetch(`${baseUrl}/api/group-orders/${g.code}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participant_name: "B", dish_id: "D0005", quantity: 20 }),
      });

      const failRes = await fetch(`${baseUrl}/api/group-orders/${g.code}/finalize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${u.token}` },
      });
      assert.equal(failRes.status, 400);

      // Verify FULL rollback: D0001 must NOT be in host cart, D0005 stays 35, D0006 stays 1!
      const cartAfterFail = (await (
        await fetch(`${baseUrl}/api/cart`, {
          headers: { Authorization: `Bearer ${u.token}` },
        })
      ).json()) as { items: { dish_id: string; quantity: number }[]; item_count: number };
      assert.equal(cartAfterFail.items.some((i) => i.dish_id === "D0001"), false, "Item 1 (D0001) MUST be rolled back!");
      assert.equal(cartAfterFail.items.find((i) => i.dish_id === "D0005")?.quantity, 35, "Pre-existing D0005 must remain 35");
      assert.equal(cartAfterFail.items.find((i) => i.dish_id === "D0006")?.quantity, 1, "Pre-existing D0006 must remain 1");
      assert.equal(cartAfterFail.item_count, 36);

      const statusAfterFail = db
        .prepare("SELECT status FROM group_orders WHERE code = ?")
        .get(g.code) as { status: string };
      assert.equal(statusAfterFail.status, "OPEN", "Failed import must leave status OPEN for retry");

      // Lower pre-existing D0005 to 10 so retry succeeds cleanly (10 + 20 = 30 <= 50)
      await fetch(`${baseUrl}/api/cart/items/D0005`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
        body: JSON.stringify({ quantity: 10 }),
      });

      const retryRes = await fetch(`${baseUrl}/api/group-orders/${g.code}/finalize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${u.token}` },
      });
      assert.equal(retryRes.status, 200);
      const retryData = (await retryRes.json()) as { group: { status: string }; added_count: number };
      assert.equal(retryData.group.status, "IMPORTED");
      assert.equal(retryData.added_count, 22);

      const cartAfterRetry = (await (
        await fetch(`${baseUrl}/api/cart`, {
          headers: { Authorization: `Bearer ${u.token}` },
        })
      ).json()) as { items: { dish_id: string; quantity: number }[]; item_count: number };
      assert.equal(cartAfterRetry.items.find((i) => i.dish_id === "D0001")?.quantity, 2);
      assert.equal(cartAfterRetry.items.find((i) => i.dish_id === "D0005")?.quantity, 30);
      assert.equal(cartAfterRetry.items.find((i) => i.dish_id === "D0006")?.quantity, 1);
      assert.equal(cartAfterRetry.item_count, 33);
    });

    await test("11. Mid-loop SQLite failure rolls back item 1, preserves pre-existing cart, stays OPEN, and retry succeeds", async () => {
      const u = await mint("veg", ["peanut"]);
      const db = getDb();

      // Pre-existing host item
      await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
        body: JSON.stringify({ dish_id: "D0006", quantity: 2 }),
      });

      const gRes = await fetch(`${baseUrl}/api/group-orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
        body: JSON.stringify({ title: "DB Trigger Rollback Test" }),
      });
      const g = (await gRes.json()) as { code: string };

      await fetch(`${baseUrl}/api/group-orders/${g.code}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participant_name: "A", dish_id: "D0001", quantity: 1 }),
      });
      await fetch(`${baseUrl}/api/group-orders/${g.code}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participant_name: "B", dish_id: "D0005", quantity: 3 }),
      });

      // Simulate unexpected DB failure strictly when inserting item #2 (D0005)
      db.exec(`
        CREATE TEMP TRIGGER fail_d0005_insert
        BEFORE INSERT ON cart_items
        WHEN NEW.user_id = '${u.user.id}' AND NEW.dish_id = 'D0005'
        BEGIN
          SELECT RAISE(ABORT, 'Simulated mid-import DB failure');
        END;
      `);

      try {
        const failRes = await fetch(`${baseUrl}/api/group-orders/${g.code}/finalize`, {
          method: "POST",
          headers: { Authorization: `Bearer ${u.token}` },
        });
        assert.equal(failRes.status, 500);

        // Item 1 (D0001) MUST have been rolled back; pre-existing D0006 stays qty 2!
        const cartAfterFail = (await (
          await fetch(`${baseUrl}/api/cart`, {
            headers: { Authorization: `Bearer ${u.token}` },
          })
        ).json()) as { items: { dish_id: string; quantity: number }[]; item_count: number };
        assert.equal(cartAfterFail.items.some((i) => i.dish_id === "D0001"), false);
        assert.equal(cartAfterFail.items.some((i) => i.dish_id === "D0005"), false);
        assert.equal(cartAfterFail.items.find((i) => i.dish_id === "D0006")?.quantity, 2);
        assert.equal(cartAfterFail.item_count, 2);

        const statusRow = db
          .prepare("SELECT status FROM group_orders WHERE code = ?")
          .get(g.code) as { status: string };
        assert.equal(statusRow.status, "OPEN");
      } finally {
        db.exec("DROP TRIGGER IF EXISTS fail_d0005_insert;");
      }

      // Retry after DB recovers -> succeeds cleanly!
      const retryRes = await fetch(`${baseUrl}/api/group-orders/${g.code}/finalize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${u.token}` },
      });
      assert.equal(retryRes.status, 200);
      const cartAfterRetry = (await (
        await fetch(`${baseUrl}/api/cart`, {
          headers: { Authorization: `Bearer ${u.token}` },
        })
      ).json()) as { items: { dish_id: string; quantity: number }[]; item_count: number };
      assert.equal(cartAfterRetry.items.find((i) => i.dish_id === "D0001")?.quantity, 1);
      assert.equal(cartAfterRetry.items.find((i) => i.dish_id === "D0005")?.quantity, 3);
      assert.equal(cartAfterRetry.items.find((i) => i.dish_id === "D0006")?.quantity, 2);
      assert.equal(cartAfterRetry.item_count, 6);
    });

    await test("12. Status IMPORTING returns 409 GROUP_IMPORT_IN_PROGRESS without modifying host cart", async () => {
      const u = await mint("veg", ["peanut"]);
      const db = getDb();

      const gRes = await fetch(`${baseUrl}/api/group-orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
        body: JSON.stringify({ title: "Stuck Importing Test" }),
      });
      const g = (await gRes.json()) as { code: string };
      await fetch(`${baseUrl}/api/group-orders/${g.code}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participant_name: "A", dish_id: "D0001", quantity: 1 }),
      });

      db.prepare("UPDATE group_orders SET status = 'IMPORTING' WHERE code = ?").run(g.code);

      const res = await fetch(`${baseUrl}/api/group-orders/${g.code}/finalize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${u.token}` },
      });
      assert.equal(res.status, 409);
      assert.equal(((await res.json()) as { code: string }).code, "GROUP_IMPORT_IN_PROGRESS");

      const cart = (await (
        await fetch(`${baseUrl}/api/cart`, {
          headers: { Authorization: `Bearer ${u.token}` },
        })
      ).json()) as { item_count: number };
      assert.equal(cart.item_count, 0);
    });

    await test("13. Duplicate rows in group order summing >50 roll back completely & leave status OPEN", async () => {
      const u = await mint("veg", ["peanut"]);
      const db = getDb();

      const gRes = await fetch(`${baseUrl}/api/group-orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
        body: JSON.stringify({ title: "Dup Rows >50 Test" }),
      });
      const g = (await gRes.json()) as { code: string };

      // 3 rows of D0001 x 20 = 60 > 50 cap (each row individually passes <=20 limit)
      for (const name of ["P1", "P2", "P3"]) {
        await fetch(`${baseUrl}/api/group-orders/${g.code}/items`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ participant_name: name, dish_id: "D0001", quantity: 20 }),
        });
      }

      const failRes = await fetch(`${baseUrl}/api/group-orders/${g.code}/finalize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${u.token}` },
      });
      assert.equal(failRes.status, 400);

      const cart = (await (
        await fetch(`${baseUrl}/api/cart`, {
          headers: { Authorization: `Bearer ${u.token}` },
        })
      ).json()) as { item_count: number };
      assert.equal(cart.item_count, 0, "First two 20x rows MUST be rolled back!");

      const statusRow = db
        .prepare("SELECT status FROM group_orders WHERE code = ?")
        .get(g.code) as { status: string };
      assert.equal(statusRow.status, "OPEN");
    });

    await test("14. Genie chat group-order prompt invokes ONLY create_group_order (no cart/menu/preview)", async () => {
      const host = await mint("veg", ["peanut"], "Mumbai");
      const chatRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${host.token}`,
        },
        body: JSON.stringify({
          stream: false,
          message:
            "Start a group order for my office lunch in Bengaluru. Create a group order and share an invitation link so my colleagues can join and add their food items.",
        }),
      });
      assert.equal(chatRes.status, 200);
      const data = (await chatRes.json()) as {
        reply: string;
        toolTraces: { tool: string }[];
        cart: { item_count: number };
        preview: unknown;
        groupOrder: {
          code: string;
          title: string;
          city: string;
          diet_lock: string;
          blocked_allergens: string[];
          status: string;
          share_path: string;
        } | null;
      };
      assert.deepEqual(
        data.toolTraces.map((t) => t.tool),
        ["create_group_order"],
        `Expected ONLY create_group_order, got: ${JSON.stringify(data.toolTraces.map((t) => t.tool))}`
      );
      assert.ok(data.groupOrder, "groupOrder payload should be returned");
      assert.equal(data.groupOrder.title, "Office Lunch");
      assert.equal(data.groupOrder.city, "Bengaluru");
      assert.equal(data.groupOrder.diet_lock, "veg");
      assert.deepEqual(data.groupOrder.blocked_allergens, ["peanut"]);
      assert.equal(data.groupOrder.status, "OPEN");
      assert.equal(data.groupOrder.share_path, `/group/${data.groupOrder.code}`);
      assert.equal(data.cart.item_count, 0, "Host cart must stay empty when creating group order");
      assert.equal(data.preview, null, "Must not create an order preview for group order creation");
      assert.ok(data.reply.includes(data.groupOrder.code));
      assert.ok(data.reply.includes(`/group/${data.groupOrder.code}`));

      // Confirm SSE stream also emits group_order event
      const sseRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Authorization: `Bearer ${host.token}`,
        },
        body: JSON.stringify({
          stream: true,
          message: "Create a team lunch group order in Pune",
        }),
      });
      assert.equal(sseRes.status, 200);
      const sseText = await sseRes.text();
      assert.ok(sseText.includes("event: group_order"), "SSE should emit group_order event");
      assert.ok(sseText.includes('"city":"Pune"'), "SSE group_order should use parsed city Pune");
    });

    await test("15. Bulk individual order ('order 10 paneer biryanis for the office') does NOT trigger group order", async () => {
      const u = await mint("veg", [], "Pune");
      const chatRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${u.token}`,
        },
        body: JSON.stringify({
          stream: false,
          message: "order 10 paneer biryanis for the office",
        }),
      });
      assert.equal(chatRes.status, 200);
      const data = (await chatRes.json()) as {
        toolTraces: { tool: string }[];
        groupOrder: unknown;
      };
      assert.equal(
        data.toolTraces.some((t) => t.tool === "create_group_order"),
        false,
        "Bulk individual order must NOT call create_group_order"
      );
      assert.equal(data.groupOrder ?? null, null);
    });

    await test("16. MCP Streamable HTTP tools/call create_group_order works & isolates host cart", async () => {
      const host = await mint("jain", ["dairy"], "Bengaluru");
      const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${host.token}` } },
      });
      const client = new Client({ name: "group-mcp-test", version: "1.0.0" });
      await client.connect(transport);
      try {
        const listed = await client.listTools();
        assert.ok(
          listed.tools.some((t) => t.name === "create_group_order"),
          "create_group_order must be exposed in MCP tools/list"
        );

        const res = await client.callTool({
          name: "create_group_order",
          arguments: { title: "MCP Office Lunch", city: "Hyderabad" },
        });
        assert.equal(Boolean(res.isError), false);
        const grp = JSON.parse((res.content as { text: string }[])[0]!.text) as {
          code: string;
          title: string;
          city: string;
          diet_lock: string;
          blocked_allergens: string[];
          share_path: string;
          status: string;
        };
        assert.equal(grp.title, "MCP Office Lunch");
        assert.equal(grp.city, "Hyderabad");
        assert.equal(grp.diet_lock, "jain");
        assert.deepEqual(grp.blocked_allergens, ["dairy"]);
        assert.equal(grp.status, "OPEN");
        assert.equal(grp.share_path, `/group/${grp.code}`);

        const cartRes = await client.callTool({ name: "view_cart", arguments: {} });
        const cart = JSON.parse((cartRes.content as { text: string }[])[0]!.text) as {
          item_count: number;
        };
        assert.equal(cart.item_count, 0);
      } finally {
        await transport.close();
      }
    });

    console.log(`\nAll ${passed} group order tests PASSED!\n`);
  } finally {
    stopAllOrderSimulations();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error("Group order test failed:", err);
  process.exit(1);
});
