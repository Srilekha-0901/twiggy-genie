import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/server";
import { getDb } from "../src/db";
import { stopAllOrderSimulations } from "../src/services/orderService";

interface TestResult {
  name: string;
  expected: string;
  actual: string;
  status: "PASS" | "FAIL";
}

async function getDbOrder(
  orderId: string
): Promise<{ status: string; status_history_json: string } | undefined> {
  const db = await getDb();
  return db.queryOne<{ status: string; status_history_json: string }>(
    "SELECT status, status_history_json FROM orders WHERE id = ?",
    [orderId]
  );
}

async function run() {
  const app = await createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;
  const results: TestResult[] = [];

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

  try {
    // Create two isolated users
    const userA = (await (
      await fetch(`${baseUrl}/api/eval/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget: 600 }),
      })
    ).json()) as { token: string; user: { id: string } };

    const userB = (await (
      await fetch(`${baseUrl}/api/eval/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget: 600 }),
      })
    ).json()) as { token: string; user: { id: string } };

    // Connect MCP client for User A
    const transportA = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${userA.token}` } },
    });
    const mcpA = new Client({ name: "lifecycle-test-mcp", version: "1.0.0" });
    await mcpA.connect(transportA);

    // Helper: add D0001, preview, place order
    async function createOrder(token: string): Promise<{ id: string; status: string }> {
      const add = await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
      });
      assert.equal(add.status, 201);

      const prev = (await (
        await fetch(`${baseUrl}/api/orders/preview`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        })
      ).json()) as { confirmation_id: string };

      const placed = await fetch(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ confirmation_id: prev.confirmation_id }),
      });
      assert.equal(placed.status, 201);
      return (await placed.json()) as { id: string; status: string };
    }

    // 1. Newly placed order has PLACED status (REST + DB + MCP)
    let orderId = "";
    await runCase(
      "1. Newly placed order starts in PLACED status",
      "REST=PLACED, DB=PLACED, MCP=PLACED",
      async () => {
        const order = await createOrder(userA.token);
        orderId = order.id;
        const dbRow = await getDbOrder(orderId);
        const mcpRes = await mcpA.callTool({
          name: "track_order",
          arguments: { order_id: orderId },
        });
        const mcpOrder = JSON.parse((mcpRes.content as { text: string }[])[0]!.text) as {
          status: string;
        };
        assert.equal(order.status, "PLACED");
        assert.equal(dbRow?.status, "PLACED");
        assert.equal(mcpOrder.status, "PLACED");
        return `REST=${order.status}, DB=${dbRow?.status}, MCP=${mcpOrder.status} (${orderId})`;
      }
    );

    // 3a. Invalid forward skip from PLACED -> DELIVERED must be rejected
    await runCase(
      "2. Reject invalid skip transition (PLACED -> DELIVERED)",
      "HTTP 400 (INVALID_TRANSITION), status remains PLACED in DB",
      async () => {
        const resp = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
          body: JSON.stringify({ status: "DELIVERED" }),
        });
        const body = (await resp.json()) as { code?: string };
        const dbRow = await getDbOrder(orderId);
        assert.equal(resp.status, 400);
        assert.equal(body.code, "INVALID_TRANSITION");
        assert.equal(dbRow?.status, "PLACED");
        return `HTTP ${resp.status} (${body.code}), DB=${dbRow?.status}`;
      }
    );

    // 3b. Unknown status string must be rejected
    await runCase(
      "3. Reject unknown status string (PLACED -> TELEPORTED)",
      "HTTP 400 (INVALID_STATUS), status remains PLACED in DB",
      async () => {
        const resp = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
          body: JSON.stringify({ status: "TELEPORTED" }),
        });
        const body = (await resp.json()) as { code?: string };
        const dbRow = await getDbOrder(orderId);
        assert.equal(resp.status, 400);
        assert.equal(body.code, "INVALID_STATUS");
        assert.equal(dbRow?.status, "PLACED");
        return `HTTP ${resp.status} (${body.code}), DB=${dbRow?.status}`;
      }
    );

    // 4a. Unauthenticated user cannot update order status
    await runCase(
      "4a. Reject unauthenticated status update",
      "HTTP 401 (AUTH_REQUIRED), status remains PLACED in DB",
      async () => {
        const resp = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "ACCEPTED" }),
        });
        const body = (await resp.json()) as { code?: string };
        const dbRow = await getDbOrder(orderId);
        assert.equal(resp.status, 401);
        assert.equal(body.code, "AUTH_REQUIRED");
        assert.equal(dbRow?.status, "PLACED");
        return `HTTP ${resp.status} (${body.code}), DB=${dbRow?.status}`;
      }
    );

    // 4b. Unauthorized authenticated user (User B) cannot update User A's order
    await runCase(
      "4b. Reject cross-user status update (PATCH /status & POST /advance)",
      "Both HTTP 404, User A order remains PLACED in DB",
      async () => {
        const rPatch = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${userB.token}` },
          body: JSON.stringify({ status: "ACCEPTED" }),
        });
        const rAdv = await fetch(`${baseUrl}/api/orders/${orderId}/advance`, {
          method: "POST",
          headers: { Authorization: `Bearer ${userB.token}` },
        });
        const rCancel = await fetch(`${baseUrl}/api/orders/${orderId}/cancel`, {
          method: "POST",
          headers: { Authorization: `Bearer ${userB.token}` },
        });
        const dbRow = await getDbOrder(orderId);
        assert.equal(rPatch.status, 404);
        assert.equal(rAdv.status, 404);
        assert.equal(rCancel.status, 404);
        assert.equal(dbRow?.status, "PLACED");
        return `PATCH=${rPatch.status}, ADVANCE=${rAdv.status}, CANCEL=${rCancel.status}, DB=${dbRow?.status}`;
      }
    );

    // 2, 6 & 7. Full lifecycle transition: PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED
    // Verify REST, SQLite DB, and MCP consistency at every single stage!
    const sequence = ["ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
    for (const nextStatus of sequence) {
      await runCase(
        `5. Transition to ${nextStatus} + DB & REST/MCP consistency`,
        `REST=${nextStatus}, DB=${nextStatus}, MCP=${nextStatus}`,
        async () => {
          const resp = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${userA.token}`,
            },
            body: JSON.stringify({ status: nextStatus }),
          });
          assert.equal(resp.status, 200);
          const restOrder = (await resp.json()) as {
            id: string;
            status: string;
            status_history: { status: string }[];
          };

          const getResp = await fetch(`${baseUrl}/api/orders/${orderId}`, {
            headers: { Authorization: `Bearer ${userA.token}` },
          });
          const fetchedOrder = (await getResp.json()) as { status: string; total: number };

          const dbRow = await getDbOrder(orderId);
          assert.ok(dbRow);
          const dbHistory = JSON.parse(dbRow.status_history_json) as { status: string }[];

          const mcpRes = await mcpA.callTool({
            name: "track_order",
            arguments: { order_id: orderId },
          });
          assert.equal(Boolean(mcpRes.isError), false);
          const mcpOrder = JSON.parse((mcpRes.content as { text: string }[])[0]!.text) as {
            status: string;
            total: number;
            status_history: { status: string }[];
          };

          assert.equal(restOrder.status, nextStatus);
          assert.equal(fetchedOrder.status, nextStatus);
          assert.equal(dbRow.status, nextStatus);
          assert.equal(mcpOrder.status, nextStatus);
          assert.equal(mcpOrder.total, fetchedOrder.total);
          assert.equal(dbHistory.length, mcpOrder.status_history.length);
          return `REST=${restOrder.status}, GET=${fetchedOrder.status}, DB=${dbRow.status}, MCP=${mcpOrder.status}, history=${dbHistory.length}`;
        }
      );
    }

    // 5. Delivered order MUST NOT return to PREPARING (nor cancel)
    await runCase(
      "6. Reject backward transition (DELIVERED -> PREPARING)",
      "HTTP 400 (INVALID_TRANSITION), status remains DELIVERED in DB & MCP",
      async () => {
        const resp = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
          body: JSON.stringify({ status: "PREPARING" }),
        });
        const body = (await resp.json()) as { code?: string };
        const dbRow = await getDbOrder(orderId);
        const mcpRes = await mcpA.callTool({
          name: "track_order",
          arguments: { order_id: orderId },
        });
        const mcpOrder = JSON.parse((mcpRes.content as { text: string }[])[0]!.text) as {
          status: string;
        };
        assert.equal(resp.status, 400);
        assert.equal(body.code, "INVALID_TRANSITION");
        assert.equal(dbRow?.status, "DELIVERED");
        assert.equal(mcpOrder.status, "DELIVERED");
        return `HTTP ${resp.status} (${body.code}), DB=${dbRow?.status}, MCP=${mcpOrder.status}`;
      }
    );

    // 6b. Delivered order cannot be cancelled via REST or MCP
    await runCase(
      "7. Reject cancel on DELIVERED order (REST & MCP)",
      "REST HTTP 400, MCP isError=true, status remains DELIVERED",
      async () => {
        const restResp = await fetch(`${baseUrl}/api/orders/${orderId}/cancel`, {
          method: "POST",
          headers: { Authorization: `Bearer ${userA.token}` },
        });
        const mcpRes = await mcpA.callTool({
          name: "cancel_order",
          arguments: { order_id: orderId },
        });
        const dbRow = await getDbOrder(orderId);
        assert.equal(restResp.status, 400);
        assert.equal(Boolean(mcpRes.isError), true);
        assert.equal(dbRow?.status, "DELIVERED");
        return `REST=${restResp.status}, MCP isError=${Boolean(mcpRes.isError)}, DB=${dbRow?.status}`;
      }
    );

    // 8. Cancelled order cannot transition back to ACCEPTED
    await runCase(
      "8. Reject transition from CANCELLED -> ACCEPTED",
      "HTTP 400 (INVALID_TRANSITION), status remains CANCELLED in DB & MCP",
      async () => {
        const cancelOrderObj = await createOrder(userA.token);
        const mcpCancel = await mcpA.callTool({
          name: "cancel_order",
          arguments: { order_id: cancelOrderObj.id },
        });
        assert.equal(Boolean(mcpCancel.isError), false);

        const resp = await fetch(`${baseUrl}/api/orders/${cancelOrderObj.id}/status`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
          body: JSON.stringify({ status: "ACCEPTED" }),
        });
        const body = (await resp.json()) as { code?: string };
        const dbRow = await getDbOrder(cancelOrderObj.id);
        const restGet = (await (
          await fetch(`${baseUrl}/api/orders/${cancelOrderObj.id}`, {
            headers: { Authorization: `Bearer ${userA.token}` },
          })
        ).json()) as { status: string };
        assert.equal(resp.status, 400);
        assert.equal(body.code, "INVALID_TRANSITION");
        assert.equal(dbRow?.status, "CANCELLED");
        assert.equal(restGet.status, "CANCELLED");
        return `HTTP ${resp.status} (${body.code}), DB=${dbRow?.status}, REST=${restGet.status}`;
      }
    );

    // Helper to force two concurrent HTTP requests to both read stale status before either UPDATE runs.
    async function withOrderUpdateBarrier<T>(fn: () => Promise<T>): Promise<T> {
      const db = await getDb();
      const origRun = db.run.bind(db);
      let arrived = 0;
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const timer = setTimeout(release, 1000);
      db.run = async (sql, args) => {
        if (/^\s*UPDATE\s+orders\b/i.test(sql)) {
          arrived++;
          if (arrived >= 2) release();
          await gate;
        }
        return origRun(sql, args);
      };
      try {
        return await fn();
      } finally {
        clearTimeout(timer);
        release();
        db.run = origRun;
      }
    }

    // 9. Two simultaneous cancel requests reading PLACED cannot both succeed
    await runCase(
      "9. Concurrent double-cancel returns [200, 409] with single CANCELLED history entry",
      "HTTP statuses [200, 409], DB=CANCELLED, history=2",
      async () => {
        const ord = await createOrder(userA.token);
        const [r1, r2] = await withOrderUpdateBarrier(() =>
          Promise.all([
            fetch(`${baseUrl}/api/orders/${ord.id}/cancel`, {
              method: "POST",
              headers: { Authorization: `Bearer ${userA.token}` },
            }),
            fetch(`${baseUrl}/api/orders/${ord.id}/cancel`, {
              method: "POST",
              headers: { Authorization: `Bearer ${userA.token}` },
            }),
          ])
        );
        const statuses = [r1.status, r2.status].sort((a, b) => a - b);
        const dbRow = await getDbOrder(ord.id);
        const history = JSON.parse(dbRow!.status_history_json) as { status: string }[];
        assert.deepEqual(statuses, [200, 409]);
        assert.equal(dbRow?.status, "CANCELLED");
        assert.equal(history.length, 2);
        return `statuses=${JSON.stringify(statuses)}, DB=${dbRow?.status}, history=${history.length}`;
      }
    );

    // 10. Two simultaneous status updates reading PLACED cannot overwrite each other or duplicate history
    await runCase(
      "10. Concurrent double status update (PLACED -> ACCEPTED) returns [200, 409]",
      "HTTP statuses [200, 409], DB=ACCEPTED, history=2",
      async () => {
        const ord = await createOrder(userA.token);
        const [r1, r2] = await withOrderUpdateBarrier(() =>
          Promise.all([
            fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
              body: JSON.stringify({ status: "ACCEPTED" }),
            }),
            fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
              body: JSON.stringify({ status: "ACCEPTED" }),
            }),
          ])
        );
        const statuses = [r1.status, r2.status].sort((a, b) => a - b);
        const dbRow = await getDbOrder(ord.id);
        const history = JSON.parse(dbRow!.status_history_json) as { status: string }[];
        assert.deepEqual(statuses, [200, 409]);
        assert.equal(dbRow?.status, "ACCEPTED");
        assert.equal(history.length, 2);
        return `statuses=${JSON.stringify(statuses)}, DB=${dbRow?.status}, history=${history.length}`;
      }
    );

    // 11. Simultaneous cancel and status update cannot overwrite each other
    await runCase(
      "11. Concurrent cancel vs status update (PLACED -> ACCEPTED): exactly 1 wins",
      "1x 200 and 1x 400/409, DB matches single winner, history=2",
      async () => {
        const ord = await createOrder(userA.token);
        const [rCancel, rAccept] = await Promise.all([
          fetch(`${baseUrl}/api/orders/${ord.id}/cancel`, {
            method: "POST",
            headers: { Authorization: `Bearer ${userA.token}` },
          }),
          fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
            body: JSON.stringify({ status: "ACCEPTED" }),
          }),
        ]);
        const okCount = [rCancel.status, rAccept.status].filter((s) => s === 200).length;
        const failStatuses = [rCancel.status, rAccept.status].filter((s) => s !== 200);
        const dbRow = await getDbOrder(ord.id);
        const history = JSON.parse(dbRow!.status_history_json) as { status: string }[];
        assert.equal(okCount, 1);
        assert.equal(failStatuses.length, 1);
        assert.ok(failStatuses[0] === 409 || failStatuses[0] === 400);
        assert.equal(history.length, 2);
        assert.ok(dbRow?.status === "CANCELLED" || dbRow?.status === "ACCEPTED");
        return `cancel=${rCancel.status}, accept=${rAccept.status}, DB=${dbRow?.status}, history=${history.length}`;
      }
    );

    // 12. Simultaneous cancel vs advance from PREPARING -> OUT_FOR_DELIVERY never overwrites OUT_FOR_DELIVERY
    await runCase(
      "12. Concurrent cancel vs advance from PREPARING preserves winner cleanly",
      "Exactly 1 transition applied (OUT_FOR_DELIVERY or CANCELLED), history=4",
      async () => {
        const ord = await createOrder(userA.token);
        for (const st of ["ACCEPTED", "PREPARING"] as const) {
          const r = await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
            body: JSON.stringify({ status: st }),
          });
          assert.equal(r.status, 200);
        }
        const [rCancel, rAdvance] = await Promise.all([
          fetch(`${baseUrl}/api/orders/${ord.id}/cancel`, {
            method: "POST",
            headers: { Authorization: `Bearer ${userA.token}` },
          }),
          fetch(`${baseUrl}/api/orders/${ord.id}/advance`, {
            method: "POST",
            headers: { Authorization: `Bearer ${userA.token}` },
          }),
        ]);
        const dbRow = await getDbOrder(ord.id);
        const history = JSON.parse(dbRow!.status_history_json) as { status: string }[];
        assert.equal(rAdvance.status, 200);
        assert.equal(history.length, 4);
        assert.ok(
          (dbRow?.status === "OUT_FOR_DELIVERY" && (rCancel.status === 409 || rCancel.status === 400)) ||
            (dbRow?.status === "CANCELLED" && rCancel.status === 200)
        );
        return `cancel=${rCancel.status}, advance=${rAdvance.status}, DB=${dbRow?.status}, history=${history.length}`;
      }
    );

    await transportA.close();
  } finally {
    stopAllOrderSimulations();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log("\n=== Order Lifecycle Verification Report ===\n");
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
  console.error("Order lifecycle test crashed:", err);
  process.exit(1);
});
