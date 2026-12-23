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

## Features Checklist

- **M1–M6 (All Mandatory):** Auth & profiles, Commerce API + ETA + lifecycle simulator, Remote Streamable HTTP MCP server, multi-turn Genie agent with clarifying questions & confirmations, code-enforced guardrails, reproducible eval script across all 40 sample intents.
- **G1–G3 (Good to Have):** SSE streaming replies with expandable tool-call trace pills, preference memory (`"Your usual from ...?"`), live SSE order tracking pushed directly into Genie chat.
- **Bonus:** Voice ordering (Web Speech API mic input + spoken replies toggle), **Hinglish** understanding & replies, **Group Orders** via public shareable `/group/[code]` link locked to host diet/allergens, and **time-of-day + city weather** contextual suggestions.

---

## Eval Results (M6)

Run reproducibly with:
```bash
cd backend && npm run eval
```

Full report saved to `backend/evals/eval_results.json`. Evaluated on **all 40 intents** from `data/twiggy_genie_v1/intents.json`:

| Run | Provider / Model | Task Success | Constraint Violations | Avg Tool Calls | Avg Latency | Cost (USD) |
|---|---|---|---|---|---|---|
| Initial run | `fallback / deterministic-mcp-v1` | **38/40 (95.0%)** | 2 (5.0%) | 2.28 | 19 ms | $0.00000 |
| **After fix** | **`fallback / deterministic-mcp-v1`** | **40/40 (100.0%)** | **0 (0.0%)** | **2.38** | **34 ms** | **$0.00000** |

> **Honesty note:** No external LLM API key was configured in the local run environment, so the numbers above reflect the built-in `deterministic-mcp-v1` fallback engine executing the real MCP tool pipeline and SQLite guardrails end-to-end. **Live LLM evaluation has not been performed yet.** Set `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, or `OPENAI_API_KEY` in `backend/.env` and re-run `npm run eval` to benchmark any live LLM provider with token & cost reporting.

### What Failed in the Initial Eval & What We Changed
- **Intents #13 & #27 (`"a dessert under 150"`):** `parseQuantity()` used an optional unit group (`\b(\d{1,2})\s*(?:plates?)?`), which matched `15` inside `150` and added **15× Fruit Custard / Gulab Jamun (₹1,500 > ₹150)**.  
  **Fix:** Strip price/ETA/budget clauses before parsing quantities and enforce trailing word boundaries on quantity digits.
- **Intent #01 (`"order something spicy under 300 that arrives in 30 minutes"`):** The named-restaurant regex `/(?:from|at)\s+([A-Za-z][A-Za-z\s]+\d+)/i` matched `"at arrives in 30"` inside `"that arrives in 30"`.  
  **Fix:** Require word boundary `\b(?:from|at)\b` and capitalized restaurant name pattern.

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
- **Frontend:** Deploy `frontend/` on **Vercel** with `NEXT_PUBLIC_API_URL=https://<your-backend-url>`.
