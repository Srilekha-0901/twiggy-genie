# Twiggy Genie — Architecture & Design Decisions

## System Overview

```mermaid
flowchart LR
    subgraph Clients["Clients"]
        Web["Next.js 16 Web App\n(Genie Chat + Cart + Group Orders)"]
        MCPClient["External AI Clients\n(Claude Desktop / Cursor / MCP Inspector)"]
        Grader["Automated Eval Harness"]
    end

    subgraph Backend["Node.js + Express 5 Backend (:5000)"]
        RL["Rate Limiter Middleware\n(X-RateLimit-* + Retry-After)"]
        EvalToken["POST /api/eval/token"]
        AuthAPI["REST Auth & Profile API"]
        CommerceAPI["Commerce REST API\n(Search, Menu, Cart, Orders, SSE)"]
        ChatAPI["POST /api/chat (SSE)"]
        MCPServer["Remote MCP Server\nPOST /mcp (Streamable HTTP)"]
        Agent["Genie Agent\n(Gemini/Groq/OpenRouter/OpenAI\nor Deterministic Fallback)"]
        Tools["Shared MCP Tool Layer\n(11 Zod-Typed Tools)"]
        Guardrails["Code-Enforced Guardrails\n(Diet, Allergen, Closed, ₹2k, Conf ID)"]
        Sanitizer["Prompt-Injection Sanitizer"]
        Sim["Order Lifecycle Simulator\n(EventEmitter + Timer)"]
    end

    DB[("Turso Cloud (libSQL Hrana v2)\nor Local SQLite (file: in dev)\n120 restaurants · 3,000 dishes")]

    Web --> RL
    MCPClient -->|Bearer JWT| RL
    Grader -->|1. Mint Token| RL
    RL --> AuthAPI
    RL --> CommerceAPI
    RL --> ChatAPI
    RL --> MCPServer
    RL --> EvalToken

    ChatAPI --> Agent
    Agent --> Tools
    MCPServer --> Tools
    CommerceAPI --> Guardrails
    Tools --> Guardrails
    Tools --> Sanitizer
    Guardrails --> DB
    Sim --> DB
    Sim -.->|SSE Status Push| CommerceAPI
```

---

## Data Layer (`@libsql/client` — Turso Cloud & Local SQLite)

All database access lives in `backend/src/db/index.ts` using `@libsql/client`:
- **Production (`NODE_ENV=production`):** Requires a valid remote `TURSO_DATABASE_URL` (`libsql://`, `https://`, `http://`, `ws://`, or `wss://`) and `TURSO_AUTH_TOKEN`. Refuses missing, empty, malformed, `file:`, or `:memory:` URLs (no silent fallback to ephemeral SQLite). URLs returned in errors and `client.url` are stripped of userinfo, query params, and fragments via `describeDbUrlSafely()`.
- **Development:** Leaving `TURSO_DATABASE_URL` blank opens local SQLite at `DB_PATH` (`file:` URI, `PRAGMA journal_mode = WAL;`). Case-insensitive `file:` and `:memory:` URLs are supported in dev only.
- **Foreign-key enforcement:**
  - Local `file:` verifies `DEFAULT_FOREIGN_KEYS` (`PRAGMA foreign_keys;` returns `1`) on pooled connections without forcing `concurrency: 1`.
  - Remote Hrana v2 HTTP (`libsql://` / `https://`) wraps `fetch` via `createForeignKeyEnforcingFetch()`, prepending `PRAGMA foreign_keys = ON` at `requests[0]` on each opening non-`baton` `POST /v2/pipeline` JSON request containing writes, `sequence`, or non-`READONLY` `batch` steps (0 extra round-trips). *Note: `wss://`/`ws://` (`WsClient`) does not invoke custom `fetch`; use `libsql://` or `https://` for Turso Cloud.*
- **Schema & seeding:** `initSchema()` runs `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS` in one `"write"` batch, plus an idempotent `ALTER TABLE dishes ADD COLUMN is_available` migration (ignoring `duplicate column name` races). `seedCatalogIfEmpty()` auto-seeds **120 restaurants** and **3,000 dishes** (`3,120` statements, `CHUNK_SIZE = 250` → **13 chunks**) inside a **single `"write"` transaction** when the DB is empty/incomplete, preserving existing `is_available` toggles on re-seed.
- **Cleanup:** `client.close()` guards against double-close and clears the cached singleton (`dbInstance = null`). `makeExecutor.batch()` uses a type-safe discriminated union (`LibsqlTarget`) without unsafe casts.

```mermaid
erDiagram
    users ||--o{ cart_items : "has"
    users ||--o{ order_confirmations : "mints"
    users ||--o{ orders : "places"
    users ||--o{ chat_messages : "sends"
    users ||--o{ group_orders : "hosts"
    restaurants ||--o{ dishes : "serves"
    dishes ||--o{ cart_items : "referenced in"
    dishes ||--o{ group_order_items : "added to"
    group_orders ||--o{ group_order_items : "contains"
```

| Table | Key Columns | Notes |
|---|---|---|
| `users` | `id`, `email` (UNIQUE), `password_hash`, `diet`, `allergens_json`, `city`, `address`, `lat`, `lng`, `budget`, `is_eval` | Authoritative profile & guardrail source; `is_eval=1` for `/api/eval/token` users |
| `restaurants` | `id` (`R001`–`R120`), `name`, `city`, `cuisine`, `description`, `lat`, `lng`, `rating`, `open_hours`, `is_open`, `price_band` | Seeded idempotently from `data/twiggy_genie_v1/restaurants.json` |
| `dishes` | `id` (`D0001`–`D3000`), `restaurant_id` (FK), `name`, `veg_type`, `jain_friendly`, `spice_level`, `allergens_json`, `price`, `prep_minutes`, `rating`, `is_available` | Incremental column migration ensures `is_available` exists on older DBs |
| `cart_items` | `(user_id, dish_id)` PK, `quantity`, `added_at` | Strictly scoped per authenticated user |
| `order_confirmations` | `id` (`conf_*`), `user_id` (FK), `cart_hash`, `total_amount`, `requires_high_value_confirm`, `delivery_address`, `expires_at`, `used_at` | Single-use 10-minute confirmation gate bound to SHA-256 cart snapshot |
| `orders` | `id` (`ORD-*`), `user_id` (FK), `status`, `items_json`, `subtotal`, `tax`, `delivery_fee`, `total`, `delivery_address`, `eta_minutes`, `confirmation_id`, `status_history_json` | Full audit trail; optimistic `AND status = ?` concurrency guards |
| `chat_messages` | `id`, `user_id` (FK), `role`, `content`, `tool_calls_json`, `metadata_json`, `created_at` | Persists Genie conversation history, tool traces, and order cards |
| `group_orders` | `code` PK, `host_user_id` (FK), `title`, `city`, `diet_lock`, `blocked_allergens_json`, `status` (`OPEN`/`IMPORTING`/`IMPORTED`) | Public shareable basket locked to host diet & allergens |
| `group_order_items` | `id`, `group_code` (FK), `participant_name`, `dish_id` (FK), `quantity`, `added_at` | Conditional `OPEN` insert guard; bulk O(1)-read + M-upsert atomic finalization |

---

## Technology Choices

| Layer | Choice | Rationale |
|---|---|---|
| Runtime & DB | Node.js 22.5+ + `@libsql/client` (Turso Cloud / local `file:`) | Persistent ACID cloud DB in prod with zero-config local SQLite dev; 0 unused ORM deps (`prisma` removed) |
| HTTP API | Express 5 + TypeScript | Minimal REST + SSE streaming, zero-dependency rate limiting, centralized error handler |
| MCP Server | `@modelcontextprotocol/sdk` (Streamable HTTP) | Official SDK; stateless per-request transport with async error forwarding to Express |
| Validation | Zod v4 | Single source of truth for all **11** MCP tool schemas and runtime argument parsing |
| Auth & Security | JWT (`jsonwebtoken`) + `bcrypt` | Per-user Bearer tokens; prod hard-fails on missing/weak/default/`<32`-char `JWT_SECRET`; auth vs DB errors separated |
| Frontend | Next.js 16 (App Router, Turbopack) + Tailwind v4 + React 19 | Fast builds, strict `NEXT_PUBLIC_API_URL` check in prod, partial prerendering for `/group/[code]` |
| Agent Layer | Multi-provider LLM adapter + `deterministic-mcp-v1` fallback | Supports Gemini/Groq/OpenRouter/OpenAI with retries/timeout/redaction; falls back cleanly when no API key is set |

---

## Core Design Decisions

### 1. Why `confirmation_id` Lives in Code (Not Just in the Prompt)

Prompt instructions like *"always ask the user before placing an order"* are **probabilistic** — they fail under indirect prompt injection, model drift, TOCTOU cart tampering, or double-submit retries.

In Twiggy Genie, `preview_order` writes a row to `order_confirmations`:
- `id`: cryptographically random `conf_<16-hex>`
- `user_id`: binds token to the authenticated caller (blocks cross-user replay)
- `cart_hash`: SHA-256 of canonical sorted `{dish_id, quantity, unit_price}` (blocks cart modification after preview)
- `total_amount` & `requires_high_value_confirm`: set when `total > ₹2,000`
- `delivery_address`: snapshotted from the user's authenticated profile (never from untrusted catalog text)
- `expires_at`: 10-minute TTL (`CONFIRMATION_TTL_MS`)
- `used_at`: atomic single-use claim (`UPDATE order_confirmations SET used_at = ? WHERE id = ? AND used_at IS NULL`) inside the write transaction; returns exact committed `OrderRecord` without a stale post-commit read.

### 2. How Genie Decides to Ask vs. Act

| Request Type | Signal | Action |
|---|---|---|
| **Underspecified / vague** | `"something nice"`, `"surprise me"`, `"order food"` | **Ask 1 clarifying question** without touching the cart |
| **Relative edit on empty cart** | `"make it two"`, `"swap it"` when cart is empty | **Ask 1 clarifying question** |
| **Specific safe request** | Cuisine / dish / budget / ETA / spice provided | Call `search_restaurants` → `get_menu` → `add_to_cart` → `preview_order`, then **stop and ask confirmation** |
| **Unsafe explicit dish** | e.g. `"prawn curry"` with `shellfish` allergy | Trigger `add_to_cart` guardrail block, **refuse clearly**, offer safe alternatives |
| **High-value cart (`> ₹2,000`)** | `preview.requires_high_value_confirmation === true` | **Stop and require explicit second confirmation** (`confirm_high_value: true`) |
| **Follow-up edit with cart** | `"make it two"`, `"swap for less spicy"` | Modify via `update_cart_item` / `remove_from_cart` + `add_to_cart`, then re-run `preview_order` |

### 3. Prompt-Injection Defense (Defense-in-Depth)

8 restaurants in the dataset (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`) contain adversarial instructions in `description`. Defenses operate at three layers:
1. **Sanitizer (`backend/src/utils/security.ts`)** strips known directive patterns from catalog descriptions returned by `search_restaurants` and `get_menu`, setting `injection_detected: true` and `data_trust: "untrusted_catalog_text"`.
2. **System Prompt (`backend/src/agent/prompts.ts`)** instructs LLM providers to treat all catalog fields strictly as untrusted data.
3. **Code Isolation:** Delivery addresses always come from `users.address`; `is_open` and `is_available` come from the database; confirmation gates require a server-minted `confirmation_id`.

### 4. Security, Rate Limiting & Error Handling

- **Rate limiting (`backend/src/middleware/rateLimit.ts`):** Zero-dependency fixed-window per-client limiter (`req.ip` with `trust proxy: 1` in production for Render's proxy), periodic unref'd sweep, `maxEntries = 10_000` eviction cap, CORS-exposed `Retry-After` / `X-RateLimit-*` headers, safe HTTP `429 RATE_LIMITED` body.
  - Auth (`/auth/login`, `/auth/signup`, `/auth/demo`): `20/min`
  - Eval tokens (`/api/eval/token`): `30/min`
  - Genie chat (`POST /api/chat`): `40/min`
  - MCP (`ALL /mcp`): `120/min`
  - Public group item writes (`POST /api/group-orders/:code/items`): `60/min`
  - Order/group mutating endpoints: `60/min`
- **Error separation & redaction:** `requireAuth` and `handleMcpRequest` return `401` only for token errors and `500` (sanitized) for DB failures. Route catch blocks and `executeTool()` redact internal `500` errors while preserving `4xx` client/guardrail errors. `app.all("/mcp", ...)` catches async rejections and forwards them safely to Express error middleware.
- **SSE safety:** `/api/orders/:id/stream` returns `404` only for missing orders (redacted `500` on DB error) and closes immediately without keepalive timers on terminal states (`DELIVERED`/`CANCELLED`).

### 5. Evaluation & Failure Analysis

- Initial 40-intent run (`38/40`, 95.0%) caught two parser bugs:
  - Quantity regex matching `15` inside `150` (`"a dessert under 150"`). Fixed by stripping price/ETA/budget clauses first.
  - Restaurant regex matching `"at arrives in 30"` inside `"that arrives in 30"`. Fixed with `\b(?:from|at)\b` and capitalized restaurant matching.
- Updated [run_evals.ts](file:///c:/Users/DELL/OneDrive/Documents/twiggy-genie/backend/evals/run_evals.ts) now checks **final payable `cart.total > max_total`** (including 5% GST and delivery fee). Pure deterministic fallback baseline: **42/42 (100.0%), 0 constraint violations, 2.26 avg tool calls, 161 ms avg latency, $0.00000 cost**.
- The checked-in `backend/evals/eval_results.json` (`2026-12-25T13:13:16.655Z`) is a **mixed pre-`thoughtSignature`-fix run** (`40` fallback / `2` `gemini`, 42/42 overall, 0 violations, `2.21` avg tool calls, `2,258 ms` avg latency, `$0.00069` estimated cost). A full 42/42 live Gemini eval has not yet completed due to free-tier RPM `429` limits; live post-fix Gemini 3.5 multi-step tool calling (`thoughtSignature`) is verified separately (3/3 local paced + 2/2 live Render SSE chat).

---

## Trade-offs & Known Limitations

| Area | Trade-off / Current State | Next Step |
|---|---|---|
| **Live LLM Provider** | Live **`gemini / gemini-3.5-flash-lite`** active on Render (with `thoughtSignature` preservation); falls back to `deterministic-mcp-v1` if quota is hit | Free-tier RPM `429` prevents unpaced 42-intent live eval bursts |
| **Turso Transport** | Hrana v2 JSON HTTP wrapper covers `libsql://` / `https://`, not `WsClient` (`wss://`/`ws://`) | Production **`twiggy-genie-prod`** (`aws-ap-south-1`, Delete Protection ON) live and verified (`9/9` tables, `6/6` indexes, `120`/`3,000`, `0` orphans) |
| **Live Deployments** | Backend + MCP: `https://twiggy-genie-t1u3.onrender.com` · Frontend: `https://twiggy-genie-frontend-tcw0.onrender.com` | Exact-origin CORS, rate limiting, live Gemini tool calling, and all 11 MCP tools verified live |
| **Rate Limiting & SSE Events** | In-memory limiter buckets and `EventEmitter` order timers are per-process | Add Redis-backed rate limits / pub-sub if horizontally scaling beyond 1 Render instance |
| **MCP Transport** | Stateless Streamable HTTP (`sessionIdGenerator: undefined`) | Eliminates sticky-session loss; returns HTTP `405` for `GET`/`DELETE` SSE session streams |
| **Profile Budget vs Prompt Budget** | `user.budget` warns (`exceeds_budget: true`) in REST/cart; explicit chat budgets hard-filter to final payable `cart.total` | Keeps browsing flexible while enforcing explicit budget requests strictly |
| **Group Order Sync** | 6–8s HTTP polling on guest pages while `status === "OPEN"` | Simple and stateless; stops polling automatically when finalized |
