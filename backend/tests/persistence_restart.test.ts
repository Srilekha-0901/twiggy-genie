import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

const BACKEND_DIR = path.resolve(__dirname, "..");
const TEST_PORT = 5077;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

async function waitForHealth(timeoutMs = 12_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE_URL}/health`);
      if (r.ok) return (await r.json()) as { status: string; restaurants: number; dishes: number };
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("Backend subprocess did not become healthy in time");
}

function startBackend(dbPath: string): ChildProcess {
  return spawn(
    process.platform === "win32" ? "cmd.exe" : "npx",
    process.platform === "win32" ? ["/c", "npx tsx src/server.ts"] : ["tsx", "src/server.ts"],
    {
      cwd: BACKEND_DIR,
      env: {
        ...process.env,
        PORT: String(TEST_PORT),
        DB_PATH: dbPath,
        ORDER_STEP_SECONDS: "60",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
}

async function stopBackend(proc: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    proc.once("close", done);
    if (process.platform === "win32" && proc.pid) {
      spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" }).on("close", done);
    } else {
      proc.kill("SIGTERM");
    }
    setTimeout(done, 4000);
  });
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "twiggy-persist-"));
  const tmpDb = path.join(tmpDir, "persist_test.db");

  let proc: ChildProcess | null = null;
  let userAToken = "";
  let userBToken = "";
  let orderId = "";
  let orderTotal = 0;

  console.log("\n=== Task 5: Full Subprocess Restart Persistence & Isolation Test ===");
  console.log(`Temp DB: ${tmpDb}\n`);

  try {
    // PHASE 1: Boot fresh backend, seed automatically, save user + cart + order records
    proc = startBackend(tmpDb);
    const h1 = await waitForHealth();
    assert.equal(h1.restaurants, 120);
    assert.equal(h1.dishes, 3000);
    console.log(`[PASS] Phase 1 boot & auto-seed: restaurants=${h1.restaurants}, dishes=${h1.dishes}`);

    // Sign up User A and User B
    const signupA = await fetch(`${BASE_URL}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "persist_a@example.com",
        password: "password123",
        name: "Persist User A",
        diet: "veg",
        allergens: ["peanut"],
        city: "Bengaluru",
        budget: 750,
      }),
    });
    assert.equal(signupA.status, 201);
    userAToken = ((await signupA.json()) as { token: string }).token;

    const signupB = await fetch(`${BASE_URL}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "persist_b@example.com",
        password: "password123",
        name: "Persist User B",
        diet: "nonveg",
        allergens: [],
        city: "Mumbai",
        budget: 900,
      }),
    });
    assert.equal(signupB.status, 201);
    userBToken = ((await signupB.json()) as { token: string }).token;

    // Place an order for User A
    await fetch(`${BASE_URL}/api/cart/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userAToken}` },
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });
    const prev = (await (
      await fetch(`${BASE_URL}/api/orders/preview`, {
        method: "POST",
        headers: { Authorization: `Bearer ${userAToken}` },
      })
    ).json()) as { confirmation_id: string };
    const placed = (await (
      await fetch(`${BASE_URL}/api/orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${userAToken}` },
        body: JSON.stringify({ confirmation_id: prev.confirmation_id }),
      })
    ).json()) as { id: string; total: number; status: string };
    orderId = placed.id;
    orderTotal = placed.total;
    assert.equal(placed.status, "PLACED");

    // Also leave a persistent item in User A's cart across restart!
    await fetch(`${BASE_URL}/api/cart/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userAToken}` },
      body: JSON.stringify({ dish_id: "D0005", quantity: 2 }),
    });

    // Advance order status once to ACCEPTED before stopping
    await fetch(`${BASE_URL}/api/orders/${orderId}/advance`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userAToken}` },
    });

    console.log(`[PASS] Phase 1 saved: users=2, order=${orderId}(ACCEPTED, ₹${orderTotal}), cart=2x D0005`);

    // Completely STOP backend subprocess #1
    await stopBackend(proc);
    proc = null;
    console.log("[PASS] Backend process #1 completely stopped");

    // PHASE 2: Restart backend subprocess #2 against the SAME SQLite file
    proc = startBackend(tmpDb);
    const h2 = await waitForHealth();
    assert.equal(h2.restaurants, 120);
    assert.equal(h2.dishes, 3000);
    console.log(`[PASS] Phase 2 restart: restaurants=${h2.restaurants}, dishes=${h2.dishes}`);

    // Verify User A can still log in with hashed password & profile persisted
    const loginA = await fetch(`${BASE_URL}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "persist_a@example.com", password: "password123" }),
    });
    assert.equal(loginA.status, 200);
    const loginDataA = (await loginA.json()) as {
      token: string;
      user: { name: string; diet: string; allergens: string[]; city: string; budget: number };
    };
    assert.equal(loginDataA.user.name, "Persist User A");
    assert.equal(loginDataA.user.diet, "veg");
    assert.deepEqual(loginDataA.user.allergens, ["peanut"]);
    assert.equal(loginDataA.user.budget, 750);
    console.log("[PASS] User record & login persisted across restart");

    // Verify cart persisted
    const cartA = (await (
      await fetch(`${BASE_URL}/api/cart`, {
        headers: { Authorization: `Bearer ${loginDataA.token}` },
      })
    ).json()) as { item_count: number; items: { dish_id: string; quantity: number }[] };
    assert.equal(cartA.item_count, 2);
    assert.equal(cartA.items[0]!.dish_id, "D0005");
    assert.equal(cartA.items[0]!.quantity, 2);
    console.log("[PASS] Cart record persisted across restart (2x D0005)");

    // Verify order & status history persisted
    const ordersA = (await (
      await fetch(`${BASE_URL}/api/orders`, {
        headers: { Authorization: `Bearer ${loginDataA.token}` },
      })
    ).json()) as { orders: { id: string; status: string; total: number; status_history: unknown[] }[] };
    assert.equal(ordersA.orders.length, 1);
    assert.equal(ordersA.orders[0]!.id, orderId);
    assert.equal(ordersA.orders[0]!.status, "ACCEPTED");
    assert.equal(ordersA.orders[0]!.total, orderTotal);
    assert.equal(ordersA.orders[0]!.status_history.length, 2);
    console.log(`[PASS] Order & history persisted across restart (${orderId}: ACCEPTED, history=2)`);

    // Verify cross-user data isolation AFTER restart
    const cartB = (await (
      await fetch(`${BASE_URL}/api/cart`, {
        headers: { Authorization: `Bearer ${userBToken}` },
      })
    ).json()) as { item_count: number };
    assert.equal(cartB.item_count, 0);

    const hijackOrder = await fetch(`${BASE_URL}/api/orders/${orderId}`, {
      headers: { Authorization: `Bearer ${userBToken}` },
    });
    assert.equal(hijackOrder.status, 404);

    const ordersB = (await (
      await fetch(`${BASE_URL}/api/orders`, {
        headers: { Authorization: `Bearer ${userBToken}` },
      })
    ).json()) as { orders: unknown[] };
    assert.equal(ordersB.orders.length, 0);

    const unauthOrders = await fetch(`${BASE_URL}/api/orders`);
    assert.equal(unauthOrders.status, 401);

    console.log("[PASS] Cross-user data isolation & auth enforced after restart");
    console.log("\nSummary: ALL persistence & isolation checks PASSED (0 FAILED)\n");
  } finally {
    if (proc) await stopBackend(proc);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore Windows transient WAL lock cleanup
    }
  }
}

run().catch((err) => {
  console.error("Persistence test FAILED:", err);
  process.exit(1);
});
