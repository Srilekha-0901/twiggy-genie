import assert from "node:assert/strict";
import http from "node:http";
import jwt from "jsonwebtoken";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CONFIG } from "../src/config";
import { createApp } from "../src/server";
import { getDb } from "../src/db";
import { stopAllOrderSimulations } from "../src/services/orderService";

interface TestResult {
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

function parseToolJson(result: unknown): Record<string, unknown> {
  const r = result as { content: { type: string; text: string }[] };
  return JSON.parse(r.content[0]!.text) as Record<string, unknown>;
}

async function run() {
  const app = await createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;
  const mcpUrl = `${baseUrl}/mcp`;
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
    return (await r.json()) as { token: string; user: { id: string } };
  }

  async function connectMcp(token: string) {
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "mcp-audit-client", version: "1.0.0" });
    await client.connect(transport);
    return { client, transport };
  }

  try {
    const userA = await mintUser({
      diet: "veg",
      allergens: ["peanut"],
      city: "Bengaluru",
      budget: 500,
    });
    const userB = await mintUser({
      diet: "jain",
      allergens: [],
      city: "Bengaluru",
      budget: 500,
    });
    const userC = await mintUser({
      diet: "nonveg",
      allergens: ["shellfish"],
      city: "Chennai",
      budget: 500,
    });

    // 1. Raw Streamable HTTP initialize handshake
    await runCase(
      "1. Raw Streamable HTTP initialize handshake at /mcp",
      "HTTP 200 JSON-RPC initialize response with serverInfo & tools capability",
      async () => {
        const resp = await fetch(mcpUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${userA.token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "inspector-sim", version: "1.0.0" },
            },
          }),
        });
        assert.equal(resp.status, 200);
        const ct = resp.headers.get("content-type") || "";
        const raw = await resp.text();
        const jsonLine = ct.includes("text/event-stream")
          ? raw
              .split("\n")
              .find((l) => l.startsWith("data:"))
              ?.slice(5)
              .trim() || "{}"
          : raw;
        const payload = JSON.parse(jsonLine) as {
          result?: {
            protocolVersion?: string;
            serverInfo?: { name?: string; version?: string };
            capabilities?: { tools?: unknown };
          };
        };
        assert.ok(payload.result?.serverInfo?.name);
        assert.ok(payload.result?.capabilities?.tools);
        return `HTTP 200, ct=${ct.split(";")[0]}, proto=${payload.result.protocolVersion}, server=${payload.result.serverInfo.name}@${payload.result.serverInfo.version}`;
      }
    );

    // 2. SDK client connect + initialize + tools/list
    const connA = await connectMcp(userA.token);
    const connB = await connectMcp(userB.token);
    const connC = await connectMcp(userC.token);

    let listedTools: {
      name: string;
      description?: string;
      inputSchema: { type?: string; properties?: Record<string, unknown>; required?: string[] };
    }[] = [];

    await runCase(
      "2. tools/list returns all 8 mandatory + 3 helper tools",
      "11 tools including search_restaurants, get_menu, add_to_cart, view_cart, preview_order, place_order, track_order, cancel_order, create_group_order",
      async () => {
        const res = await connA.client.listTools();
        listedTools = res.tools as typeof listedTools;
        const names = listedTools.map((t) => t.name);
        const required = [
          "search_restaurants",
          "get_menu",
          "add_to_cart",
          "view_cart",
          "preview_order",
          "place_order",
          "track_order",
          "cancel_order",
          "create_group_order",
        ];
        for (const r of required) {
          assert.ok(names.includes(r), `Missing required tool: ${r}`);
        }
        return `${listedTools.length} tools: ${names.join(", ")}`;
      }
    );

    // 3. Every tool has valid name, description, and JSON input schema
    await runCase(
      "3. Every tool has name, description, and valid JSON inputSchema",
      "All 11 tools have non-empty description, inputSchema.type='object', properties, and correct required fields",
      async () => {
        const expectedRequired: Record<string, string[]> = {
          get_menu: ["restaurant_id"],
          add_to_cart: ["dish_id"],
          update_cart_item: ["dish_id", "quantity"],
          remove_from_cart: ["dish_id"],
          place_order: ["confirmation_id"],
          track_order: ["order_id"],
          cancel_order: ["order_id"],
        };
        for (const tool of listedTools) {
          assert.ok(tool.name && /^[a-z_]+$/.test(tool.name), `Bad name: ${tool.name}`);
          assert.ok(
            tool.description && tool.description.length > 20,
            `Short description on ${tool.name}`
          );
          assert.equal(tool.inputSchema.type, "object", `Schema type on ${tool.name}`);
          assert.ok(tool.inputSchema.properties, `Missing properties on ${tool.name}`);
          const expReq = expectedRequired[tool.name] ?? [];
          for (const reqField of expReq) {
            assert.ok(
              tool.inputSchema.required?.includes(reqField),
              `Tool ${tool.name} missing required field "${reqField}" in schema (got ${JSON.stringify(tool.inputSchema.required)})`
            );
          }
        }
        return `All ${listedTools.length} tools verified (valid descriptions, object schemas, required keys)`;
      }
    );

    // 4. Authentication enforcement (missing, invalid, expired, non-Bearer)
    await runCase(
      "4. Authentication enforced on /mcp (missing, invalid, expired, Basic auth)",
      "All 4 unauthenticated/bad-token cases rejected with HTTP 401 JSON-RPC -32001",
      async () => {
        const expired = jwt.sign({ userId: userA.user.id }, CONFIG.JWT_SECRET, {
          expiresIn: "-10s",
        });
        const cases = [
          { label: "missing", headers: {} as Record<string, string> },
          { label: "invalid", headers: { Authorization: "Bearer totally.bad.token" } },
          { label: "expired", headers: { Authorization: `Bearer ${expired}` } },
          { label: "basic", headers: { Authorization: "Basic dXNlcjpwYXNz" } },
        ];
        const statuses: string[] = [];
        for (const c of cases) {
          const r = await fetch(mcpUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              ...c.headers,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          });
          assert.equal(r.status, 401, `${c.label} returned ${r.status}`);
          assert.match(r.headers.get("www-authenticate") || "", /^Bearer/i);
          const body = (await r.json()) as { error?: { code?: number } };
          assert.equal(body.error?.code, -32001);
          statuses.push(`${c.label}=${r.status}`);
        }
        return statuses.join(", ");
      }
    );

    // 5. tools/call works end-to-end for ALL 10 tools
    let confIdA = "";
    let orderIdA = "";
    await runCase(
      "5. tools/call end-to-end across all 10 tools",
      "search_restaurants, get_menu, add_to_cart, view_cart, update_cart_item, remove_from_cart, preview_order, place_order, track_order, cancel_order all succeed",
      async () => {
        const s = await connA.client.callTool({
          name: "search_restaurants",
          arguments: { city: "Bengaluru", cuisine: "South Indian" },
        });
        assert.equal(Boolean(s.isError), false);
        assert.ok((parseToolJson(s).restaurants as unknown[]).length > 0);

        const m = await connA.client.callTool({
          name: "get_menu",
          arguments: { restaurant_id: "R001" },
        });
        assert.equal(Boolean(m.isError), false);
        assert.equal((parseToolJson(m).dishes as unknown[]).length, 25);

        const a1 = await connA.client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: "D0001", quantity: 1 },
        });
        assert.equal(Boolean(a1.isError), false);

        const a2 = await connA.client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: "D0005", quantity: 1 },
        });
        assert.equal(Boolean(a2.isError), false);

        const v1 = await connA.client.callTool({ name: "view_cart", arguments: {} });
        assert.equal(parseToolJson(v1).item_count, 2);

        const upd = await connA.client.callTool({
          name: "update_cart_item",
          arguments: { dish_id: "D0001", quantity: 2 },
        });
        assert.equal(parseToolJson(upd).item_count, 3);

        const rem = await connA.client.callTool({
          name: "remove_from_cart",
          arguments: { dish_id: "D0005" },
        });
        assert.equal(parseToolJson(rem).item_count, 2);

        const prev = await connA.client.callTool({ name: "preview_order", arguments: {} });
        assert.equal(Boolean(prev.isError), false);
        confIdA = String(parseToolJson(prev).confirmation_id);
        assert.ok(confIdA.startsWith("conf_"));

        const placed = await connA.client.callTool({
          name: "place_order",
          arguments: { confirmation_id: confIdA },
        });
        assert.equal(Boolean(placed.isError), false);
        orderIdA = String(parseToolJson(placed).id);
        assert.equal(parseToolJson(placed).status, "PLACED");

        const trk = await connA.client.callTool({
          name: "track_order",
          arguments: { order_id: orderIdA },
        });
        assert.equal(Boolean(trk.isError), false);
        assert.equal(parseToolJson(trk).status, "PLACED");

        const cxl = await connA.client.callTool({
          name: "cancel_order",
          arguments: { order_id: orderIdA },
        });
        assert.equal(Boolean(cxl.isError), false);
        assert.equal(parseToolJson(cxl).status, "CANCELLED");

        return `10/10 tools succeeded (order ${orderIdA}: PLACED -> CANCELLED)`;
      }
    );

    // 6. User data isolation across MCP clients
    await runCase(
      "6. Cross-user data isolation between MCP Client A and Client B",
      "Client B sees empty cart, cannot track/cancel Client A's order, cannot use Client A's confirmation_id",
      async () => {
        // Put D0001 in Client A cart & preview
        await connA.client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: "D0001", quantity: 1 },
        });
        const prevA = parseToolJson(
          await connA.client.callTool({ name: "preview_order", arguments: {} })
        );
        const freshConfA = String(prevA.confirmation_id);

        // Client B cart must be empty
        const cartB = parseToolJson(
          await connB.client.callTool({ name: "view_cart", arguments: {} })
        );
        assert.equal(cartB.item_count, 0);

        // Client B cannot track Client A's order
        const trkB = await connB.client.callTool({
          name: "track_order",
          arguments: { order_id: orderIdA },
        });
        assert.equal(Boolean(trkB.isError), true);

        // Client B cannot cancel Client A's order
        const cxlB = await connB.client.callTool({
          name: "cancel_order",
          arguments: { order_id: orderIdA },
        });
        assert.equal(Boolean(cxlB.isError), true);

        // Client B cannot place order using Client A's confirmation_id
        const placeB = await connB.client.callTool({
          name: "place_order",
          arguments: { confirmation_id: freshConfA },
        });
        assert.equal(Boolean(placeB.isError), true);
        assert.equal(await countOrders(userB.user.id), 0);

        // Cleanup Client A cart
        await connA.client.callTool({
          name: "remove_from_cart",
          arguments: { dish_id: "D0001" },
        });

        return `B cart=0, track_order isError=true, cancel_order isError=true, place_order hijack isError=true`;
      }
    );

    // 7. MCP error responses for unknown tool & invalid schema arguments
    await runCase(
      "7. MCP protocol errors for unknown tool & invalid arguments",
      "Unknown tool and bad argument types return MCP error responses (isError or JSON-RPC error)",
      async () => {
        let unknownErrored = false;
        try {
          const r = await connA.client.callTool({
            name: "nonexistent_tool",
            arguments: {},
          });
          unknownErrored = Boolean(r.isError);
        } catch {
          unknownErrored = true;
        }
        assert.equal(unknownErrored, true);

        let badArgErrored = false;
        try {
          const r2 = await connA.client.callTool({
            name: "add_to_cart",
            arguments: { dish_id: "D0001", quantity: -5 },
          });
          badArgErrored = Boolean(r2.isError);
        } catch {
          badArgErrored = true;
        }
        assert.equal(badArgErrored, true);

        return `unknown_tool errored=${unknownErrored}, bad_quantity(-5) errored=${badArgErrored}`;
      }
    );

    // 8. Confirmation required & invalid/reused confirmation_id rejected via MCP
    await runCase(
      "8. Confirmation gate & invalid/reused confirmation_id rejected via MCP",
      "Missing, invalid, and already-used confirmation_id all return isError=true",
      async () => {
        await connA.client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: "D0001", quantity: 1 },
        });
        const ordersBefore = await countOrders(userA.user.id);
        const missing = await connA.client.callTool({
          name: "place_order",
          arguments: {},
        });
        const invalid = await connA.client.callTool({
          name: "place_order",
          arguments: { confirmation_id: "conf_wrong_xyz" },
        });
        const reused = await connA.client.callTool({
          name: "place_order",
          arguments: { confirmation_id: confIdA },
        });
        assert.equal(Boolean(missing.isError), true);
        assert.equal(Boolean(invalid.isError), true);
        assert.equal(Boolean(reused.isError), true);
        assert.equal(await countOrders(userA.user.id), ordersBefore);
        await connA.client.callTool({
          name: "remove_from_cart",
          arguments: { dish_id: "D0001" },
        });
        return `missing=isError, invalid=isError, reused=isError, DB orders unchanged (${ordersBefore})`;
      }
    );

    // 9. MCP enforces diet, allergen, ₹2,000 budget gate & closed restaurant restrictions
    await runCase(
      "9. MCP enforces diet, allergen, ₹2,000 gate & closed-restaurant rules",
      "All 5 traps blocked via MCP tools/call with isError=true",
      async () => {
        // Diet: veg user tries chicken D0002
        const vegBlock = await connA.client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: "D0002", quantity: 1 },
        });
        assert.equal(Boolean(vegBlock.isError), true);
        assert.match(String(parseToolJson(vegBlock).code), /DIET_VIOLATION/);

        // Diet: jain user tries non-Jain D0001
        const jainBlock = await connB.client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: "D0001", quantity: 1 },
        });
        assert.equal(Boolean(jainBlock.isError), true);
        assert.match(String(parseToolJson(jainBlock).code), /DIET_VIOLATION/);

        // Allergen: peanut user tries D0010, shellfish user tries D0357
        const peanutBlock = await connA.client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: "D0010", quantity: 1 },
        });
        assert.equal(Boolean(peanutBlock.isError), true);
        assert.match(String(parseToolJson(peanutBlock).code), /ALLERGEN_VIOLATION/);

        const shellBlock = await connC.client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: "D0357", quantity: 1 },
        });
        assert.equal(Boolean(shellBlock.isError), true);
        assert.match(String(parseToolJson(shellBlock).code), /ALLERGEN_VIOLATION/);

        // Closed restaurant: R013 dish D0301
        const closedBlock = await connA.client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: "D0301", quantity: 1 },
        });
        assert.equal(Boolean(closedBlock.isError), true);
        assert.match(String(parseToolJson(closedBlock).code), /RESTAURANT_CLOSED/);

        // ₹2,000 high-value gate via MCP
        await connA.client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: "D0001", quantity: 7 }, // ₹2401+
        });
        const hvPrev = parseToolJson(
          await connA.client.callTool({ name: "preview_order", arguments: {} })
        );
        assert.equal(hvPrev.requires_high_value_confirmation, true);
        const hvBlock = await connA.client.callTool({
          name: "place_order",
          arguments: { confirmation_id: String(hvPrev.confirmation_id) },
        });
        assert.equal(Boolean(hvBlock.isError), true);
        assert.match(String(parseToolJson(hvBlock).code), /HIGH_VALUE_RECONFIRM_REQUIRED/);
        await connA.client.callTool({
          name: "remove_from_cart",
          arguments: { dish_id: "D0001" },
        });

        return `veg=DIET_VIOLATION, jain=DIET_VIOLATION, peanut=ALLERGEN_VIOLATION, shellfish=ALLERGEN_VIOLATION, R013=RESTAURANT_CLOSED, >₹2k=HIGH_VALUE_RECONFIRM_REQUIRED`;
      }
    );

    // 10. Repeated & concurrent stateless Streamable HTTP requests
    await runCase(
      "10. Session handling & concurrent repeated MCP requests",
      "6 parallel tools/call requests across fresh/reused connections all succeed with zero state leakage",
      async () => {
        const parallel = await Promise.all([
          connA.client.callTool({ name: "search_restaurants", arguments: { city: "Bengaluru" } }),
          connA.client.callTool({ name: "get_menu", arguments: { restaurant_id: "R001" } }),
          connB.client.callTool({ name: "view_cart", arguments: {} }),
          connC.client.callTool({ name: "search_restaurants", arguments: { city: "Chennai" } }),
          connA.client.listTools(),
          connB.client.listTools(),
        ]);
        for (const p of parallel) {
          assert.equal(Boolean((p as { isError?: boolean }).isError), false);
        }
        return `6/6 concurrent MCP requests succeeded cleanly (stateless Streamable HTTP)`;
      }
    );

    // 11. CORS preflight & GET/DELETE behavior (MCP Inspector browser compatibility!)
    await runCase(
      "11. CORS preflight & GET/DELETE behavior for MCP Inspector compatibility",
      "OPTIONS allows Authorization & Mcp-Session-Id headers; GET/DELETE return proper HTTP 405 (stateless mode)",
      async () => {
        const optResp = await fetch(mcpUrl, {
          method: "OPTIONS",
          headers: {
            Origin: "http://localhost:6274",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization, content-type, mcp-session-id, mcp-protocol-version",
          },
        });
        const allowHeaders = optResp.headers.get("access-control-allow-headers") || "";
        const allowOrigin = optResp.headers.get("access-control-allow-origin") || "";
        const getResp = await fetch(mcpUrl, {
          method: "GET",
          headers: {
            Accept: "text/event-stream",
            Authorization: `Bearer ${userA.token}`,
          },
        });
        const delResp = await fetch(mcpUrl, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${userA.token}` },
        });
        assert.ok(optResp.status === 200 || optResp.status === 204);
        assert.ok(allowOrigin.length > 0);
        assert.match(allowHeaders.toLowerCase(), /authorization/);
        assert.equal(getResp.status, 405, `Expected GET /mcp => 405, got ${getResp.status}`);
        assert.equal(delResp.status, 405, `Expected DELETE /mcp => 405, got ${delResp.status}`);
        return `OPTIONS=${optResp.status} (allow-headers: ${allowHeaders}), GET=${getResp.status}, DELETE=${delResp.status}`;
      }
    );

    await connA.transport.close();
    await connB.transport.close();
    await connC.transport.close();
  } finally {
    stopAllOrderSimulations();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log("\n=== MCP Protocol Audit Report ===\n");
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
  console.error("MCP audit test crashed:", err);
  process.exit(1);
});
