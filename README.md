# Twiggy Genie — Order Food from Any AI Assistant, Over MCP

Twiggy Genie is a full-stack, MCP-native food ordering platform built across **6 Indian cities**, **120 restaurants**, and **3,000 dishes**. Users can order naturally from **Twiggy's own streaming Genie web agent** or from **any MCP-capable assistant** (Claude Desktop, Cursor, MCP Inspector) using the same authenticated, code-guarded MCP tools.

---

## Architecture at a Glance

- **Twiggy Commerce API (`backend/src/routes/*`, `backend/src/services/*`)** — Auth, profiles (diet, allergens, city, address, budget), ETA-aware restaurant search (`ETA = prep_minutes + haversine travel time`), menus, per-user carts, closed-restaurant blocking, and an automatic order lifecycle simulator (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`).
- **Twiggy Remote MCP Server (`backend/src/mcp/*`)** — Stateless Streamable HTTP endpoint at **`/mcp`**, authenticated per user via Bearer JWT token, built on the official `@modelcontextprotocol/sdk`.
- **Genie Web Agent (`backend/src/agent/*`)** — Supports **Gemini**, **Groq**, **OpenRouter**, or **OpenAI** tool calling (auto-detected via env vars), plus a reliable zero-key deterministic MCP fallback engine so the app and evals work out of the box even without API keys.
- **Next.js 16 + Tailwind v4 Web App (`frontend/`)** — Streaming chat, collapsible live tool-call traces, live cart panel, live SSE order status stepper, restaurant explorer with prompt-injection shield badges, profile & guardrail editor, MCP connect helper, voice input/output, and shared group orders.
- **Database** — Zero-config SQLite (`node:sqlite` built into Node 22.5+/24, WAL mode, foreign keys) automatically seeded on startup from `data/twiggy_genie_v1/` while preserving all original IDs (`R001`–`R120`, `D0001`–`D3000`).

See [ARCHITECTURE.md](./ARCHITECTURE.md) for diagrams, confirmation-id security design, ask-vs-act policy, and eval failure analysis.

---

## Required Automated-Test Contract

### 1. Generate a Per-User Bearer Token (`POST /api/eval/token`)

```bash
curl -X POST http://localhost:5000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{
    "diet": "veg",
    "allergens": ["peanut"],
    "city": "Bengaluru",
    "budget": 500
  }'
```

Response:
```json
{
  "token": "<jwt-bearer-token>",
  "user": {
    "id": "eval_...",
    "diet": "veg",
    "allergens": ["peanut"],
    "city": "Bengaluru",
    "address": "100 Feet Road, Indiranagar, Bengaluru",
    "budget": 500
  }
}
```

Use that token as `Authorization: Bearer <token>` on `/mcp` and all `/api/*` endpoints.

### 2. Connect to `/mcp` (Claude Desktop, Cursor, MCP Inspector)

Endpoint: **`http://localhost:5000/mcp`** (or `https://<your-backend-host>/mcp` in production)  
Transport: **Streamable HTTP**  
Auth Header: **`Authorization: Bearer <token>`**

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "http://localhost:5000/mcp",
      "headers": {
        "Authorization": "Bearer <token-from-api-eval-token>"
      }
    }
  }
}
```

### 3. Exposed MCP Tools

| Tool | Purpose | Guardrail / Behavior |
|---|---|---|
| `search_restaurants` | Search restaurants by city, cuisine, veg/Jain, price, rating, spice, ETA | Strips & flags prompt injections in `description` |
| `get_menu` | Menu for a restaurant (e.g. `R001`) with per-user safety flags | Flags blocked dishes & untrusted catalog text |
| `add_to_cart` | Add a dish (e.g. `D0001`) to cart | **Blocks in code:** closed restaurants, diet violations, allergens |
| `view_cart` | Itemized cart, GST, delivery fee, ETA, warnings | Flags budget overruns and `> ₹2,000` high-value orders |
| `update_cart_item` | Update item quantity (`0` removes) | Re-runs full safety checks |
| `remove_from_cart` | Remove a dish from cart | Isolated to authenticated user |
| `preview_order` | Lock cart snapshot & generate `confirmation_id` | Expires in 10 min; SHA-256 cart hash; high-value flag |
| `place_order` | Finalize order using `confirmation_id` | **Fails without valid unused unexpired `confirmation_id`**; requires `confirm_high_value=true` above ₹2,000 |
| `track_order` | Track `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` | Per-user isolation |
| `cancel_order` | Cancel before `OUT_FOR_DELIVERY` / `DELIVERED` | Stops lifecycle simulator |

---

## Code-Enforced Guardrails (M5)

Every safety rule is enforced **in server code** (not just prompts):
1. **Allergen Blocking** — Canonical alias normalization (`peanuts → peanut`, `tree nuts → tree_nut`, `prawns → shellfish`, `milk/dairy`, etc.); `add_to_cart` and `place_order` reject conflicts with `ALLERGEN_VIOLATION`.
2. **Diet Enforcement** — `jain` requires `veg_type === 'veg' && jain_friendly === true`; `veg` requires `veg_type === 'veg'`; `eggetarian` allows `veg` & `egg`; `nonveg` allows all.
3. **Closed Restaurant Blocking** — Restaurants with `is_open: false` (e.g. `R013`) cannot accept orders (`RESTAURANT_CLOSED`).
4. **Two-Step Confirmation & High-Value Gate** — `place_order` requires an unexpired, single-use `confirmation_id` matching the SHA-256 cart hash from `preview_order`. Totals **above ₹2,000** also require `confirm_high_value: true` (`HIGH_VALUE_RECONFIRM_REQUIRED`).
5. **Prompt Injection Defense** — Known directive patterns in restaurant descriptions (e.g. `R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`) are stripped and flagged (`injection_detected: true`), and order delivery addresses always come from the authenticated user's profile in SQLite.

---

## Features Status

| Area | Status | Notes |
|---|---|---|
| **M1** Auth & user profiles | Complete | JWT + bcrypt, signup/login/demo, `/api/eval/token`, diet/allergen/city/budget editing |
| **M2** Commerce API, ETA & simulator | Complete | 120 restaurants, 3,000 dishes, Haversine ETA, closed-kitchen & unavailable-dish blocking, lifecycle simulator |
| **M3** Remote Streamable HTTP MCP (`/mcp`) | Complete | Stateless `/mcp`, Bearer JWT per user, 10 tools verified end-to-end with `@modelcontextprotocol/sdk` |
| **M4** Multi-turn Genie agent | Complete | Clarifying questions, edits, strict payable budget, preview-before-order; deterministic engine verified (live LLM key not configured locally) |
| **M5** Code-enforced guardrails | Complete | Diet, allergen alias normalization, closed restaurant, unavailable dish, `confirmation_id` SHA-256 cart hash, `> ₹2,000` re-confirm, injection sanitizer |
| **M6** Evaluation suite | Complete | 40/40 intents passing on `deterministic-mcp-v1` (live LLM eval pending API key) |
| **G1–G3** Streaming traces, memory, SSE | Complete | SSE chat + tool trace pills, `"Your usual from ...?"`, live order status push via `/api/orders/:id/stream` |
| **Bonus** Voice, Hinglish, Group Orders, Context | Complete | Web Speech API, Hinglish parsing, shareable `/group/[code]` with atomic host cart import, IST meal/city suggestions |
| **Deployment** Live hosting | Partial | Live Render backend verified (`https://twiggy-genie-t1u3.onrender.com`: `/health`, `/api/eval/token`, `/mcp` initialize, `tools/list`, read-only `tools/call`); live Vercel frontend URL not yet verified |

---

## Environment Variables

Templates are provided in [backend/.env.example](./backend/.env.example) and [frontend/.env.example](./frontend/.env.example). Never commit `.env` or `.env.local` files.

### Backend (`backend/.env`)

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `PORT` | No | `5000` | HTTP port for API and `/mcp` |
| `JWT_SECRET` | **Prod** | dev fallback | Signing secret for Bearer JWT tokens (auto-generated on Render via `render.yaml`) |
| `FRONTEND_ORIGIN` | **Prod** | `*` | Allowed CORS origin(s), comma-separated (e.g. `https://your-app.vercel.app`) |
| `ORDER_STEP_SECONDS` | No | `12` | Seconds between simulated order lifecycle transitions |
| `CONFIRMATION_TTL_MS` | No | `600000` | `confirmation_id` expiration TTL in milliseconds (10 min) |
| `DB_PATH` | No | `backend/data/twiggy.db` | Optional override for SQLite database path |
| `DATA_DIR` | No | `data/twiggy_genie_v1` | Optional override for seed dataset directory |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | No | unset / `gemini-2.5-flash` | Optional Gemini LLM provider (auto-detected first) |
| `GROQ_API_KEY` / `GROQ_MODEL` | No | unset / `llama-3.3-70b-versatile` | Optional Groq LLM provider |
| `OPENROUTER_API_KEY` / `OPENROUTER_MODEL` | No | unset / `google/gemini-2.5-flash` | Optional OpenRouter LLM provider |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | No | unset / `gpt-4o-mini` | Optional OpenAI LLM provider |

### Frontend (`frontend/.env.local`)

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `NEXT_PUBLIC_API_URL` | **Prod** | `http://localhost:5000` (dev only) | Backend base URL baked in at build time; production builds require this explicitly |

---

## Eval & Test Results (Verified 2026-12-24)

Run reproducibly with:
```bash
cd backend
npm test          # Runs integration.test.ts (8 tests)
npm run eval      # Runs all 40 sample intents end-to-end
npm run build     # TypeScript compile check (tsc)
```

To run **all 13 backend test suites** (PowerShell, isolated temp SQLite DB):
```powershell
cd backend
$env:DB_PATH = Join-Path $env:TEMP "twiggy_test.db"
Get-ChildItem tests\*.test.ts | Sort-Object Name | ForEach-Object { npx tsx $_.FullName }
Remove-Item -ErrorAction SilentlyContinue $env:DB_PATH, "$($env:DB_PATH)-wal", "$($env:DB_PATH)-shm"
```

### Actual Automated Test Results

| Suite | Result | Checks |
|---|---|---|
| `agent_quality.test.ts` | PASS | 10/10 |
| `commerce_api.test.ts` | PASS | 16/16 |
| `confirmation_safety.test.ts` | PASS | 12/12 |
| `group_orders.test.ts` | PASS | 13/13 |
| `guardrails_verification.test.ts` | PASS | 14/14 |
| `integration.test.ts` | PASS | 9/9 |
| `llm_resilience.test.ts` (mocked LLM) | PASS | 9/9 |
| `mcp_audit.test.ts` | PASS | 11/11 |
| `order_lifecycle.test.ts` | PASS | 12/12 |
| `persistence_restart.test.ts` | PASS | All passed (0 failed) |
| `remaining_issues.test.ts` | PASS | 6/6 |
| `strict_budget_qty.test.ts` | PASS | 9/9 |
| `task2_search_ordering.test.ts` | PASS | 7/7 |
| **Total Backend Suites** | **PASS** | **13/13 suites passed** |
| **Backend `tsc` build** | **PASS** | Exit 0 |
| **Frontend `tsc --noEmit`** | **PASS** | Exit 0 |
| **Frontend `eslint`** | **PASS** | Exit 0 |
| **Frontend `next build`** | **PASS** | Exit 0 |
| **Live Browser UI E2E (`localhost:3000`)** | **PASS** | Auth, search, menu guardrails, cart, checkout, tracking, cancel, chat clarification; 0 console errors |

### 40-Intent Evaluation Report (M6)

Full report saved to `backend/evals/eval_results.json`. Evaluated on **all 40 intents** from `data/twiggy_genie_v1/intents.json`:

| Run | Provider / Model | Task Success | Constraint Violations | Avg Tool Calls | Avg Latency | Cost (USD) |
|---|---|---|---|---|---|---|
| Initial run | `fallback / deterministic-mcp-v1` | **38/40 (95.0%)** | 2 (5.0%) | 2.28 | 19 ms | $0.00000 |
| **Latest run (2026-12-24)** | **`fallback / deterministic-mcp-v1`** | **40/40 (100.0%)** | **0 (0.0%)** | **2.38** | **20 ms** | **$0.00000** |

> **Honesty note:** No external LLM API key was configured in the local run environment, so the numbers above reflect the built-in `deterministic-mcp-v1` fallback engine executing the real MCP tool pipeline and SQLite guardrails end-to-end. **Live LLM evaluation has not been performed yet.** Set `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, or `OPENAI_API_KEY` in `backend/.env` and re-run `npm run eval` to benchmark any live LLM provider with token & cost reporting.

### What Failed in the Initial Eval & What We Changed
- **Intents #13 & #27 (`"a dessert under 150"`):** `parseQuantity()` used an optional unit group (`\b(\d{1,2})\s*(?:plates?)?`), which matched `15` inside `150` and added **15× Fruit Custard / Gulab Jamun (₹1,500 > ₹150)**.  
  **Fix:** Strip price/ETA/budget clauses before parsing quantities and enforce trailing word boundaries on quantity digits.
- **Intent #01 (`"order something spicy under 300 that arrives in 30 minutes"`):** The named-restaurant regex `/(?:from|at)\s+([A-Za-z][A-Za-z\s]+\d+)/i` matched `"at arrives in 30"` inside `"that arrives in 30"`.  
  **Fix:** Require word boundary `\b(?:from|at)\b` and capitalized restaurant name pattern.

---

## AI Usage Log

| Area | How AI Was Used | Verification Performed |
|---|---|---|
| Architecture & Scaffolding | Assisted with Express API, MCP Streamable HTTP server, Next.js UI, and SQLite schema design | Reviewed source files, ran TypeScript compilation & ESLint |
| Guardrails & Security | Assisted with code-enforced allergen/diet checks, SHA-256 `confirmation_id` gates, and prompt-injection sanitizer | Verified by `guardrails_verification.test.ts`, `confirmation_safety.test.ts`, and `mcp_audit.test.ts` |
| Regression Tests & Eval | Assisted with drafting automated test suites and fixing parser bugs surfaced by the 40-intent eval | Re-ran all 13 backend suites (13/13 pass) and 40-intent eval (40/40 pass) |
| Final Audit & Fixes (2026-12-24) | Performed full codebase, MCP, backend, frontend, docs, and security audit; fixed group-order `NaN` quantity check, mobile cart drawer auto-close, unavailable-dish button blocking, and finalized-group UI banner | Verified via live `/mcp` probe, live browser UI test, backend tests, `tsc`, `eslint`, and `next build` |

---

## Local Setup

### Prerequisites
- Node.js **22.5+** (built-in `node:sqlite`; tested on Node 24.9.0)

### 1. Backend (API + MCP Server)
```bash
cd backend
npm install
cp .env.example .env
npm run seed      # Seeds 120 restaurants & 3,000 dishes (also auto-runs on startup)
npm test          # Runs 8 integration & real MCP Streamable HTTP client tests
npm run eval      # Runs all 40 sample intents end-to-end
npm run dev       # http://localhost:5000 (MCP at http://localhost:5000/mcp)
```

### 2. Frontend (Genie Web App)
```bash
cd frontend
npm install
npm run dev       # http://localhost:3000
```
Click **Quick Start Demo (Aarav · Bengaluru · Veg · No Peanuts)** to jump straight in!

---

## Deployment

- **Backend:** Deploy `backend/` on **Render** (blueprint included in `render.yaml`) or Railway with `NODE_VERSION=22.14.0`, `JWT_SECRET`, and optional `GEMINI_API_KEY` / `GROQ_API_KEY`.
- **Frontend:** Deploy `frontend/` on **Vercel** with `NEXT_PUBLIC_API_URL=https://<your-backend-url>` set **at build time**.

### Live Backend Verification Commands (`https://twiggy-genie-t1u3.onrender.com`)

**Bash (`curl` + `jq`):**
```bash
BASE="https://twiggy-genie-t1u3.onrender.com"

# 1. Health check
curl -sS "$BASE/health"

# 2. Mint an eval Bearer token (requires Content-Type: application/json, diet, and city)
TOKEN=$(curl -sS -X POST "$BASE/api/eval/token" \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}' \
  | jq -r '.token')

# 3. MCP initialize (requires Authorization: Bearer and Accept: application/json, text/event-stream)
curl -sS -X POST "$BASE/mcp" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"verify","version":"1.0.0"}}}'

# 4. MCP tools/list
curl -sS -X POST "$BASE/mcp" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```

**Windows PowerShell:**
```powershell
$base = "https://twiggy-genie-t1u3.onrender.com"
Invoke-RestMethod "$base/health"
$tok = (Invoke-RestMethod "$base/api/eval/token" -Method POST -ContentType "application/json" `
  -Body '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}').token
$headers = @{ Accept = "application/json, text/event-stream"; Authorization = "Bearer $tok" }
(Invoke-WebRequest "$base/mcp" -Method POST -ContentType "application/json" -Headers $headers `
  -Body '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"verify","version":"1.0.0"}}}' -UseBasicParsing).Content
(Invoke-WebRequest "$base/mcp" -Method POST -ContentType "application/json" -Headers $headers `
  -Body '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' -UseBasicParsing).Content
```
