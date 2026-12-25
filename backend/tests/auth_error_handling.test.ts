import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import jwt from "jsonwebtoken";
import { CONFIG } from "../src/config";
import { getDb, resetDbForTests } from "../src/db";
import { authenticateUserFromToken } from "../src/middleware/auth";
import { createApp } from "../src/server";
import { createEvalUser, signToken } from "../src/services/authService";

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void>) {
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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "twiggy-auth-err-"));
  const tmpDb = path.join(tmpDir, "auth_err.db");

  let server: http.Server | null = null;
  console.log("\nRunning authentication error-handling regression tests...\n");

  try {
    CONFIG.IS_PROD = false;
    CONFIG.DB_PATH = tmpDb;
    CONFIG.TURSO_DATABASE_URL = "";
    CONFIG.TURSO_AUTH_TOKEN = "";
    resetDbForTests();

    const db = await getDb();
    const { user, token } = await createEvalUser({
      diet: "veg",
      allergens: ["peanut"],
      city: "Bengaluru",
      budget: 500,
    });
    const expiredToken = jwt.sign({ userId: user.id }, CONFIG.JWT_SECRET, {
      expiresIn: "-10s",
    });
    const deletedUserToken = signToken("usr_does_not_exist");

    const app = await createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const mcpBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });

    await check("1. Missing token returns 401 on REST and MCP", async () => {
      const rRest = await fetch(`${baseUrl}/api/auth/profile`);
      assert.equal(rRest.status, 401);
      const restJson = (await rRest.json()) as { code?: string };
      assert.equal(restJson.code, "AUTH_REQUIRED");

      const rMcp = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: mcpBody,
      });
      assert.equal(rMcp.status, 401);
      const mcpJson = (await rMcp.json()) as { error?: { code?: number } };
      assert.equal(mcpJson.error?.code, -32001);
    });

    await check("2. Invalid/malformed token returns 401 on REST and MCP", async () => {
      assert.equal(await authenticateUserFromToken("not-a-valid-jwt"), null);

      const rRest = await fetch(`${baseUrl}/api/auth/profile`, {
        headers: { Authorization: "Bearer not-a-valid-jwt" },
      });
      assert.equal(rRest.status, 401);
      assert.equal(((await rRest.json()) as { code?: string }).code, "INVALID_TOKEN");

      const rMcp = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer not-a-valid-jwt",
        },
        body: mcpBody,
      });
      assert.equal(rMcp.status, 401);
      assert.equal(((await rMcp.json()) as { error?: { code?: number } }).error?.code, -32001);
    });

    await check("3. Expired token returns 401 on REST and MCP", async () => {
      assert.equal(await authenticateUserFromToken(expiredToken), null);

      const rRest = await fetch(`${baseUrl}/api/auth/profile`, {
        headers: { Authorization: `Bearer ${expiredToken}` },
      });
      assert.equal(rRest.status, 401);
      assert.equal(((await rRest.json()) as { code?: string }).code, "INVALID_TOKEN");

      const rMcp = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${expiredToken}`,
        },
        body: mcpBody,
      });
      assert.equal(rMcp.status, 401);
      assert.equal(((await rMcp.json()) as { error?: { code?: number } }).error?.code, -32001);
    });

    await check("4. Valid token for non-existent user still returns 401", async () => {
      assert.equal(await authenticateUserFromToken(deletedUserToken), null);

      const rRest = await fetch(`${baseUrl}/api/auth/profile`, {
        headers: { Authorization: `Bearer ${deletedUserToken}` },
      });
      assert.equal(rRest.status, 401);
      assert.equal(((await rRest.json()) as { code?: string }).code, "INVALID_TOKEN");

      const rMcp = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${deletedUserToken}`,
        },
        body: mcpBody,
      });
      assert.equal(rMcp.status, 401);
    });

    await check("5. Valid token with working DB succeeds on REST and MCP", async () => {
      const resolved = await authenticateUserFromToken(token);
      assert.equal(resolved?.id, user.id);

      const rRest = await fetch(`${baseUrl}/api/auth/profile`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(rRest.status, 200);
      const restJson = (await rRest.json()) as { user?: { id: string } };
      assert.equal(restJson.user?.id, user.id);

      const rMcp = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
        },
        body: mcpBody,
      });
      assert.equal(rMcp.status, 200);
    });

    await check("6. DB query failure returns 500 (not 401) and leaks no internals", async () => {
      const origQueryOne = db.queryOne.bind(db);
      const secretMsg = "SQLITE_ERROR: SELECT * FROM users failed at libsql://secret-host?authToken=TOP_SECRET_TOKEN";
      db.queryOne = async () => {
        throw Object.assign(new Error(secretMsg), { code: "SQLITE_ERROR" });
      };
      try {
        await assert.rejects(() => authenticateUserFromToken(token), /SQLITE_ERROR/);

        const rRest = await fetch(`${baseUrl}/api/auth/profile`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(rRest.status, 500);
        const restBody = await rRest.text();
        assert.ok(!restBody.includes("SQLITE_ERROR"), "Must not leak DB error code message");
        assert.ok(!restBody.includes("TOP_SECRET_TOKEN"), "Must not leak secrets");
        assert.ok(!restBody.includes("secret-host"), "Must not leak DB host");
        assert.ok(!restBody.includes(token), "Must not leak bearer token");
        assert.deepEqual(JSON.parse(restBody), {
          error: "Internal server error",
          code: "INTERNAL_ERROR",
        });

        const rMcp = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
          },
          body: mcpBody,
        });
        assert.equal(rMcp.status, 500);
        const mcpBodyText = await rMcp.text();
        assert.ok(!mcpBodyText.includes("SQLITE_ERROR"), "MCP must not leak DB error");
        assert.ok(!mcpBodyText.includes("TOP_SECRET_TOKEN"), "MCP must not leak secrets");
        assert.ok(!mcpBodyText.includes("secret-host"), "MCP must not leak DB host");
        assert.ok(!mcpBodyText.includes(token), "MCP must not leak bearer token");
        assert.deepEqual(JSON.parse(mcpBodyText), {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal MCP server error" },
          id: null,
        });
      } finally {
        db.queryOne = origQueryOne;
      }
    });

    await check("7. DB connection failure returns 500 (not 401) and leaks no internals", async () => {
      const origQueryOne = db.queryOne.bind(db);
      db.queryOne = async () => {
        throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.42:8080 bearer=LEAKED"), {
          code: "ECONNREFUSED",
        });
      };
      try {
        await assert.rejects(() => authenticateUserFromToken(token), /ECONNREFUSED/);

        const rRest = await fetch(`${baseUrl}/api/auth/profile`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(rRest.status, 500);
        const restBody = await rRest.text();
        assert.ok(!restBody.includes("ECONNREFUSED"));
        assert.ok(!restBody.includes("10.0.0.42"));
        assert.ok(!restBody.includes("LEAKED"));

        const rMcp = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
          },
          body: mcpBody,
        });
        assert.equal(rMcp.status, 500);
        const mcpBodyText = await rMcp.text();
        assert.ok(!mcpBodyText.includes("ECONNREFUSED"));
        assert.ok(!mcpBodyText.includes("10.0.0.42"));
        assert.ok(!mcpBodyText.includes("LEAKED"));
      } finally {
        db.queryOne = origQueryOne;
      }
    });
  } finally {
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
