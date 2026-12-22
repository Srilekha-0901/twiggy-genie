import assert from "node:assert/strict";
import {
  buildGeminiContents,
  callGemini,
  fetchWithTimeoutAndRetry,
  type LlmMessage,
  type LlmTurnResult,
} from "../src/agent/llmProviders";
import {
  buildLlmMessagesWithContext,
  runGenieTurn,
} from "../src/agent/genieAgent";
import { createEvalUser } from "../src/services/authService";
import { getCart } from "../src/services/cartService";
import { getDb } from "../src/db";
import { stopAllOrderSimulations } from "../src/services/orderService";

interface TestResult {
  name: string;
  expected: string;
  actual: string;
  status: "PASS" | "FAIL";
}

async function run() {
  getDb();
  const results: TestResult[] = [];
  const originalFetch = globalThis.fetch;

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
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  try {
    // 1. Gemini parallel tool-call functionResponse batching
    await runCase(
      "1. Gemini batches consecutive functionResponse parts into ONE user turn",
      "Model turn has 2 functionCall parts; followed by 1 user turn with 2 functionResponse parts",
      async () => {
        const messages: LlmMessage[] = [
          { role: "system", content: "You are Genie." },
          { role: "user", content: "Check R001 and my cart" },
          {
            role: "assistant",
            content: "",
            tool_calls: [
              { id: "get_menu", name: "get_menu", args: { restaurant_id: "R001" } },
              { id: "view_cart", name: "view_cart", args: {} },
            ],
          },
          { role: "tool", tool_call_id: "get_menu", content: JSON.stringify({ dishes: 25 }) },
          { role: "tool", tool_call_id: "view_cart", content: JSON.stringify({ item_count: 0 }) },
        ];
        const contents = buildGeminiContents(messages);
        assert.equal(contents.length, 3, `Expected 3 turns (user, model, user), got ${contents.length}`);
        assert.equal(contents[0]!.role, "user");
        assert.equal(contents[1]!.role, "model");
        assert.equal((contents[1]!.parts as unknown[]).length, 2);
        assert.equal(contents[2]!.role, "user");
        const respParts = contents[2]!.parts as { functionResponse?: { name: string } }[];
        assert.equal(respParts.length, 2);
        assert.equal(respParts[0]!.functionResponse?.name, "get_menu");
        assert.equal(respParts[1]!.functionResponse?.name, "view_cart");
        return `3 turns: user -> model(2 functionCalls) -> user(2 batched functionResponses)`;
      }
    );

    // 2. Gemini sends key in x-goog-api-key header, NEVER in URL query string
    await runCase(
      "2. Gemini sends API key via x-goog-api-key header (mocked fetch)",
      "URL has no ?key= query param; x-goog-api-key header carries the key",
      async () => {
        let capturedUrl = "";
        let capturedHeader = "";
        const fakeKey = "test-fake-gemini-key-123456";
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          capturedUrl = String(input);
          const headers = new Headers(init?.headers);
          capturedHeader = headers.get("x-goog-api-key") || "";
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: "Mock reply" }] } }],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }) as typeof fetch;

        const res = await callGemini(
          fakeKey,
          "gemini-2.5-flash",
          [{ role: "user", content: "hi" }],
          { maxRetries: 0 }
        );
        assert.equal(capturedUrl.includes("?key="), false, "Key leaked into URL!");
        assert.equal(capturedUrl.includes(fakeKey), false, "Key leaked into URL!");
        assert.equal(capturedHeader, fakeKey);
        assert.equal(res.text, "Mock reply");
        return `URL clean (no ?key=); x-goog-api-key header set properly`;
      }
    );

    // 3. HTTP 429 retry/backoff succeeds on retry
    await runCase(
      "3. HTTP 429 triggers backoff retry and recovers (mocked fetch)",
      "1st attempt returns 429, 2nd attempt succeeds with 200",
      async () => {
        let attempts = 0;
        globalThis.fetch = (async () => {
          attempts++;
          if (attempts === 1) {
            return new Response("Rate limit exceeded", { status: 429 });
          }
          return new Response("ok", { status: 200 });
        }) as typeof fetch;

        const resp = await fetchWithTimeoutAndRetry(
          "https://mock.local/test",
          { method: "POST" },
          "MockLLM",
          "secret-key-xyz",
          { maxRetries: 2, retryBaseDelayMs: 10, timeoutMs: 2000 }
        );
        assert.equal(resp.status, 200);
        assert.equal(attempts, 2);
        return `Succeeded on attempt ${attempts} after HTTP 429`;
      }
    );

    // 4. Transient HTTP 503 retry/backoff succeeds on retry & secret redaction
    await runCase(
      "4. Transient 503 retries & error messages redact API keys (mocked fetch)",
      "503 retries cleanly; exhausted 500 error replaces key with [REDACTED]",
      async () => {
        let attempts = 0;
        const fakeKey = "super-secret-token-abc999";
        globalThis.fetch = (async () => {
          attempts++;
          return new Response(`Upstream failure near ${fakeKey}`, { status: 503 });
        }) as typeof fetch;

        let caughtMsg = "";
        try {
          await fetchWithTimeoutAndRetry(
            "https://mock.local/test",
            { method: "POST" },
            "MockLLM",
            fakeKey,
            { maxRetries: 1, retryBaseDelayMs: 5, timeoutMs: 2000 }
          );
        } catch (err) {
          caughtMsg = err instanceof Error ? err.message : String(err);
        }
        assert.equal(attempts, 2);
        assert.equal(caughtMsg.includes(fakeKey), false, "Secret leaked in error message!");
        assert.match(caughtMsg, /\[REDACTED\]/);
        return `Retried ${attempts}x on 503; secret redacted in error`;
      }
    );

    // 5. Request timeout via AbortSignal.timeout
    await runCase(
      "5. Request timeout cleanly aborts hung provider (mocked fetch)",
      "Throws timeout error quickly when fetch exceeds timeoutMs",
      async () => {
        globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
          return new Promise<Response>((_resolve, reject) => {
            // Keep the event loop alive like a real hung HTTP socket would
            const keepAlive = setTimeout(() => {}, 5000);
            init?.signal?.addEventListener("abort", () => {
              clearTimeout(keepAlive);
              const e = new Error("The operation was aborted due to timeout");
              e.name = "TimeoutError";
              reject(e);
            });
          });
        }) as typeof fetch;

        let caughtMsg = "";
        try {
          await fetchWithTimeoutAndRetry(
            "https://mock.local/hang",
            { method: "POST" },
            "MockLLM",
            "fake",
            { timeoutMs: 60, maxRetries: 1, retryBaseDelayMs: 5 }
          );
        } catch (err) {
          caughtMsg = err instanceof Error ? err.message : String(err);
        }
        assert.match(caughtMsg, /timed out/i);
        return `Aborted cleanly: "${caughtMsg}"`;
      }
    );

    // 6. Mid-loop LLM failure prevents duplicate cart mutations!
    await runCase(
      "6. Mid-loop LLM failure does NOT re-run fallback or duplicate cart items",
      "Step 1 adds 1x D0001, Step 2 throws 429 => cart has exactly 1x D0001 (NOT 2x), clean recovery reply",
      async () => {
        const { user } = createEvalUser({
          diet: "veg",
          allergens: [],
          city: "Bengaluru",
          budget: 500,
        });
        let step = 0;
        const mockCaller = async (): Promise<LlmTurnResult> => {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "tc1", name: "add_to_cart", args: { dish_id: "D0001", quantity: 1 } }],
              inputTokens: 10,
              outputTokens: 10,
              costUsd: 0,
              provider: "gemini",
              model: "gemini-2.5-flash",
            };
          }
          throw new Error("Gemini API error 429: Quota exceeded");
        };

        const out = await runGenieTurn(
          user,
          "order masala dosa under 400",
          {},
          { persist: true, forceProviderMode: "llm", llmCaller: mockCaller }
        );
        const cart = getCart(user);
        assert.equal(cart.item_count, 1, `Expected 1 item (no dup), got ${cart.item_count}`);
        assert.equal(cart.items[0]!.dish_id, "D0001");
        assert.match(out.reply, /without repeating any changes/i);
        assert.match(out.reply, /Mysore Masala Dosa/i);
        return `Cart has 1x D0001 (zero duplicate mutation); recovery reply summarized actual cart`;
      }
    );

    // 7. Zero-mutation LLM failure falls back cleanly to deterministic-mcp-v1
    await runCase(
      "7. Pre-mutation LLM failure falls back cleanly to deterministic engine",
      "Step 1 throws before any tool runs => deterministic fallback handles 'something nice' with clarifying ?",
      async () => {
        const { user } = createEvalUser({
          diet: "veg",
          allergens: [],
          city: "Bengaluru",
          budget: 500,
        });
        const mockCaller = async (): Promise<LlmTurnResult> => {
          throw new Error("Gemini API error 503: Unavailable");
        };
        const out = await runGenieTurn(
          user,
          "something nice",
          {},
          { persist: true, forceProviderMode: "llm", llmCaller: mockCaller }
        );
        assert.equal(out.provider, "fallback");
        assert.ok(out.reply.includes("?"));
        return `Fell back cleanly to ${out.provider}/${out.model} with clarifying question`;
      }
    );

    // 8. Confirmation ID & high-value flag continuity injected into live LLM context
    await runCase(
      "8. Active preview confirmation_id & high-value flag injected into LLM context",
      "System prompt includes confirmation_id, total, and requires_high_value_confirmation=true",
      async () => {
        const { user } = createEvalUser({
          diet: "veg",
          allergens: [],
          city: "Bengaluru",
          budget: 500,
        });
        const fakePreview = {
          confirmation_id: "conf_abc1234567890def",
          expires_at: "2099-01-01T00:00:00.000Z",
          cart: {
            user_id: user.id,
            items: [],
            item_count: 10,
            subtotal: 3430,
            tax: 171.5,
            delivery_fee: 0,
            total: 3601.5,
            eta_minutes: 25,
            restaurants: [],
            warnings: [],
            requires_high_value_confirmation: true,
            exceeds_budget: true,
          },
          delivery_address: user.address,
          city: user.city,
          requires_high_value_confirmation: true,
          high_value_threshold: 2000,
          exceeds_budget: true,
          user_budget: 500,
          warnings: [],
          message: "High value order",
        };
        const msgs = buildLlmMessagesWithContext(user, [], "yes", {
          lastPreview: fakePreview,
          highValueWarned: true,
        });
        const sys = msgs[0]!.content;
        assert.match(sys, /conf_abc1234567890def/);
        assert.match(sys, /3601\.5/);
        assert.match(sys, /requires_high_value_confirmation: true/);
        assert.match(sys, /bare "yes" must ask again/i);
        return `System prompt contains confirmation_id, ₹3601.5, and high-value guard rule`;
      }
    );

    // 9. High-value warning flag preserved across partial LLM failure after preview_order
    await runCase(
      "9. High-value flag preserved if LLM fails right after preview_order",
      "highValueWarned stays true & recovery reply includes confirmation_id + high-value warning",
      async () => {
        const { user } = createEvalUser({
          diet: "veg",
          allergens: [],
          city: "Bengaluru",
          budget: 500,
        });
        let step = 0;
        const mockCaller = async (): Promise<LlmTurnResult> => {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [
                { id: "tc1", name: "add_to_cart", args: { dish_id: "D0001", quantity: 7 } },
                { id: "tc2", name: "preview_order", args: {} },
              ],
              inputTokens: 20,
              outputTokens: 20,
              costUsd: 0,
              provider: "gemini",
              model: "gemini-2.5-flash",
            };
          }
          throw new Error("Gemini request timed out after 15000ms");
        };
        const out = await runGenieTurn(
          user,
          "order 7 dosas",
          {},
          { persist: true, forceProviderMode: "llm", llmCaller: mockCaller }
        );
        assert.equal(out.highValueWarned, true);
        assert.ok(out.preview?.confirmation_id.startsWith("conf_"));
        assert.equal(out.preview?.requires_high_value_confirmation, true);
        assert.match(out.reply, /high-value confirmation/i);
        return `highValueWarned=true preserved; preview=${out.preview!.confirmation_id} surfaced safely`;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
    stopAllOrderSimulations();
  }

  console.log("\n=== LLM Resilience & Integration Audit (MOCKED — no live API key) ===\n");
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
  console.error("LLM resilience test crashed:", err);
  process.exit(1);
});
