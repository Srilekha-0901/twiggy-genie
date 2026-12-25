import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import { CONFIG } from "../src/config";
import { resetDbForTests } from "../src/db";
import { createRateLimiter, resetAllRateLimiters } from "../src/middleware/rateLimit";
import { createApp } from "../src/server";

interface TestResult {
  name: string;
  passed: boolean;
  detail: string;
}

const results: TestResult[] = [];

async function runTest(name: string, fn: () => Promise<string> | string): Promise<void> {
  try {
    const detail = await fn();
    results.push({ name, passed: true, detail });
    console.log(`[PASS] ${name}`);
    console.log(`       ${detail}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name, passed: false, detail });
    console.error(`[FAIL] ${name}`);
    console.error(`       ${detail}`);
  }
}

async function withServer(
  app: express.Express,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function main(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "twiggy-ratelimit-"));
  const origDbPath = CONFIG.DB_PATH;
  CONFIG.DB_PATH = path.join(tmpDir, "rate_limit.db");
  resetDbForTests();

  try {
    // 1. Unit test: normal requests, headers, 429 enforcement, and sanitized response body
    await runTest("1. Allows normal requests, sets headers, returns safe 429 when exceeded", async () => {
      let nowMs = 1_700_000_000_000;
      const limiter = createRateLimiter({
        keyPrefix: "secret_internal_prefix_xyz",
        windowMs: 10_000,
        max: 3,
        message: "Too many test requests",
        now: () => nowMs,
      });

      const app = express();
      app.get("/t", limiter.middleware, (_req, res) => res.json({ ok: true }));

      await withServer(app, async (baseUrl) => {
        for (let i = 1; i <= 3; i++) {
          const r = await fetch(`${baseUrl}/t`);
          assert.equal(r.status, 200);
          assert.equal(r.headers.get("x-ratelimit-limit"), "3");
          assert.equal(r.headers.get("x-ratelimit-remaining"), String(3 - i));
          assert.ok(r.headers.get("x-ratelimit-reset"));
        }

        const blocked = await fetch(`${baseUrl}/t`);
        assert.equal(blocked.status, 429);
        assert.equal(blocked.headers.get("x-ratelimit-remaining"), "0");
        const retryAfter = Number(blocked.headers.get("retry-after"));
        assert.equal(retryAfter, 10);

        const body = (await blocked.json()) as Record<string, unknown>;
        assert.equal(body.code, "RATE_LIMITED");
        assert.equal(body.error, "Too many test requests");
        assert.equal(body.retry_after_seconds, 10);

        const serialized = JSON.stringify(body);
        assert.ok(!serialized.includes("secret_internal_prefix_xyz"));
        assert.ok(!serialized.includes("127.0.0.1"));
        assert.ok(!serialized.includes("stack"));
      });
      return "3/3 allowed with headers; 4th returned 429 RATE_LIMITED with Retry-After=10 and sanitized body";
    });

    // 2. Unit test: window reset behavior
    await runTest("2. Resets bucket cleanly after window expires", async () => {
      let nowMs = 1_700_000_000_000;
      const limiter = createRateLimiter({
        keyPrefix: "reset_test",
        windowMs: 5_000,
        max: 2,
        now: () => nowMs,
      });

      const app = express();
      app.get("/r", limiter.middleware, (_req, res) => res.json({ ok: true }));

      await withServer(app, async (baseUrl) => {
        assert.equal((await fetch(`${baseUrl}/r`)).status, 200);
        assert.equal((await fetch(`${baseUrl}/r`)).status, 200);
        assert.equal((await fetch(`${baseUrl}/r`)).status, 429);

        // Still inside window
        nowMs += 4_999;
        assert.equal((await fetch(`${baseUrl}/r`)).status, 429);

        // Exactly at expiry boundary -> reset
        nowMs += 1;
        const afterReset = await fetch(`${baseUrl}/r`);
        assert.equal(afterReset.status, 200);
        assert.equal(afterReset.headers.get("x-ratelimit-remaining"), "1");
      });
      return "Blocked inside window, reset immediately at window expiry (remaining=1)";
    });

    // 3. Unit test: memory bound eviction via maxEntries
    await runTest("3. Enforces maxEntries cap without leaking buckets", async () => {
      let nowMs = 1_700_000_000_000;
      const limiter = createRateLimiter({
        keyPrefix: "cap_test",
        windowMs: 60_000,
        max: 5,
        maxEntries: 3,
        keyGenerator: (req) => String(req.query.k || "default"),
        now: () => nowMs,
      });

      const app = express();
      app.get("/c", limiter.middleware, (_req, res) => res.json({ ok: true }));

      await withServer(app, async (baseUrl) => {
        for (let i = 1; i <= 10; i++) {
          const r = await fetch(`${baseUrl}/c?k=client-${i}`);
          assert.equal(r.status, 200);
          assert.ok(limiter.size() <= 3, `Expected size <= 3, got ${limiter.size()}`);
        }
      });
      return "Tracked keys stayed bounded at <= 3 across 10 unique clients";
    });

    // 4. Unit test: per-client isolation
    await runTest("4. Isolates rate-limit buckets per client key", async () => {
      const limiter = createRateLimiter({
        keyPrefix: "iso_test",
        windowMs: 60_000,
        max: 1,
        keyGenerator: (req) => String(req.headers["x-test-client"] || "default"),
      });

      const app = express();
      app.get("/i", limiter.middleware, (_req, res) => res.json({ ok: true }));

      await withServer(app, async (baseUrl) => {
        assert.equal(
          (await fetch(`${baseUrl}/i`, { headers: { "x-test-client": "A" } })).status,
          200
        );
        assert.equal(
          (await fetch(`${baseUrl}/i`, { headers: { "x-test-client": "A" } })).status,
          429
        );
        assert.equal(
          (await fetch(`${baseUrl}/i`, { headers: { "x-test-client": "B" } })).status,
          200
        );
      });
      return "Client A throttled (429) while Client B remained allowed (200)";
    });

    // 5. Integration test against real createApp()
    const app = await createApp();

    await runTest("5. Real app enforces auth rate limit (20/min) while keeping /health open", async () => {
      resetAllRateLimiters();
      await withServer(app, async (baseUrl) => {
        for (let i = 1; i <= 20; i++) {
          const r = await fetch(`${baseUrl}/api/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          });
          assert.equal(r.status, 400, `Expected 400 on attempt ${i}, got ${r.status}`);
          assert.equal(r.headers.get("x-ratelimit-limit"), "20");
        }

        const blocked = await fetch(`${baseUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        assert.equal(blocked.status, 429);
        const body = (await blocked.json()) as { code?: string };
        assert.equal(body.code, "RATE_LIMITED");
        const exposed = (blocked.headers.get("access-control-expose-headers") || "").toLowerCase();
        assert.ok(exposed.includes("retry-after"), "CORS must expose Retry-After header");
        assert.ok(exposed.includes("x-ratelimit-limit"), "CORS must expose X-RateLimit-Limit header");

        // /health must remain accessible
        const health = await fetch(`${baseUrl}/health`);
        assert.equal(health.status, 200);
      });
      return "Auth login throttled at req #21 (429); /health unaffected (200)";
    });

    await runTest("6. Real app rate-limits /api/chat and /mcp while preserving 401 auth", async () => {
      resetAllRateLimiters();
      await withServer(app, async (baseUrl) => {
        // Unauthenticated /api/chat returns 401 with rate-limit headers until cap (40)
        for (let i = 1; i <= 40; i++) {
          const r = await fetch(`${baseUrl}/api/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message: "hi" }),
          });
          assert.equal(r.status, 401, `Expected 401 on chat attempt ${i}, got ${r.status}`);
        }
        const chatBlocked = await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "hi" }),
        });
        assert.equal(chatBlocked.status, 429);

        // /mcp returns 401 with rate-limit headers until cap (120)
        const firstMcp = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
        });
        assert.equal(firstMcp.status, 401);
        assert.equal(firstMcp.headers.get("x-ratelimit-limit"), "120");
      });
      return "/api/chat preserves 401 then throttles at #41 (429); /mcp preserves 401 with limit=120";
    });
  } finally {
    resetAllRateLimiters();
    resetDbForTests();
    CONFIG.DB_PATH = origDbPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  console.log(`\nSummary: ${passed}/${results.length} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
