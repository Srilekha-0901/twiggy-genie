import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { CONFIG } from "../src/config";
import { getDb, resetDbForTests } from "../src/db";
import { createApp, parseAllowedOrigins } from "../src/server";
import { getOrCreateDemoUser } from "../src/services/authService";
import { createGroupOrder } from "../src/services/groupOrderService";
import {
  getPrimaryFrontendOrigin,
  normalizeOrigin,
  parseOriginConfig,
} from "../src/utils/cors";

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>) {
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

async function withServer(
  envOverrides: { isProd: boolean; frontendOrigin: string },
  fn: (baseUrl: string) => Promise<void>
) {
  const prevIsProd = CONFIG.IS_PROD;
  const prevOrigin = CONFIG.FRONTEND_ORIGIN;
  let server: http.Server | null = null;
  try {
    CONFIG.IS_PROD = envOverrides.isProd;
    CONFIG.FRONTEND_ORIGIN = envOverrides.frontendOrigin;

    const app = await createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    CONFIG.IS_PROD = prevIsProd;
    CONFIG.FRONTEND_ORIGIN = prevOrigin;
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
  }
}

async function main() {
  const prevIsProd = CONFIG.IS_PROD;
  const prevOrigin = CONFIG.FRONTEND_ORIGIN;
  const prevDbPath = CONFIG.DB_PATH;
  const prevTursoUrl = CONFIG.TURSO_DATABASE_URL;
  const prevTursoToken = CONFIG.TURSO_AUTH_TOKEN;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "twiggy-cors-"));
  const tmpDb = path.join(tmpDir, "cors_test.db");

  console.log("\nRunning CORS & share_url security regression tests...\n");

  try {
    // Initialize an isolated temporary SQLite DB in development mode before toggling
    // CONFIG.IS_PROD = true for CORS tests 11-13 (keeps Issue #2 prod validation intact).
    CONFIG.IS_PROD = false;
    CONFIG.DB_PATH = tmpDb;
    CONFIG.TURSO_DATABASE_URL = "";
    CONFIG.TURSO_AUTH_TOKEN = "";
    resetDbForTests();
    await getDb();

  await check("1. Empty origin fails closed in prod and allows dev wildcard", () => {
    assert.deepEqual(parseAllowedOrigins("", true), []);
    assert.equal(parseAllowedOrigins("", false), "*");
    assert.equal(getPrimaryFrontendOrigin(""), undefined);
  });

  await check("2. Wildcard origin '*' fails closed in prod and allows dev wildcard", () => {
    assert.deepEqual(parseAllowedOrigins("*", true), []);
    assert.equal(parseAllowedOrigins("*", false), "*");
    assert.equal(getPrimaryFrontendOrigin("*"), undefined);
    const prodResult = parseOriginConfig("*", { isProd: true });
    assert.equal(prodResult.allowAll, false);
    assert.deepEqual(prodResult.invalidEntries, ["*"]);
  });

  await check("3. Invalid URLs are rejected and never fall back to wildcard", () => {
    for (const raw of ["not-a-url", "app.vercel.app", "://broken", ", , "]) {
      assert.deepEqual(parseAllowedOrigins(raw, true), []);
      assert.deepEqual(parseAllowedOrigins(raw, false), []);
      assert.equal(getPrimaryFrontendOrigin(raw), undefined);
    }
  });

  await check("4. Non-HTTP(S) protocols (javascript:, data:, file:, ftp:) are rejected", () => {
    for (const raw of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "ftp://example.com",
    ]) {
      assert.equal(normalizeOrigin(raw), null);
      assert.deepEqual(parseAllowedOrigins(raw, true), []);
      assert.deepEqual(parseAllowedOrigins(raw, false), []);
      assert.equal(getPrimaryFrontendOrigin(raw), undefined);
    }
  });

  await check("5. Wildcard subdomain URLs (including percent-encoded) are rejected", () => {
    for (const raw of [
      "https://*.vercel.app",
      "https://preview.*.example.com",
      "https://%2a.vercel.app",
      "http://localhost:*",
    ]) {
      assert.equal(normalizeOrigin(raw), null);
      assert.deepEqual(parseAllowedOrigins(raw, true), []);
      assert.deepEqual(parseAllowedOrigins(raw, false), []);
      assert.equal(getPrimaryFrontendOrigin(raw), undefined);
    }
  });

  await check("6. Multiple valid HTTP/HTTPS comma-separated origins are supported", () => {
    const raw =
      "https://app.vercel.app, https://staging.example.com, http://localhost:3000";
    assert.deepEqual(parseAllowedOrigins(raw, true), [
      "https://app.vercel.app",
      "https://staging.example.com",
      "http://localhost:3000",
    ]);
    assert.equal(getPrimaryFrontendOrigin(raw), "https://app.vercel.app");
  });

  await check("7. Duplicate origins are normalized and deduplicated", () => {
    const raw =
      "https://app.vercel.app, https://app.vercel.app/, https://APP.VERCEL.APP:443, https://app.vercel.app/some/path";
    assert.deepEqual(parseAllowedOrigins(raw, true), ["https://app.vercel.app"]);
  });

  await check("8. Trailing slashes are stripped consistently", () => {
    assert.deepEqual(parseAllowedOrigins("https://twiggy.vercel.app///", true), [
      "https://twiggy.vercel.app",
    ]);
    assert.equal(
      getPrimaryFrontendOrigin("https://twiggy.vercel.app///"),
      "https://twiggy.vercel.app"
    );
  });

  await check("9. Localhost origins work in both dev and explicit allowlists", () => {
    assert.deepEqual(
      parseAllowedOrigins("http://localhost:3000/, http://127.0.0.1:3000", false),
      ["http://localhost:3000", "http://127.0.0.1:3000"]
    );
    assert.deepEqual(
      parseAllowedOrigins("http://localhost:3000/", true),
      ["http://localhost:3000"]
    );
  });

  await check("10. Mixed valid and invalid entries retain only valid origins and report invalid ones", () => {
    const res = parseOriginConfig(
      "*, javascript:alert(1), https://*.vercel.app, https://good.vercel.app/, data:text/plain;base64,aGVsbG8=",
      { isProd: true }
    );
    assert.equal(res.allowAll, false);
    assert.deepEqual(res.origins, ["https://good.vercel.app"]);
    assert.ok(res.invalidEntries.includes("*"));
    assert.ok(res.invalidEntries.includes("javascript:alert(1)"));
    assert.ok(res.invalidEntries.includes("https://*.vercel.app"));
  });

  await check("11. HTTP prod CORS: missing FRONTEND_ORIGIN rejects browser Origin (403) while allowing no-Origin health check (200)", async () => {
    await withServer({ isProd: true, frontendOrigin: "" }, async (base) => {
      const noOrigin = await fetch(`${base}/health`);
      assert.equal(noOrigin.status, 200);

      const withOrigin = await fetch(`${base}/health`, {
        headers: { Origin: "https://evil.example.com" },
      });
      assert.equal(withOrigin.status, 403);
      assert.equal(withOrigin.headers.get("access-control-allow-origin"), null);
      const body = (await withOrigin.json()) as { code?: string };
      assert.equal(body.code, "CORS_ORIGIN_DENIED");
    });
  });

  await check("12. HTTP prod CORS: wildcard / invalid / wildcard-subdomain FRONTEND_ORIGIN fails closed", async () => {
    for (const bad of ["*", "not-a-url", "javascript:alert(1)", "https://*.vercel.app"]) {
      await withServer({ isProd: true, frontendOrigin: bad }, async (base) => {
        const res = await fetch(`${base}/health`, {
          headers: { Origin: "https://evil.example.com" },
        });
        assert.equal(res.status, 403, `Expected 403 for FRONTEND_ORIGIN=${bad}`);
        assert.equal(res.headers.get("access-control-allow-origin"), null);
      });
    }
  });

  await check("13. HTTP prod CORS: allows configured normalized origins (case-insensitive) and rejects others", async () => {
    await withServer(
      {
        isProd: true,
        frontendOrigin: "https://twiggy.vercel.app/, http://localhost:3000/",
      },
      async (base) => {
        const ok1 = await fetch(`${base}/health`, {
          headers: { Origin: "https://TWIGGY.VERCEL.APP" },
        });
        assert.equal(ok1.status, 200);
        assert.equal(
          ok1.headers.get("access-control-allow-origin"),
          "https://TWIGGY.VERCEL.APP"
        );
        assert.equal(ok1.headers.get("access-control-allow-credentials"), "true");

        const ok2 = await fetch(`${base}/health`, {
          headers: { Origin: "http://localhost:3000" },
        });
        assert.equal(ok2.status, 200);

        const denied = await fetch(`${base}/health`, {
          headers: { Origin: "https://evil.example.com" },
        });
        assert.equal(denied.status, 403);
        assert.equal(denied.headers.get("access-control-allow-origin"), null);
      }
    );
  });

  await check("14. Group order share_url uses validated origin only and omits invalid/wildcard origins", async () => {
    const prevOrigin = CONFIG.FRONTEND_ORIGIN;
    try {
      const { user } = await getOrCreateDemoUser();

      CONFIG.FRONTEND_ORIGIN = "https://twiggy.vercel.app///";
      const validGroup = await createGroupOrder(user, { title: "Valid Share URL" });
      assert.equal(
        validGroup.share_url,
        `https://twiggy.vercel.app${validGroup.share_path}`
      );

      for (const bad of ["", "*", "invalid", "javascript:alert(1)", "https://*.vercel.app"]) {
        CONFIG.FRONTEND_ORIGIN = bad;
        const badGroup = await createGroupOrder(user, { title: `Bad ${bad}` });
        assert.equal(
          badGroup.share_url,
          undefined,
          `Expected undefined share_url for FRONTEND_ORIGIN=${bad}`
        );
      }

      CONFIG.FRONTEND_ORIGIN = "*, https://*.vercel.app, https://primary.vercel.app/";
      const mixedGroup = await createGroupOrder(user, { title: "Mixed Share URL" });
      assert.equal(
        mixedGroup.share_url,
        `https://primary.vercel.app${mixedGroup.share_path}`
      );
    } finally {
      CONFIG.FRONTEND_ORIGIN = prevOrigin;
    }
  });

  console.log(`\nSummary: ${passed}/${passed + failed} PASSED, ${failed} FAILED`);
  } finally {
    resetDbForTests();
    CONFIG.IS_PROD = prevIsProd;
    CONFIG.FRONTEND_ORIGIN = prevOrigin;
    CONFIG.DB_PATH = prevDbPath;
    CONFIG.TURSO_DATABASE_URL = prevTursoUrl;
    CONFIG.TURSO_AUTH_TOKEN = prevTursoToken;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore transient Windows cleanup locks
    }
  }
  if (failed > 0) process.exit(1);
}

void main();
