import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertProductionJwtSecret,
  resolveJwtSecret,
} from "../src/config";

interface TestResult {
  name: string;
  passed: boolean;
  detail: string;
}

const results: TestResult[] = [];

function runTest(name: string, fn: () => string): void {
  try {
    const detail = fn();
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

function runSubprocess(
  extraEnv: Record<string, string | undefined>,
  script: string,
  cwdOverride?: string
) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const backendRoot = path.resolve(__dirname, "..");
  return spawnSync(process.execPath, [require.resolve("tsx/cli"), "-e", script], {
    cwd: cwdOverride ?? backendRoot,
    env,
    encoding: "utf8",
    timeout: 15_000,
  });
}

function main(): void {
  const knownDevDefault = "twiggy-genie-dev-secret-change-in-prod";
  const strongSecret = crypto.randomBytes(32).toString("base64"); // 44 chars, Render-compatible

  runTest("1. Development preserves fallback and custom JWT_SECRET", () => {
    assert.equal(resolveJwtSecret(undefined, false), knownDevDefault);
    assert.equal(resolveJwtSecret("", false), knownDevDefault);
    assert.equal(resolveJwtSecret("   ", false), knownDevDefault);
    assert.equal(resolveJwtSecret("my-local-dev-key", false), "my-local-dev-key");
    return "Missing/empty/whitespace fall back in dev; custom dev secret preserved";
  });

  runTest("2. Production rejects missing, empty, and whitespace JWT_SECRET", () => {
    for (const bad of [undefined, "", "   ", "\t\n"]) {
      assert.throws(
        () => resolveJwtSecret(bad, true),
        /JWT_SECRET environment variable is required in production/
      );
    }
    return "Rejected undefined, empty, spaces, and tab/newline";
  });

  runTest("3. Production rejects default and weak placeholders without leaking values", () => {
    const weakValues = [
      knownDevDefault,
      knownDevDefault.toUpperCase(),
      "secret",
      "changeme",
      "change-me",
      "dev-secret",
      "jwt-secret",
      "test-secret",
      "your-secret-here",
    ];
    for (const weak of weakValues) {
      let caught = "";
      try {
        resolveJwtSecret(weak, true);
        assert.fail(`Expected rejection for weak secret length=${weak.length}`);
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      assert.match(caught, /default or placeholder value/i);
      assert.ok(!caught.includes(weak), "Error message must not expose secret value");
    }
    return `Rejected ${weakValues.length} default/weak placeholders with zero value leakage`;
  });

  runTest("4. Production rejects short secrets (<32 chars) without leaking values", () => {
    const shortSecret = "AbCdEfGhIjKlMnOpQrStUvWxYz12345"; // 31 chars
    let caught = "";
    try {
      assertProductionJwtSecret(shortSecret, true);
      assert.fail("Expected rejection for 31-char secret");
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }
    assert.match(caught, /at least 32 characters/i);
    assert.ok(!caught.includes(shortSecret), "Error message must not expose secret value");
    return "Rejected 31-char secret cleanly without leaking secret";
  });

  runTest("5. Production accepts strong >=32 char secret (Render generateValue format)", () => {
    assert.equal(resolveJwtSecret(strongSecret, true), strongSecret);
    assert.doesNotThrow(() => assertProductionJwtSecret(strongSecret, true));
    return `Accepted ${strongSecret.length}-char base64 random secret`;
  });

  runTest("6. Subprocess production startup fails with missing JWT_SECRET", () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "twiggy-jwt-env-"));
    try {
      const serverPath = path.resolve(__dirname, "../src/server.ts").replace(/\\/g, "/");
      const proc = runSubprocess(
        { NODE_ENV: "production", JWT_SECRET: undefined },
        `import "${serverPath}";`,
        emptyDir
      );
      assert.notEqual(proc.status, 0, "Expected non-zero exit code");
      const out = `${proc.stdout}${proc.stderr}`;
      assert.match(out, /JWT_SECRET environment variable is required in production/i);
      return `Exited with status ${proc.status} and clear error (isolated empty cwd)`;
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  runTest("7. Subprocess production startup fails with default JWT_SECRET without leaking it", () => {
    const proc = runSubprocess(
      { NODE_ENV: "production", JWT_SECRET: knownDevDefault },
      'import "./src/server.ts";'
    );
    assert.notEqual(proc.status, 0, "Expected non-zero exit code");
    const out = `${proc.stdout}${proc.stderr}`;
    assert.match(out, /default or placeholder value/i);
    assert.ok(!out.includes(knownDevDefault), "Output must not leak JWT_SECRET");
    return `Exited with status ${proc.status} with zero secret leakage`;
  });

  runTest("8. Subprocess production config accepts valid strong JWT_SECRET", () => {
    const proc = runSubprocess(
      { NODE_ENV: "production", JWT_SECRET: strongSecret },
      'import { CONFIG } from "./src/config.ts"; console.log("OK:" + CONFIG.IS_PROD + ":" + (CONFIG.JWT_SECRET.length >= 32));'
    );
    assert.equal(proc.status, 0, `Expected exit 0, got ${proc.status}: ${proc.stderr}`);
    assert.match(proc.stdout, /OK:true:true/);
    assert.ok(!proc.stdout.includes(strongSecret), "Must not print secret");
    return "Loaded production config cleanly without printing secret";
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  console.log(`\nSummary: ${passed}/${results.length} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main();
