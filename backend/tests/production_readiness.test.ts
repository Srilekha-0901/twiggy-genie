import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { CONFIG, parseOrderStepSeconds } from "../src/config";
import {
  getDb,
  initDb,
  resetDbForTests,
  resolveDatabaseTarget,
  seedCatalogIfEmpty,
} from "../src/db";
import { createApp } from "../src/server";
import { createEvalUser } from "../src/services/authService";
import { addToCart } from "../src/services/cartService";
import {
  placeOrder,
  previewOrder,
  stopAllOrderSimulations,
  updateOrderStatus,
} from "../src/services/orderService";
import { executeTool } from "../src/mcp/tools";

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main() {
  const prevIsProd = CONFIG.IS_PROD;
  const prevDbPath = CONFIG.DB_PATH;
  const prevTursoUrl = CONFIG.TURSO_DATABASE_URL;
  const prevTursoToken = CONFIG.TURSO_AUTH_TOKEN;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "twiggy-prod-ready-"));
  const baseDb = path.join(tmpDir, "main.db");

  let server: http.Server | null = null;
  console.log("\nRunning production-readiness tests (Issues #8–#15)...\n");

  try {
    CONFIG.IS_PROD = false;
    CONFIG.DB_PATH = baseDb;
    CONFIG.TURSO_DATABASE_URL = "";
    CONFIG.TURSO_AUTH_TOKEN = "";
    resetDbForTests();

    // Issue #9: ORDER_STEP_SECONDS validation
    await check("Issue #9: parseOrderStepSeconds accepts valid/default/decimal and rejects invalid values", () => {
      assert.equal(parseOrderStepSeconds(undefined), 12);
      assert.equal(parseOrderStepSeconds(""), 12);
      assert.equal(parseOrderStepSeconds("   "), 12);
      assert.equal(parseOrderStepSeconds("15"), 15);
      assert.equal(parseOrderStepSeconds("2.5"), 2.5);
      for (const bad of ["0", "-5", "abc", "NaN", "Infinity", "-Infinity"]) {
        assert.throws(() => parseOrderStepSeconds(bad), /Invalid ORDER_STEP_SECONDS/);
      }
      const proc = spawnSync(
        process.execPath,
        ["dist/src/server.js"],
        {
          cwd: path.resolve(__dirname, ".."),
          env: { ...process.env, ORDER_STEP_SECONDS: "not-a-number", PORT: "0" },
          encoding: "utf8",
          timeout: 10000,
        }
      );
      assert.notEqual(proc.status, 0);
      assert.match(proc.stderr + proc.stdout, /Invalid ORDER_STEP_SECONDS/);
    });

    // Issue #10: SQLite URL handling (file:, FILE:, :memory:, malformed, remote)
    await check("Issue #10: resolveDatabaseTarget handles file:/FILE:/:memory:/malformed/remote consistently", () => {
      CONFIG.IS_PROD = false;
      CONFIG.TURSO_DATABASE_URL = "file:./relative.db";
      assert.equal(resolveDatabaseTarget().isRemote, false);

      CONFIG.TURSO_DATABASE_URL = "FILE:./upper.db";
      assert.equal(resolveDatabaseTarget().isRemote, false);

      CONFIG.TURSO_DATABASE_URL = ":memory:";
      const mem = resolveDatabaseTarget();
      assert.equal(mem.isRemote, false);
      assert.equal(mem.url, "file::memory:");

      for (const bad of ["not-a-url", "file:", "file://", "postgres://u:SECRET@h/db", "libsql://"]) {
        CONFIG.TURSO_DATABASE_URL = bad;
        assert.throws(() => resolveDatabaseTarget(), (err: Error) => !err.message.includes("SECRET"));
      }

      CONFIG.IS_PROD = true;
      CONFIG.TURSO_DATABASE_URL = "FILE:./prod_not_allowed.db";
      CONFIG.TURSO_AUTH_TOKEN = "tok";
      assert.throws(() => resolveDatabaseTarget(), /not permitted/i);

      CONFIG.TURSO_DATABASE_URL = "libsql://db-org.turso.io";
      CONFIG.TURSO_AUTH_TOKEN = "valid-unit-token";
      const rem = resolveDatabaseTarget();
      assert.equal(rem.isRemote, true);
      assert.equal(rem.authToken, "valid-unit-token");

      CONFIG.IS_PROD = false;
      CONFIG.TURSO_DATABASE_URL = "";
      CONFIG.TURSO_AUTH_TOKEN = "";
    });

    // Issue #12: close() clears dbInstance, repeated close safe, reinit works
    await check("Issue #12: client.close() clears cache, allows clean reopen, repeated close safe", async () => {
      CONFIG.DB_PATH = path.join(tmpDir, "close_test.db");
      resetDbForTests();
      const first = await getDb();
      first.close();
      first.close(); // idempotent repeat close
      const second = await getDb();
      assert.notEqual(first, second, "getDb() must not return a closed client");
      const cnt = await second.queryOne<{ c: number }>("SELECT COUNT(*) AS c FROM restaurants");
      assert.equal(Number(cnt?.c), 120);
      second.close();
      resetDbForTests();
    });

    // Issue #11: normal batch, transactional batch, rollback on failure
    await check("Issue #11: db.batch() and tx.batch() preserve order and roll back atomically on failure", async () => {
      CONFIG.DB_PATH = baseDb;
      resetDbForTests();
      const db = await getDb();
      await db.batch([
        "CREATE TABLE IF NOT EXISTS tmp_batch_t (id TEXT PRIMARY KEY, val TEXT NOT NULL)",
        { sql: "INSERT INTO tmp_batch_t (id, val) VALUES (?, ?)", args: ["b1", "ok"] },
      ], "write");
      const b1 = await db.queryOne<{ val: string }>("SELECT val FROM tmp_batch_t WHERE id = 'b1'");
      assert.equal(b1?.val, "ok");

      await assert.rejects(() =>
        db.transaction(async (tx) => {
          await tx.batch([
            { sql: "INSERT INTO tmp_batch_t (id, val) VALUES (?, ?)", args: ["b2", "should_rollback"] },
            { sql: "INSERT INTO tmp_batch_t (id, val) VALUES (?, ?)", args: ["b1", "duplicate_pk"] },
          ]);
        }, "write")
      );
      const b2 = await db.queryOne("SELECT * FROM tmp_batch_t WHERE id = 'b2'");
      assert.equal(b2, undefined, "tx.batch failure must roll back earlier statements in tx");
      await db.run("DROP TABLE tmp_batch_t");
    });

    // Issue #13: Atomic multi-chunk seed rollback & concurrent initDb()
    await check("Issue #13: failed mid-chunk seeding rolls back completely; concurrent initDb() succeeds", async () => {
      const seedFailDbPath = path.join(tmpDir, "seed_fail.db");
      CONFIG.DB_PATH = seedFailDbPath;
      resetDbForTests();
      const [c1, c2] = await Promise.all([initDb(), initDb()]);
      assert.equal(c1, c2, "Concurrent initDb() calls must share one initialized client");
      assert.equal(Number((await c1.queryOne<{ c: number }>("SELECT COUNT(*) AS c FROM restaurants"))?.c), 120);
      assert.equal(Number((await c1.queryOne<{ c: number }>("SELECT COUNT(*) AS c FROM dishes"))?.c), 3000);

      // Wipe catalog and install a trigger failing on a dish in chunk > 1 to prove full rollback
      await c1.run("DELETE FROM dishes");
      await c1.run("DELETE FROM restaurants");
      await c1.exec(`
        CREATE TEMP TRIGGER fail_late_dish
        BEFORE INSERT ON dishes
        WHEN NEW.id = 'D0500'
        BEGIN
          SELECT RAISE(ABORT, 'Simulated chunk failure');
        END;
      `);
      try {
        await assert.rejects(() => seedCatalogIfEmpty(c1, true), /Simulated chunk failure/);
        const rAfter = Number((await c1.queryOne<{ c: number }>("SELECT COUNT(*) AS c FROM restaurants"))?.c);
        const dAfter = Number((await c1.queryOne<{ c: number }>("SELECT COUNT(*) AS c FROM dishes"))?.c);
        assert.equal(rAfter, 0, "Failed multi-chunk seed must roll back restaurants");
        assert.equal(dAfter, 0, "Failed multi-chunk seed must roll back earlier dish chunks");
      } finally {
        await c1.exec("DROP TRIGGER IF EXISTS fail_late_dish;");
      }

      // Retry succeeds atomically
      const res = await seedCatalogIfEmpty(c1, true);
      assert.equal(res.restaurantsSeeded, 120);
      assert.equal(res.dishesSeeded, 3000);
      c1.close();
      resetDbForTests();
    });

    // Issue #8: placeOrder executes zero post-commit reads
    await check("Issue #8: placeOrder() returns exact committed order without post-commit read", async () => {
      CONFIG.DB_PATH = baseDb;
      resetDbForTests();
      const db = await getDb();
      const { user } = await createEvalUser({
        diet: "veg",
        allergens: [],
        city: "Bengaluru",
        budget: 500,
      });
      await addToCart(user, "D0001", 1);
      const prev = await previewOrder(user);

      // Fail any db.queryOne("SELECT * FROM orders...") outside the transaction
      const origQueryOne = db.queryOne.bind(db);
      let postCommitOrderReads = 0;
      db.queryOne = async (sql, args) => {
        if (/SELECT \* FROM orders/i.test(sql)) {
          postCommitOrderReads++;
        }
        return origQueryOne(sql, args);
      };
      try {
        const order = await placeOrder(user, prev.confirmation_id);
        assert.equal(order.status, "PLACED");
        assert.equal(order.status_history.length, 1);
        assert.equal(postCommitOrderReads, 0, "placeOrder must not perform post-commit SELECT * FROM orders");
      } finally {
        db.queryOne = origQueryOne;
        stopAllOrderSimulations();
      }
    });

    // Issue #14: Route 500 redaction & SSE /orders/:id/stream behavior
    await check("Issue #14: Route 500s redact internals; SSE handles DB errors, terminal close, and live updates", async () => {
      CONFIG.DB_PATH = baseDb;
      resetDbForTests();
      const db = await getDb();
      const app = await createApp();
      server = http.createServer(app);
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;

      const { user, token } = await createEvalUser({
        diet: "veg",
        allergens: [],
        city: "Bengaluru",
        budget: 500,
      });

      // Redaction on 500 in cart, orders, catalog, chat, group-orders, and /orders/:id/stream
      const origQueryAll = db.queryAll.bind(db);
      const origQueryOne = db.queryOne.bind(db);
      db.queryAll = async () => {
        throw Object.assign(new Error("SECRET_SQL_LIBSQL_TOKEN_123"), { code: "SQLITE_IOERR" });
      };
      try {
        for (const ep of ["/api/cart", "/api/orders", "/api/restaurants", "/api/chat/history", "/api/cuisines"]) {
          const r = await fetch(`${baseUrl}${ep}`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          assert.equal(r.status, 500, `Expected 500 for ${ep}`);
          const text = await r.text();
          assert.ok(!text.includes("SECRET_SQL_LIBSQL_TOKEN_123"), `Leaked secret on ${ep}`);
          assert.match(text, /Internal server error/);
        }
      } finally {
        db.queryAll = origQueryAll;
      }

      // /orders/:id/stream DB error -> 500 (not 404) and redacted
      db.queryOne = async (sql, args) => {
        if (/FROM orders/i.test(sql)) {
          throw Object.assign(new Error("STREAM_DB_SECRET_XYZ"), { code: "ECONNRESET" });
        }
        return origQueryOne(sql, args);
      };
      try {
        const r = await fetch(`${baseUrl}/api/orders/ORD-ANY/stream`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(r.status, 500);
        const text = await r.text();
        assert.ok(!text.includes("STREAM_DB_SECRET_XYZ"));
      } finally {
        db.queryOne = origQueryOne;
      }

      // Non-existent order on /stream -> 404
      const r404 = await fetch(`${baseUrl}/api/orders/ORD-NOPE/stream`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(r404.status, 404);

      // Already-terminal order (CANCELLED) closes SSE immediately!
      await addToCart(user, "D0001", 1);
      const prev = await previewOrder(user);
      const ord = await placeOrder(user, prev.confirmation_id);
      await updateOrderStatus(user, ord.id, "CANCELLED");

      const termRes = await fetch(`${baseUrl}/api/orders/${ord.id}/stream`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(termRes.status, 200);
      const termText = await termRes.text(); // resolves promptly only if stream closes!
      assert.match(termText, /"status":"CANCELLED"/);

      // Active order streams live updates and closes on DELIVERED
      await addToCart(user, "D0001", 1);
      const prev2 = await previewOrder(user);
      const ord2 = await placeOrder(user, prev2.confirmation_id);
      stopAllOrderSimulations();

      const livePromise = fetch(`${baseUrl}/api/orders/${ord2.id}/stream`, {
        headers: { Authorization: `Bearer ${token}` },
      }).then((r) => r.text());

      await new Promise((r) => setTimeout(r, 80));
      await updateOrderStatus(user, ord2.id, "ACCEPTED");
      await updateOrderStatus(user, ord2.id, "PREPARING");
      await updateOrderStatus(user, ord2.id, "OUT_FOR_DELIVERY");
      await updateOrderStatus(user, ord2.id, "DELIVERED");

      const liveText = await livePromise;
      assert.match(liveText, /"status":"PLACED"/);
      assert.match(liveText, /"status":"DELIVERED"/);
    });

    // Phase 1 regression: MCP executeTool redacts unexpected internal/DB errors while keeping 4xx errors
    await check("Phase 1 audit: MCP executeTool redacts DB errors and preserves 4xx client errors", async () => {
      CONFIG.DB_PATH = baseDb;
      resetDbForTests();
      const db = await getDb();
      const { user } = await createEvalUser({
        diet: "veg",
        allergens: [],
        city: "Bengaluru",
        budget: 500,
      });
      const notFound = await executeTool(user, "track_order", { order_id: "ORD-NOPE" });
      assert.equal(notFound.isError, true);
      assert.match(JSON.stringify(notFound.data), /not found/i);

      const origQueryOne = db.queryOne.bind(db);
      db.queryOne = async () => {
        throw Object.assign(new Error("MCP_LEAK_SECRET_SQL"), { code: "SQLITE_IOERR" });
      };
      try {
        const dbErr = await executeTool(user, "track_order", { order_id: "ORD-ANY" });
        assert.equal(dbErr.isError, true);
        const raw = JSON.stringify(dbErr.data);
        assert.ok(!raw.includes("MCP_LEAK_SECRET_SQL"), "Must not leak raw DB error in MCP tool response");
        assert.match(raw, /Internal tool error/);
      } finally {
        db.queryOne = origQueryOne;
      }
    });

    // Issue #15: .env.example documents Turso & ORDER_STEP_SECONDS with empty placeholders
    await check("Issue #15: backend/.env.example documents Turso and ORDER_STEP_SECONDS safely", () => {
      const envExample = fs.readFileSync(
        path.resolve(__dirname, "..", ".env.example"),
        "utf8"
      );
      assert.match(envExample, /^TURSO_DATABASE_URL=\s*$/m);
      assert.match(envExample, /^TURSO_AUTH_TOKEN=\s*$/m);
      assert.match(envExample, /^ORDER_STEP_SECONDS=12\s*$/m);
      assert.match(envExample, /DB_PATH=/);
    });
  } finally {
    stopAllOrderSimulations();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    resetDbForTests();
    CONFIG.IS_PROD = prevIsProd;
    CONFIG.DB_PATH = prevDbPath;
    CONFIG.TURSO_DATABASE_URL = prevTursoUrl;
    CONFIG.TURSO_AUTH_TOKEN = prevTursoToken;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup locks
    }
  }

  console.log(`\nSummary: ${passed}/${passed + failed} PASSED, ${failed} FAILED\n`);
  if (failed > 0) process.exit(1);
}

void main();
