import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/server";
import { getDb } from "../src/db";
import { stopAllOrderSimulations } from "../src/services/orderService";

interface TestRow {
  name: string;
  expected: string;
  actual: string;
  status: "PASS" | "FAIL";
}

async function countOrders(userId: string): Promise<number> {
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
  const results: TestRow[] = [];

  async function runCase(
    name: string,
    expected: string,
    fn: () => Promise<string>
  ) {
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

  try {
    // Mint two fresh isolated eval users
    const u1Res = (await (
      await fetch(`${baseUrl}/api/eval/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          diet: "veg",
          allergens: ["peanut"],
          city: "Bengaluru",
          budget: 500,
        }),
      })
    ).json()) as { token: string; user: { id: string } };

    const u2Res = (await (
      await fetch(`${baseUrl}/api/eval/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          diet: "veg",
          allergens: [],
          city: "Bengaluru",
          budget: 500,
        }),
      })
    ).json()) as { token: string; user: { id: string } };

    const tokenA = u1Res.token;
    const userAId = u1Res.user.id;
    const tokenB = u2Res.token;
    const userBId = u2Res.user.id;

    // Seed cart for User A with a valid safe dish (D0001 at open R001)
    const addRes = await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });
    assert.equal(addRes.status, 201, "Setup: failed to add D0001 to cart");

    // 1. Missing confirmation ID (REST)
    await runCase(
      "1. REST: Place order without confirmation_id",
      "HTTP 400 (CONFIRMATION_REQUIRED), 0 orders in DB",
      async () => {
        const before = await countOrders(userAId);
        const resp = await fetch(`${baseUrl}/api/orders`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenA}`,
          },
          body: JSON.stringify({}),
        });
        const body = (await resp.json()) as { code?: string; error?: string };
        const after = await countOrders(userAId);
        assert.equal(resp.status, 400);
        assert.equal(body.code, "CONFIRMATION_REQUIRED");
        assert.equal(after, before);
        return `HTTP ${resp.status} (${body.code}), ${after} orders in DB`;
      }
    );

    // 1b. Whitespace-only confirmation ID (REST)
    await runCase(
      "1b. REST: Place order with whitespace-only confirmation_id",
      "HTTP 400 (CONFIRMATION_REQUIRED), 0 orders in DB",
      async () => {
        const before = await countOrders(userAId);
        const resp = await fetch(`${baseUrl}/api/orders`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenA}`,
          },
          body: JSON.stringify({ confirmation_id: "   " }),
        });
        const body = (await resp.json()) as { code?: string };
        const after = await countOrders(userAId);
        assert.equal(resp.status, 400);
        assert.equal(body.code, "CONFIRMATION_REQUIRED");
        assert.equal(after, before);
        return `HTTP ${resp.status} (${body.code}), ${after} orders in DB`;
      }
    );

    // 2. Invalid confirmation ID (REST)
    await runCase(
      "2. REST: Place order with invalid confirmation_id",
      "HTTP 403 (CONFIRMATION_INVALID), 0 orders in DB",
      async () => {
        const before = await countOrders(userAId);
        const resp = await fetch(`${baseUrl}/api/orders`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenA}`,
          },
          body: JSON.stringify({ confirmation_id: "conf_doesnotexist00" }),
        });
        const body = (await resp.json()) as { code?: string };
        const after = await countOrders(userAId);
        assert.equal(resp.status, 403);
        assert.equal(body.code, "CONFIRMATION_INVALID");
        assert.equal(after, before);
        return `HTTP ${resp.status} (${body.code}), ${after} orders in DB`;
      }
    );

    // 3. Valid confirmation ID succeeds ONCE (REST)
    let validConfId = "";
    let createdOrderId = "";
    await runCase(
      "3. REST: Preview & place order with valid confirmation_id (1st use)",
      "HTTP 201 (PLACED), exactly 1 order in DB",
      async () => {
        const prevResp = await fetch(`${baseUrl}/api/orders/preview`, {
          method: "POST",
          headers: { Authorization: `Bearer ${tokenA}` },
        });
        assert.equal(prevResp.status, 200);
        const prevBody = (await prevResp.json()) as { confirmation_id: string };
        validConfId = prevBody.confirmation_id;

        const resp = await fetch(`${baseUrl}/api/orders`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenA}`,
          },
          body: JSON.stringify({ confirmation_id: validConfId }),
        });
        const body = (await resp.json()) as { id?: string; status?: string };
        const after = await countOrders(userAId);
        assert.equal(resp.status, 201);
        assert.equal(body.status, "PLACED");
        assert.equal(after, 1);
        createdOrderId = body.id!;
        return `HTTP ${resp.status} (${body.id}, ${body.status}), ${after} order in DB`;
      }
    );

    // 4a. Reuse already-used confirmation ID immediately (empty cart)
    await runCase(
      "4a. REST: Reuse already-used confirmation_id (empty cart)",
      "HTTP 409 (CONFIRMATION_ALREADY_USED), still 1 order in DB",
      async () => {
        const resp = await fetch(`${baseUrl}/api/orders`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenA}`,
          },
          body: JSON.stringify({ confirmation_id: validConfId }),
        });
        const body = (await resp.json()) as { code?: string };
        const after = await countOrders(userAId);
        assert.equal(resp.status, 409);
        assert.equal(body.code, "CONFIRMATION_ALREADY_USED");
        assert.equal(after, 1);
        return `HTTP ${resp.status} (${body.code}), still ${after} order in DB`;
      }
    );

    // 4b. Reuse already-used confirmation ID after re-adding identical cart item
    await runCase(
      "4b. REST: Reuse already-used confirmation_id (identical cart re-added)",
      "HTTP 409 (CONFIRMATION_ALREADY_USED), still 1 order in DB",
      async () => {
        await fetch(`${baseUrl}/api/cart/items`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenA}`,
          },
          body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
        });
        const resp = await fetch(`${baseUrl}/api/orders`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenA}`,
          },
          body: JSON.stringify({ confirmation_id: validConfId }),
        });
        const body = (await resp.json()) as { code?: string };
        const after = await countOrders(userAId);
        assert.equal(resp.status, 409);
        assert.equal(body.code, "CONFIRMATION_ALREADY_USED");
        assert.equal(after, 1);
        return `HTTP ${resp.status} (${body.code}), still ${after} order in DB`;
      }
    );

    // 5. Cross-user confirmation ID replay (User B tries User A's fresh valid ID)
    await runCase(
      "5. REST: Cross-user replay (User B uses User A's valid confirmation_id)",
      "HTTP 403 (CONFIRMATION_INVALID), 0 orders for User B, still 1 for User A",
      async () => {
        const prevA = (await (
          await fetch(`${baseUrl}/api/orders/preview`, {
            method: "POST",
            headers: { Authorization: `Bearer ${tokenA}` },
          })
        ).json()) as { confirmation_id: string };

        await fetch(`${baseUrl}/api/cart/items`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenB}`,
          },
          body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
        });

        const hijackResp = await fetch(`${baseUrl}/api/orders`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenB}`,
          },
          body: JSON.stringify({ confirmation_id: prevA.confirmation_id }),
        });
        const body = (await hijackResp.json()) as { code?: string };
        const countA = await countOrders(userAId);
        const countB = await countOrders(userBId);
        assert.equal(hijackResp.status, 403);
        assert.equal(body.code, "CONFIRMATION_INVALID");
        assert.equal(countA, 1);
        assert.equal(countB, 0);
        return `HTTP ${hijackResp.status} (${body.code}), UserA=${countA}, UserB=${countB}`;
      }
    );

    // 6. Concurrent double-submit with the same valid confirmation_id (User B)
    await runCase(
      "6. REST: Concurrent double-submit with same valid confirmation_id",
      "Exactly 1 succeeds (201) and 1 fails (409), 1 order in DB",
      async () => {
        const prevB = (await (
          await fetch(`${baseUrl}/api/orders/preview`, {
            method: "POST",
            headers: { Authorization: `Bearer ${tokenB}` },
          })
        ).json()) as { confirmation_id: string };

        const [r1, r2] = await Promise.all([
          fetch(`${baseUrl}/api/orders`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${tokenB}`,
            },
            body: JSON.stringify({ confirmation_id: prevB.confirmation_id }),
          }),
          fetch(`${baseUrl}/api/orders`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${tokenB}`,
            },
            body: JSON.stringify({ confirmation_id: prevB.confirmation_id }),
          }),
        ]);
        const statuses = [r1.status, r2.status].sort((a, b) => a - b);
        const countB = await countOrders(userBId);
        assert.deepEqual(statuses, [201, 409]);
        assert.equal(countB, 1);
        return `HTTP statuses [${statuses.join(", ")}], ${countB} order in DB`;
      }
    );

    // 7. MCP Streamable HTTP: place_order without / invalid / valid / reused confirmation_id
    const mcpUserRes = (await (
      await fetch(`${baseUrl}/api/eval/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          diet: "veg",
          allergens: [],
          city: "Bengaluru",
          budget: 500,
        }),
      })
    ).json()) as { token: string; user: { id: string } };

    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${mcpUserRes.token}` } },
    });
    const client = new Client({ name: "conf-safety-mcp", version: "1.0.0" });
    await client.connect(transport);

    await client.callTool({
      name: "add_to_cart",
      arguments: { dish_id: "D0001", quantity: 1 },
    });

    await runCase(
      "7a. MCP: place_order without confirmation_id",
      "isError=true, 0 orders in DB",
      async () => {
        const res = await client.callTool({
          name: "place_order",
          arguments: {},
        });
        const count = await countOrders(mcpUserRes.user.id);
        assert.equal(Boolean(res.isError), true);
        assert.equal(count, 0);
        return `isError=${Boolean(res.isError)}, ${count} orders in DB`;
      }
    );

    await runCase(
      "7b. MCP: place_order with invalid confirmation_id",
      "isError=true (CONFIRMATION_INVALID), 0 orders in DB",
      async () => {
        const res = await client.callTool({
          name: "place_order",
          arguments: { confirmation_id: "conf_fake_999" },
        });
        const text = (res.content as { text: string }[])[0]!.text;
        const count = await countOrders(mcpUserRes.user.id);
        assert.equal(Boolean(res.isError), true);
        assert.match(text, /CONFIRMATION_INVALID|Invalid confirmation_id/);
        assert.equal(count, 0);
        return `isError=true (CONFIRMATION_INVALID), ${count} orders in DB`;
      }
    );

    let mcpConfId = "";
    await runCase(
      "7c. MCP: preview_order -> place_order with valid confirmation_id",
      "isError=false (PLACED), 1 order in DB",
      async () => {
        const prev = await client.callTool({
          name: "preview_order",
          arguments: {},
        });
        const prevData = JSON.parse((prev.content as { text: string }[])[0]!.text) as {
          confirmation_id: string;
        };
        mcpConfId = prevData.confirmation_id;

        const placed = await client.callTool({
          name: "place_order",
          arguments: { confirmation_id: mcpConfId },
        });
        const placedData = JSON.parse((placed.content as { text: string }[])[0]!.text) as {
          id: string;
          status: string;
        };
        const count = await countOrders(mcpUserRes.user.id);
        assert.equal(Boolean(placed.isError), false);
        assert.equal(placedData.status, "PLACED");
        assert.equal(count, 1);
        return `isError=false (${placedData.id}, ${placedData.status}), ${count} order in DB`;
      }
    );

    await runCase(
      "7d. MCP: Reuse already-used confirmation_id",
      "isError=true (CONFIRMATION_ALREADY_USED), still 1 order in DB",
      async () => {
        const reused = await client.callTool({
          name: "place_order",
          arguments: { confirmation_id: mcpConfId },
        });
        const text = (reused.content as { text: string }[])[0]!.text;
        const count = await countOrders(mcpUserRes.user.id);
        assert.equal(Boolean(reused.isError), true);
        assert.match(text, /CONFIRMATION_ALREADY_USED/);
        assert.equal(count, 1);
        return `isError=true (CONFIRMATION_ALREADY_USED), still ${count} order in DB`;
      }
    );

    await transport.close();

    // Silence unused var lint
    void createdOrderId;
  } finally {
    stopAllOrderSimulations();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log("\n=== Order Confirmation Safety Test Report ===\n");
  for (const r of results) {
    console.log(`[${r.status}] ${r.name}`);
    console.log(`       Expected: ${r.expected}`);
    console.log(`       Actual:   ${r.actual}`);
  }
  const failed = results.filter((r) => r.status === "FAIL").length;
  console.log(
    `\nSummary: ${results.length - failed}/${results.length} PASSED, ${failed} FAILED\n`
  );
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error("Test runner crashed:", err);
  process.exit(1);
});
