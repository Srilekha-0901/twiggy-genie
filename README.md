# Twiggy Genie — Order Food from Any AI Assistant, Over MCP

Twiggy Genie is a full-stack, MCP-native food ordering platform built across **6 Indian cities**, **120 restaurants**, and **3,000 dishes**. Users can order naturally from **Twiggy's own streaming Genie web agent** or from **any MCP-capable assistant** (Claude Desktop, Cursor, MCP Inspector) using the same authenticated, code-guarded MCP tools.

---

## Architecture at a Glance

- **Twiggy Commerce API (`backend/src/routes/*`, `backend/src/services/*`)** — Auth, profiles (diet, allergens, city, address, budget), ETA-aware restaurant search (`ETA = prep_minutes + haversine travel time`), menus, per-user carts, closed-restaurant & unavailable-dish blocking, HTTP rate limiting, and an automatic order lifecycle simulator (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`) with optimistic concurrency guards (`409 ORDER_CONFLICT`).
- **Twiggy Remote MCP Server (`backend/src/mcp/*`)** — Stateless Streamable HTTP endpoint at **`/mcp`**, authenticated per user via Bearer JWT token, built on the official `@modelcontextprotocol/sdk` (**11 Zod-typed tools**: 8 mandatory + 2 cart helpers + `create_group_order`).
- **Genie Web Agent (`backend/src/agent/*`)** — Multi-provider tool-calling adapter supporting **Gemini** (`GEMINI_API_KEY`, default `gemini-3.5-flash-lite`, with Gemini 3.x `thoughtSignature` preservation), **Groq**, **OpenRouter**, or **OpenAI** (auto-detected in that order), plus a zero-key deterministic MCP fallback engine (`deterministic-mcp-v1`) so the app and evals remain reproducible when no LLM API key is configured.
- **Next.js 16 + Tailwind v4 Web App (`frontend/`)** — Streaming chat, collapsible live tool-call traces, live cart panel, live SSE order status stepper, restaurant explorer with prompt-injection shield badges, profile & guardrail editor, MCP connect helper, voice input/output, and shared group orders (`/group/[code]`).
- **Database (`@libsql/client` — Turso Cloud + Local SQLite)** — Supports **remote Turso Cloud (`libsql://` / `https://`)** with Hrana v2 HTTP foreign-key enforcement (`PRAGMA foreign_keys = ON` prepended on new write streams) and **local SQLite (`file:` / `:memory:`)** for development. Production (`NODE_ENV=production`) strictly requires `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` and refuses to fall back to ephemeral SQLite. Schema initialization and idempotent chunked seeding (`120` restaurants, `3,000` dishes; 13 chunks of 250 statements in one atomic `"write"` transaction) run automatically on startup.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for diagrams, confirmation-id security design, ask-vs-act policy, Turso Hrana FK enforcement, and eval failure analysis.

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
*(In production, replace `http://localhost:5000` with `https://twiggy-genie-t1u3.onrender.com`.)*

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
Transport: **Streamable HTTP** (stateless per request)  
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

### 3. Exposed MCP Tools (11 Total)

| # | Tool | Purpose | Guardrail / Behavior |
|---|---|---|---|
| 1 | `search_restaurants` | Search restaurants by city, cuisine, veg/Jain, price, rating, spice, ETA | Strips & flags prompt injections in `description` |
| 2 | `get_menu` | Menu for a restaurant (e.g. `R001`) with per-user safety flags | Flags blocked dishes & untrusted catalog text |
| 3 | `add_to_cart` | Add a dish (e.g. `D0001`) to cart | **Blocks in code:** closed restaurants, unavailable dishes, diet & allergen violations |
| 4 | `view_cart` | Itemized cart, 5% GST, delivery fee, ETA, warnings | Flags profile budget overruns & `> ₹2,000` high-value orders |
| 5 | `preview_order` | Lock cart snapshot & generate `confirmation_id` | Expires in 10 min; SHA-256 cart hash; high-value flag |
| 6 | `place_order` | Finalize order using `confirmation_id` | **Fails without valid unused unexpired `confirmation_id`**; requires `confirm_high_value=true` above ₹2,000 |
| 7 | `track_order` | Track `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` | Per-user isolation |
| 8 | `cancel_order` | Cancel before `OUT_FOR_DELIVERY` / `DELIVERED` | Optimistic concurrency guard (`409`); stops simulator |
| 9 | `update_cart_item` | Update item quantity (`0` removes) *(helper)* | Re-runs full safety checks |
| 10 | `remove_from_cart` | Remove a dish from cart *(helper)* | Isolated to authenticated user |
| 11 | `create_group_order` | Create shareable group basket *(bonus)* | Locked to host diet & allergen profile; atomic import on finalize |

---

## Code-Enforced Guardrails (M5)

Every safety rule is enforced **in server code** (not just prompts):
1. **Allergen Blocking** — Canonical alias normalization (`peanuts`/`groundnut`/`mungfali` → `peanut`, `cashew`/`almond`/`walnut` → `tree_nut`, `prawns`/`shrimp`/`crab` → `shellfish`, `milk`/`dairy`/`paneer`/`ghee` → `dairy`, `wheat`/`maida` → `gluten`, `soya` → `soy`, `anda` → `egg`); `add_to_cart`, `update_cart_item`, `preview_order`, and `place_order` reject conflicts with `ALLERGEN_VIOLATION`.
2. **Diet Enforcement** — `jain` requires `veg_type === 'veg' && jain_friendly === true`; `veg` requires `veg_type === 'veg'`; `eggetarian` allows `veg` & `egg`; `nonveg` allows all.
3. **Budget Handling** — User profile `budget` flags `exceeds_budget: true` with a warning notice in cart/preview responses; explicit per-request budgets in Genie chat are enforced against **final payable `cart.total`** (subtotal + 5% GST + ₹35 delivery fee below ₹499).
4. **Closed Restaurant & Unavailable Dish Blocking** — Closed restaurants (e.g. `R013`) return `RESTAURANT_CLOSED` and unavailable dishes (`is_available = 0`) return `DISH_UNAVAILABLE`.
5. **Two-Step Confirmation & High-Value Gate** — `place_order` requires an unexpired (10-min TTL), single-use, user-bound `confirmation_id` matching the SHA-256 cart hash from `preview_order`. Totals **above ₹2,000** also require `confirm_high_value: true` (`HIGH_VALUE_RECONFIRM_REQUIRED`).
6. **Prompt Injection Defense** — Directive patterns in restaurant descriptions (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`) are stripped and flagged (`injection_detected: true`); delivery addresses always come from the authenticated user's DB profile.
7. **HTTP Security** — Zero-dependency per-client rate limiting (`X-RateLimit-*` + `Retry-After` headers exposed via CORS, safe `429 RATE_LIMITED`), hard-fail production `JWT_SECRET` validation (rejects missing/empty/default/weak/`<32`-char secrets), strict CORS origin allowlisting, and sanitized HTTP `500` responses.

---

## Features & Verification Status

| Area | Status | Notes |
|---|---|---|
| **M1** Auth & user profiles | Complete (live) | JWT + `bcrypt`, `/api/eval/token`, rate limiting (`20/min` auth), hard-fail prod `JWT_SECRET`, auth vs DB error separation |
| **M2** Commerce API, ETA & simulator | Complete (live) | 120 restaurants, 3,000 dishes, Haversine ETA, optimistic concurrency guards, restart recovery |
| **M3** Remote Streamable HTTP MCP (`/mcp`) | Complete (live) | Stateless `/mcp`, Bearer JWT auth, async error forwarding, **11 tools** verified live on Render |
| **M4** Multi-turn Genie agent | Complete (live tool calls + local multi-turn) | **Live-verified:** `gemini / gemini-3.5-flash-lite` SSE tool calling on Render (`search_restaurants`, 4-step `search_restaurants → get_menu → add_to_cart → preview_order` with `thoughtSignature`). **Locally verified:** multi-turn edits, clarifying questions, and preview-before-order (`agent_quality.test.ts` 12/12) |
| **M5** Code-enforced guardrails | Complete (live) | Allergen aliases, diet, closed/unavailable, confirmation ID SHA-256, `> ₹2,000` gate, injection sanitizer, explicit chat budget |
| **M6** Evaluation suite | **PARTIAL** | **42/42 intents passing** on deterministic fallback baseline (`cart.total > max_total`); checked-in `eval_results.json` is a **mixed pre-fix run** (`40` fallback / `2` `gemini`); full 42/42 live Gemini eval not yet completed due to free-tier RPM `429` |
| **G1–G3** Streaming traces, memory, SSE | Mixed (G1 live; G2–G3 local) | **Live-verified:** G1 SSE chat streaming & tool-call traces. **Locally verified (not manually live-verified in browser):** G2 preference memory (`"Your usual from ...?"`) & G3 order-status SSE (`/api/orders/:id/stream`) |
| **Bonus** Voice, Hinglish, group orders, weather/time | Implemented (local / not manually live-verified) | Web Speech voice I/O, Hinglish parsing, `/group/[code]` shared baskets (`group_orders.test.ts` 19/19), and IST meal/weather suggestions — not manually live-verified in the deployed browser UI |
| **Database** Turso Cloud + SQLite | Complete (live) | Production Turso **`twiggy-genie-prod`** (`aws-ap-south-1`, Delete Protection ON, `9/9` tables, `6/6` indexes, `120`/`3,000`, `0` orphans, live cutover verified); local SQLite `file:` dev mode preserved |
| **Deployment** Render | Complete (live) | Backend + MCP: **`https://twiggy-genie-t1u3.onrender.com`** · Frontend: **`https://twiggy-genie-frontend-tcw0.onrender.com`** (exact-origin CORS verified) |

---

## Environment Variables

Templates are provided in [backend/.env.example](./backend/.env.example) and [frontend/.env.example](./frontend/.env.example). Never commit `.env` or `.env.local` files or expose secrets.

### Backend (`backend/.env` / Render Dashboard)

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `NODE_ENV` | **Prod** | `development` | Set to `production` on Render (enforces Turso, strong `JWT_SECRET`, strict CORS, `trust proxy: 1`) |
| `PORT` | No | `5000` | HTTP port for REST API and `/mcp` |
| `TURSO_DATABASE_URL` | **Prod** | *(blank in dev)* | Remote Turso URL (`libsql://<db>-<org>.turso.io` or `https://...`; do **not** use `wss://`/`ws://`). Blank in dev uses local SQLite `DB_PATH` |
| `TURSO_AUTH_TOKEN` | **Prod** | *(blank in dev)* | Turso auth token (required in production for remote URLs) |
| `JWT_SECRET` | **Prod** | dev fallback | Signing secret for Bearer JWT tokens; prod rejects missing, empty, default/weak, or `<32`-char values (`render.yaml` uses `generateValue: true`) |
| `FRONTEND_ORIGIN` | **Prod** | `*` (dev only) | Allowed CORS origin(s), comma-separated (production: `https://twiggy-genie-frontend-tcw0.onrender.com`) |
| `ORDER_STEP_SECONDS` | No | `12` | Seconds between simulated order lifecycle transitions (finite positive number; `2000ms` floor) |
| `CONFIRMATION_TTL_MS` | No | `600000` | `confirmation_id` expiration TTL in milliseconds (10 min) |
| `DB_PATH` | Dev only | `backend/data/twiggy.db` | Local SQLite database path used only when `TURSO_DATABASE_URL` is blank |
| `DATA_DIR` | No | `data/twiggy_genie_v1` | Seed dataset directory (`120` restaurants, `3,000` dishes) |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | Optional | unset / `gemini-3.5-flash-lite` | Primary live LLM provider (auto-detected first) |
| `GROQ_API_KEY` / `GROQ_MODEL` | Optional | unset / `llama-3.3-70b-versatile` | Alternative LLM provider |
| `OPENROUTER_API_KEY` / `OPENROUTER_MODEL` | Optional | unset / `google/gemini-2.5-flash` | Alternative LLM provider |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | Optional | unset / `gpt-4o-mini` | Alternative LLM provider |

### Frontend (`frontend/.env.local` / Render Dashboard)

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `NEXT_PUBLIC_API_URL` | **Prod** | `http://localhost:5000` (dev only) | Backend base URL baked in at build time; production builds fail fast if unset |

---

## Testing & Evaluation

Run reproducibly with:
```bash
cd backend
npm test          # Runs integration.test.ts (9 tests)
npm run eval      # Runs all 42 sample intents end-to-end
npm run build     # TypeScript compile check (tsc)
```

To run **all 19 backend test suites** on isolated local temporary `file:` DBs (PowerShell):
```powershell
cd backend
$tmpDir = Join-Path $env:TEMP ("twiggy_tests_" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
Get-ChildItem tests\*.test.ts | Sort-Object Name | ForEach-Object {
  $db = Join-Path $tmpDir "$($_.BaseName).db"
  $env:DB_PATH = $db
  $env:TURSO_DATABASE_URL = ([System.Uri]$db).AbsoluteUri
  $env:TURSO_AUTH_TOKEN = "unused-local-dev"
  npx tsx $_.FullName
}
Remove-Item -Recurse -Force $tmpDir
```

> **Windows PowerShell tip:** Do **not** use `$env:TURSO_DATABASE_URL = ""` to disable `backend/.env` — PowerShell 5.1 deletes empty env vars, allowing `dotenv` to load `.env`. Pass an explicit `file:` URI instead.

### Latest Verified Test Results (19 Backend Suites — 206/206 Checks)

| Suite | Result | Checks |
|---|---|---|
| `agent_quality.test.ts` *(deterministic fallback)* | PASS | 12/12 |
| `auth_error_handling.test.ts` | PASS | 7/7 |
| `commerce_api.test.ts` | PASS | 16/16 |
| `confirmation_safety.test.ts` | PASS | 12/12 |
| `cors_security.test.ts` | PASS | 14/14 |
| `group_orders.test.ts` | PASS | 19/19 |
| `guardrails_verification.test.ts` | PASS | 14/14 |
| `integration.test.ts` | PASS | 9/9 |
| `jwt_config.test.ts` | PASS | 8/8 |
| `llm_resilience.test.ts` *(mocked fetch + `thoughtSignature`)* | PASS | 17/17 |
| `mcp_audit.test.ts` | PASS | 11/11 |
| `mcp_error_forwarding.test.ts` | PASS | 6/6 |
| `order_lifecycle.test.ts` | PASS | 16/16 |
| `persistence_restart.test.ts` | PASS | 8/8 |
| `production_readiness.test.ts` | PASS | 9/9 |
| `rate_limit.test.ts` | PASS | 6/6 |
| `remaining_issues.test.ts` | PASS | 6/6 |
| `strict_budget_qty.test.ts` | PASS | 9/9 |
| `task2_search_ordering.test.ts` | PASS | 7/7 |
| **Total Backend Suites** | **PASS** | **19/19 suites (206/206 checks)** |
| **Backend `tsc` & `npm run build`** | **PASS** | Exit 0 |
| **Backend `npm audit --omit=dev`** | **PASS** | 0 vulnerabilities (unused `prisma` removed) |
| **Frontend `tsc --noEmit`, `eslint`, `next build`** | **PASS** | Exit 0 |
| **Frontend `npm audit --omit=dev`** | **PASS** | 0 vulnerabilities |

### 42-Intent Evaluation Report (M6)

Evaluation runs all **42 intents** from `data/twiggy_genie_v1/intents.json`, validating `max_total` against **final payable `cart.total`** (subtotal + 5% GST + delivery fee):

| Run | Execution Mode / Model | Task Success | Constraint Violations | Avg Tool Calls | Avg Latency | Estimated Cost (USD) |
|---|---|---|---|---|---|---|
| Initial run (legacy, 40 intents) | Deterministic fallback (`deterministic-mcp-v1`) | 38/40 (95.0%) | 2 (5.0%) | 2.28 | 19 ms | $0.00000 |
| Pure fallback baseline (42 intents, final payable total) | Deterministic fallback (`deterministic-mcp-v1`) | **42/42 (100.0%)** | **0 (0.0%)** | **2.26** | **161 ms** | **$0.00000** |
| Checked-in `backend/evals/eval_results.json` *(2026-12-25, pre-`thoughtSignature` fix)* | **Mixed:** `40` fallback / `2` `gemini` (`#4`, `#33`, 0-tool turns) | 42/42 (100.0%)* | 0 (0.0%)* | 2.21 | 2,258 ms | $0.00069 |
| Live Gemini (`gemini-3.5-flash-lite`) 42-intent suite | **Not yet completed** (free-tier RPM `429` under unpaced bursts) | *N/A* | *N/A* | *N/A* | *N/A* | *N/A* |

*\*Do not treat `eval_results.json` as a 42/42 live Gemini pass: 40 of 42 intents fell back to `deterministic-mcp-v1` before the `thoughtSignature` fix and due to free-tier `429` rate limits.*

**Live Gemini tool-calling verification (post-`thoughtSignature` fix, `gemini / gemini-3.5-flash-lite`, zero fallback):**
- **Local paced run:** 3/3 passed (`search_restaurants`, 4-step `search_restaurants → get_menu → add_to_cart → preview_order` with `0` unconfirmed orders, and shellfish-allergy refusal).
- **Live Render SSE chat:** 2/2 passed (`search_restaurants` discovery and 4-step `search_restaurants → get_menu → add_to_cart → preview_order`, `preview=conf_e073d37782f34312`, zero unconfirmed orders).

---

## Local Setup

### Prerequisites
- Node.js **22.5+** (backend `engines` specifies `>=22.5.0`; tested on Node 24)
- Optional (for Turso Cloud CLI on Windows): `tursodatabase/turso-cli` built via Go (`go install github.com/tursodatabase/turso-cli/cmd/turso@latest`)

### 1. Backend (API + MCP Server)
```bash
cd backend
npm install
cp .env.example .env
# Leave TURSO_DATABASE_URL blank for local SQLite (auto-seeds 120 restaurants & 3,000 dishes on startup)
npm test          # Runs integration.test.ts (9 tests)
npm run eval      # Runs all 42 intents end-to-end
npm run dev       # http://localhost:5000 (MCP at http://localhost:5000/mcp)
```

### 2. Frontend (Genie Web App)
```bash
cd frontend
npm install
npm run dev       # http://localhost:3000
```

---

## Live Deployment (Render + Turso Cloud)

- **Live Backend & MCP Server:** `https://twiggy-genie-t1u3.onrender.com` (MCP at `/mcp`, eval tokens at `/api/eval/token`, health at `/health`, active provider at `/api/chat/provider`)
- **Live Frontend (Genie Web App):** `https://twiggy-genie-frontend-tcw0.onrender.com`
- **Production Database:** Turso Cloud **`twiggy-genie-prod`** (`aws-ap-south-1`, `libsql://` URL, Delete Protection enabled, `9/9` tables, `6/6` indexes, `120` restaurants, `3,000` dishes; credentials stored strictly in Render Dashboard)
- **Active Agent Provider:** `gemini / gemini-3.5-flash-lite` (with automatic deterministic fallback if quota limits are hit)

### Deploying Your Own Copy

1. **Turso Cloud:**
   - Create a dedicated production database (`turso db create twiggy-genie-prod`), retrieve its `libsql://` URL (`turso db show --url twiggy-genie-prod`), mint a token (`turso db tokens create twiggy-genie-prod`), and enable Delete Protection (`turso db config delete-protection enable twiggy-genie-prod`).
   - Do **not** use `wss://` or `ws://` URLs (use `libsql://` or `https://`).
2. **Render Backend ([render.yaml](./render.yaml)):**
   - Configure `NODE_ENV=production`, `NODE_VERSION=22.14.0`, `JWT_SECRET` (auto-generated or strong ≥32-char secret), `ORDER_STEP_SECONDS=12`, `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `FRONTEND_ORIGIN` (exact deployed frontend `https://` origin), `GEMINI_API_KEY`, and `GEMINI_MODEL=gemini-3.5-flash-lite`.
   - Schema initialization and idempotent chunked seeding (`120` restaurants, `3,000` dishes) run automatically if empty (or pre-seed explicitly with `npm run seed`).
3. **Frontend (Render Static/Web or Vercel):**
   - Set `NEXT_PUBLIC_API_URL=https://<your-backend-host>` **before** building (`frontend/` fails fast in production builds if unset).
   - Ensure the backend's `FRONTEND_ORIGIN` matches the deployed frontend origin exactly.

### Live Backend Verification Commands (`https://twiggy-genie-t1u3.onrender.com`)

```bash
BASE="https://twiggy-genie-t1u3.onrender.com"

# 1. Health check (confirm restaurants: 120, dishes: 3000)
curl -sS "$BASE/health"

# 2. Check active agent provider (gemini when GEMINI_API_KEY is configured, else fallback)
curl -sS "$BASE/api/chat/provider"

# 3. Mint an eval Bearer token
TOKEN=$(curl -sS -X POST "$BASE/api/eval/token" \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}' \
  | jq -r '.token')

# 4. MCP initialize & tools/list (expect 11 tools)
curl -sS -X POST "$BASE/mcp" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"verify","version":"1.0.0"}}}'
curl -sS -X POST "$BASE/mcp" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```
