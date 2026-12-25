import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type * as mcpServerTypes from "../src/mcp/server";
import type { CONFIG as ConfigType } from "../src/config";
import type { getDb as GetDbType, resetDbForTests as ResetDbType } from "../src/db";
import type { createApp as CreateAppType } from "../src/server";
import type { createEvalUser as CreateEvalUserType } from "../src/services/authService";

// Load compiled CommonJS build consistently so stubbed module exports and DB instances share one module graph.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { CONFIG } = require("../dist/src/config") as { CONFIG: typeof ConfigType };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getDb, resetDbForTests } = require("../dist/src/db") as {
  getDb: typeof GetDbType;
  resetDbForTests: typeof ResetDbType;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const cjsMcpServer = require("../dist/src/mcp/server") as {
  handleMcpRequest: typeof mcpServerTypes.handleMcpRequest;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createApp } = require("../dist/src/server") as { createApp: typeof CreateAppType };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createEvalUser } = require("../dist/src/services/authService") as {
  createEvalUser: typeof CreateEvalUserType;
};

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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "twiggy-mcp-err-"));
  const tmpDb = path.join(tmpDir, "mcp_err.db");

  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  const origHandleMcpRequest = cjsMcpServer.handleMcpRequest;
  const setMcpHandler = (fn: typeof mcpServerTypes.handleMcpRequest) => {
    cjsMcpServer.handleMcpRequest = fn;
  };
  const restoreMcpHandler = () => {
    cjsMcpServer.handleMcpRequest = origHandleMcpRequest;
  };

  let server: http.Server | null = null;
  console.log("\nRunning /mcp async error-forwarding tests...\n");

  try {
    CONFIG.IS_PROD = false;
    CONFIG.DB_PATH = tmpDb;
    CONFIG.TURSO_DATABASE_URL = "";
    CONFIG.TURSO_AUTH_TOKEN = "";
    resetDbForTests();

    const db = await getDb();
    const { token } = await createEvalUser({
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
      budget: 500,
    });

    const app = await createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const mcpBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

    await check("1. Normal MCP request succeeds", async () => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
        },
        body: mcpBody,
      });
      assert.equal(res.status, 200);
    });

    await check("2. MCP auth failure retains 401 JSON-RPC -32001", async () => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer invalid-token",
        },
        body: mcpBody,
      });
      assert.equal(res.status, 401);
      const body = (await res.json()) as { error?: { code?: number } };
      assert.equal(body.error?.code, -32001);
    });

    await check("3. MCP internal handled DB error retains 500 JSON-RPC -32603", async () => {
      const origQueryOne = db.queryOne.bind(db);
      db.queryOne = async () => {
        throw Object.assign(new Error("DB_BOOM_SECRET"), { code: "SQLITE_ERROR" });
      };
      try {
        const res = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
          },
          body: mcpBody,
        });
        assert.equal(res.status, 500);
        const text = await res.text();
        assert.ok(!text.includes("DB_BOOM_SECRET"));
        assert.deepEqual(JSON.parse(text), {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal MCP server error" },
          id: null,
        });
      } finally {
        db.queryOne = origQueryOne;
      }
    });

    await check("4. Unexpected async rejection reaches Express error handler (no unhandled rejection, sanitized)", async () => {
      setMcpHandler(async () => {
        throw Object.assign(
          new Error("Unexpected crash at libsql://secret-db?authToken=LEAK_TOKEN"),
          { code: "UNEXPECTED_BOOM" }
        );
      });
      try {
        const res = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: mcpBody,
        });
        assert.equal(res.status, 500);
        const text = await res.text();
        assert.ok(!text.includes("LEAK_TOKEN"), "Must not leak secret token");
        assert.ok(!text.includes("secret-db"), "Must not leak DB host");
        assert.ok(!text.includes("UNEXPECTED_BOOM"), "Must not leak internal error code");
        assert.deepEqual(JSON.parse(text), {
          error: "Internal server error",
          code: "INTERNAL_ERROR",
        });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(unhandledRejections.length, 0, "No unhandledRejection allowed");
      } finally {
        restoreMcpHandler();
      }
    });

    await check("5. Unexpected synchronous throw reaches Express error handler cleanly", async () => {
      setMcpHandler(() => {
        throw new Error("SYNC_BOOM_SECRET");
      });
      try {
        const res = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: mcpBody,
        });
        assert.equal(res.status, 500);
        const text = await res.text();
        assert.ok(!text.includes("SYNC_BOOM_SECRET"));
        assert.deepEqual(JSON.parse(text), {
          error: "Internal server error",
          code: "INTERNAL_ERROR",
        });
      } finally {
        restoreMcpHandler();
      }
    });

    await check("6. Unexpected rejection after headers sent does not send duplicate response or reject unhandled", async () => {
      setMcpHandler(async (_req, res) => {
        res.status(200).setHeader("Content-Type", "application/json");
        res.write('{"partial":true}');
        throw Object.assign(new Error("STREAM_CRASH_AFTER_HEADERS"), {
          code: "STREAM_FAIL",
        });
      });
      try {
        const res = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: mcpBody,
        });
        assert.equal(res.status, 200);
        const text = await res.text();
        assert.equal(text, '{"partial":true}');
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(unhandledRejections.length, 0, "No unhandledRejection allowed");
      } finally {
        restoreMcpHandler();
      }
    });
  } finally {
    process.off("unhandledRejection", onUnhandled);
    restoreMcpHandler();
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
