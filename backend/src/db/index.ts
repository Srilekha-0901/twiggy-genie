import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  createClient,
  type Client,
  type InArgs,
  type InStatement,
  type InValue,
  type ResultSet,
  type Row,
  type Transaction,
} from "@libsql/client";
import { CONFIG } from "../config";
import type { Dish, Restaurant } from "../types";

export interface QueryResult {
  rowsAffected: number;
  lastInsertRowid?: bigint;
}

export interface DbExecutor {
  queryOne<T = Record<string, unknown>>(sql: string, args?: InArgs): Promise<T | undefined>;
  queryAll<T = Record<string, unknown>>(sql: string, args?: InArgs): Promise<T[]>;
  run(sql: string, args?: InArgs): Promise<QueryResult>;
  exec(sql: string): Promise<void>;
  batch(statements: InStatement[], mode?: "write" | "read" | "deferred"): Promise<ResultSet[]>;
}

export interface DbClient extends DbExecutor {
  transaction<T>(
    fn: (tx: DbExecutor) => Promise<T>,
    mode?: "write" | "read" | "deferred"
  ): Promise<T>;
  close(): void;
  readonly isRemote: boolean;
  readonly url: string;
  readonly raw: Client;
}

function rowToObject<T>(columns: string[], row: Row): T {
  const obj: Record<string, unknown> = {};
  for (let i = 0; i < columns.length; i++) {
    obj[columns[i]!] = row[i];
  }
  return obj as T;
}

function normalizeArgs(args?: InArgs): InArgs | undefined {
  if (!args) return undefined;
  if (Array.isArray(args)) {
    return args.map((v) => (v === undefined ? null : v)) as InValue[];
  }
  const out: Record<string, InValue> = {};
  for (const [k, v] of Object.entries(args)) {
    out[k] = v === undefined ? null : (v as InValue);
  }
  return out;
}

type LibsqlTarget =
  | { kind: "client"; target: Client }
  | { kind: "transaction"; target: Transaction };

function makeExecutor(conn: LibsqlTarget): DbExecutor {
  const { target } = conn;
  return {
    async queryOne<T = Record<string, unknown>>(
      sql: string,
      args?: InArgs
    ): Promise<T | undefined> {
      const normalized = normalizeArgs(args);
      const res = await target.execute(normalized ? { sql, args: normalized } : sql);
      if (res.rows.length === 0) return undefined;
      return rowToObject<T>(res.columns, res.rows[0]!);
    },

    async queryAll<T = Record<string, unknown>>(
      sql: string,
      args?: InArgs
    ): Promise<T[]> {
      const normalized = normalizeArgs(args);
      const res = await target.execute(normalized ? { sql, args: normalized } : sql);
      return res.rows.map((row) => rowToObject<T>(res.columns, row));
    },

    async run(sql: string, args?: InArgs): Promise<QueryResult> {
      const normalized = normalizeArgs(args);
      const res = await target.execute(normalized ? { sql, args: normalized } : sql);
      return {
        rowsAffected: res.rowsAffected,
        lastInsertRowid: res.lastInsertRowid,
      };
    },

    async exec(sql: string): Promise<void> {
      await target.executeMultiple(sql);
    },

    async batch(
      statements: InStatement[],
      mode: "write" | "read" | "deferred" = "write"
    ): Promise<ResultSet[]> {
      if (statements.length === 0) return [];
      if (conn.kind === "client") {
        return conn.target.batch(statements, mode);
      }
      return conn.target.batch(statements);
    },
  };
}

const REMOTE_DB_SCHEMES = new Set(["libsql:", "https:", "http:", "ws:", "wss:"]);

function describeDbUrlSafely(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    // Never include credentials, query strings (e.g. ?authToken=...), or fragments in errors/logs.
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    const schemeMatch = rawUrl.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:)/);
    return schemeMatch ? `${schemeMatch[1]}<invalid>` : "<invalid>";
  }
}

export function resolveDatabaseTarget(): {
  url: string;
  authToken?: string;
  isRemote: boolean;
} {
  const configuredUrl = CONFIG.TURSO_DATABASE_URL.trim();
  const authToken = CONFIG.TURSO_AUTH_TOKEN.trim();

  if (!configuredUrl) {
    if (CONFIG.IS_PROD) {
      throw new Error(
        "TURSO_DATABASE_URL is required in production. Refusing to fall back to ephemeral local SQLite."
      );
    }

    const resolvedPath = path.resolve(CONFIG.DB_PATH);
    const dir = path.dirname(resolvedPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return {
      url: pathToFileURL(resolvedPath).href,
      isRemote: false,
    };
  }

  const lower = configuredUrl.toLowerCase();
  const isMemory = lower === ":memory:";
  const isFile = isMemory || lower.startsWith("file:");

  if (isFile) {
    if (CONFIG.IS_PROD) {
      throw new Error(
        "TURSO_DATABASE_URL must use a remote Turso/libSQL URL (libsql://, https://, http://, ws://, or wss://) in production. Local file: and :memory: URLs are not permitted."
      );
    }
    if (isMemory) {
      return { url: "file::memory:", isRemote: false };
    }
    const fileBody = configuredUrl.slice(5).trim();
    if (!fileBody || fileBody === "//") {
      throw new Error(
        "TURSO_DATABASE_URL is malformed: local file: URL must include a database path."
      );
    }
    return {
      url: configuredUrl,
      authToken: undefined,
      isRemote: false,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(configuredUrl);
  } catch {
    throw new Error(
      `TURSO_DATABASE_URL is malformed (${describeDbUrlSafely(configuredUrl)}). Expected a valid remote URL such as libsql://<database-host>.`
    );
  }

  const scheme = parsed.protocol.toLowerCase();
  if (!REMOTE_DB_SCHEMES.has(scheme)) {
    throw new Error(
      `Unsupported TURSO_DATABASE_URL scheme "${scheme}". Expected libsql:, https:, http:, ws:, wss:, or (in development only) file:.`
    );
  }

  if (!parsed.hostname) {
    throw new Error(
      `TURSO_DATABASE_URL is malformed: missing hostname for scheme "${scheme}".`
    );
  }

  if (parsed.hash) {
    throw new Error(
      `TURSO_DATABASE_URL is malformed (${describeDbUrlSafely(configuredUrl)}): URL fragments are not supported.`
    );
  }

  if (CONFIG.IS_PROD && !authToken) {
    throw new Error(
      "TURSO_AUTH_TOKEN is required when TURSO_DATABASE_URL points to a remote database in production."
    );
  }

  return {
    url: configuredUrl,
    authToken: authToken || undefined,
    isRemote: true,
  };
}

function isReadOnlyExecuteRequest(req: Record<string, unknown>): boolean {
  if (req.type !== "execute") return false;
  const stmt = req.stmt as { sql?: unknown } | undefined;
  if (typeof stmt?.sql !== "string") return false;
  return /^\s*SELECT\b/i.test(stmt.sql) || /^\s*PRAGMA\s+foreign_keys\b/i.test(stmt.sql);
}

function shouldEnforceForeignKeys(requests: unknown[]): boolean {
  for (const rawReq of requests) {
    if (!rawReq || typeof rawReq !== "object") continue;
    const req = rawReq as Record<string, unknown>;
    if (req.type === "close" || req.type === "store_sql" || req.type === "close_sql") {
      continue;
    }
    if (req.type === "sequence") {
      return true;
    }
    if (req.type === "batch") {
      const batch = req.batch as { steps?: unknown[] } | undefined;
      const firstStmt = (batch?.steps?.[0] as { stmt?: { sql?: unknown } } | undefined)?.stmt;
      if (
        typeof firstStmt?.sql === "string" &&
        /^\s*BEGIN\s+TRANSACTION\s+READONLY\b/i.test(firstStmt.sql)
      ) {
        return false;
      }
      return true;
    }
    if (req.type === "execute" && !isReadOnlyExecuteRequest(req)) {
      return true;
    }
  }
  return false;
}

/**
 * Wraps fetch for remote Hrana v2 HTTP streams so `PRAGMA foreign_keys = ON`
 * is prepended as the very first statement on each new stream (before any write,
 * sequence, or BEGIN transaction), ensuring FK enforcement with zero extra
 * network round-trips.
 */
function createForeignKeyEnforcingFetch(baseFetch: typeof fetch = globalThis.fetch): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const urlPath = new URL(req.url).pathname;
    const contentType = req.headers.get("content-type") || "";

    if (
      req.method !== "POST" ||
      !urlPath.endsWith("/v2/pipeline") ||
      !contentType.includes("application/json")
    ) {
      return baseFetch(req);
    }

    const bodyText = await req.text();
    let parsed: { baton?: string | null; requests?: unknown[] };
    try {
      parsed = JSON.parse(bodyText) as { baton?: string | null; requests?: unknown[] };
    } catch {
      return baseFetch(new Request(req.url, { method: req.method, headers: req.headers, body: bodyText }));
    }

    // Only prepend on the first request of a new stream (no baton yet), strictly before BEGIN/writes.
    if (
      parsed.baton ||
      !Array.isArray(parsed.requests) ||
      !shouldEnforceForeignKeys(parsed.requests)
    ) {
      return baseFetch(new Request(req.url, { method: req.method, headers: req.headers, body: bodyText }));
    }

    const originalLen = parsed.requests.length;
    const modifiedBody = JSON.stringify({
      ...parsed,
      requests: [
        { type: "execute", stmt: { sql: "PRAGMA foreign_keys = ON" } },
        ...parsed.requests,
      ],
    });
    const reqHeaders = new Headers(req.headers);
    reqHeaders.delete("content-length");

    const resp = await baseFetch(
      new Request(req.url, { method: req.method, headers: reqHeaders, body: modifiedBody })
    );

    const respContentType = resp.headers.get("content-type") || "";
    if (!resp.ok || !respContentType.includes("application/json")) {
      return resp;
    }

    const respText = await resp.text();
    let respJson: {
      baton?: string | null;
      base_url?: string | null;
      results?: Array<{ type?: string; error?: unknown }>;
    };
    try {
      respJson = JSON.parse(respText) as typeof respJson;
    } catch {
      const passHeaders = new Headers(resp.headers);
      passHeaders.delete("content-length");
      passHeaders.delete("content-encoding");
      return new Response(respText, { status: resp.status, statusText: resp.statusText, headers: passHeaders });
    }

    if (!Array.isArray(respJson.results) || respJson.results.length !== originalLen + 1) {
      const passHeaders = new Headers(resp.headers);
      passHeaders.delete("content-length");
      passHeaders.delete("content-encoding");
      return new Response(respText, { status: resp.status, statusText: resp.statusText, headers: passHeaders });
    }

    const pragmaResult = respJson.results[0];
    if (pragmaResult?.type === "error" && pragmaResult.error) {
      return new Response(JSON.stringify(pragmaResult.error), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }

    const strippedHeaders = new Headers(resp.headers);
    strippedHeaders.delete("content-length");
    strippedHeaders.delete("content-encoding");
    return new Response(
      JSON.stringify({ ...respJson, results: respJson.results.slice(1) }),
      {
        status: resp.status,
        statusText: resp.statusText,
        headers: strippedHeaders,
      }
    );
  };
}

let dbInstance: DbClient | null = null;
let initPromise: Promise<DbClient> | null = null;

export async function initDb(): Promise<DbClient> {
  if (dbInstance) return dbInstance;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const target = resolveDatabaseTarget();
    const raw = createClient({
      url: target.url,
      authToken: target.authToken,
      ...(target.isRemote ? { fetch: createForeignKeyEnforcingFetch() } : {}),
    });
    const baseExec = makeExecutor({ kind: "client", target: raw });

    const client: DbClient = {
      ...baseExec,
      isRemote: target.isRemote,
      url: target.isRemote ? describeDbUrlSafely(target.url) : target.url,
      raw,
      async transaction<T>(
        fn: (tx: DbExecutor) => Promise<T>,
        mode: "write" | "read" | "deferred" = "write"
      ): Promise<T> {
        const tx = await raw.transaction(mode);
        const txExec = makeExecutor({ kind: "transaction", target: tx });
        try {
          const result = await fn(txExec);
          await tx.commit();
          return result;
        } catch (err) {
          try {
            if (!tx.closed) await tx.rollback();
          } catch {
            // Ignore rollback error if transaction is already closed
          }
          throw err;
        } finally {
          tx.close();
        }
      },
      close(): void {
        if (!raw.closed) {
          raw.close();
        }
        if (dbInstance === client) {
          dbInstance = null;
        }
      },
    };

    try {
      if (!target.isRemote) {
        // WAL mode is managed server-side by Turso; apply only for local SQLite file: mode.
        await client.run("PRAGMA journal_mode = WAL;");
        // Check default before mutating so we verify every newly-opened pooled connection enforces FKs.
        const defaultFkRow = await client.queryOne<{ foreign_keys: number }>("PRAGMA foreign_keys;");
        if (Number(defaultFkRow?.foreign_keys ?? 0) !== 1) {
          throw new Error(
            "Foreign key enforcement (PRAGMA foreign_keys = ON) is not enabled by default on pooled local SQLite connections."
          );
        }
        await client.run("PRAGMA foreign_keys = ON;");
      } else {
        // Verify remote endpoint accepts PRAGMA foreign_keys = ON; ongoing streams enforce it via createForeignKeyEnforcingFetch().
        await client.run("PRAGMA foreign_keys = ON;");
      }

      await initSchema(client);
      await seedCatalogIfEmpty(client);

      dbInstance = client;
      return client;
    } catch (err) {
      raw.close();
      throw err;
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

export async function getDb(): Promise<DbClient> {
  return initDb();
}

async function initSchema(db: DbExecutor): Promise<void> {
  const ddlStatements: string[] = [
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      diet TEXT NOT NULL DEFAULT 'veg',
      allergens_json TEXT NOT NULL DEFAULT '[]',
      city TEXT NOT NULL DEFAULT 'Bengaluru',
      address TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      budget REAL NOT NULL DEFAULT 500,
      is_eval INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS restaurants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      city TEXT NOT NULL,
      cuisine TEXT NOT NULL,
      description TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      rating REAL NOT NULL,
      open_hours TEXT NOT NULL,
      is_open INTEGER NOT NULL,
      price_band INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS dishes (
      id TEXT PRIMARY KEY,
      restaurant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      veg_type TEXT NOT NULL,
      jain_friendly INTEGER NOT NULL,
      spice_level INTEGER NOT NULL,
      allergens_json TEXT NOT NULL DEFAULT '[]',
      price REAL NOT NULL,
      prep_minutes INTEGER NOT NULL,
      rating REAL NOT NULL,
      is_available INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (restaurant_id) REFERENCES restaurants(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(city)`,
    `CREATE INDEX IF NOT EXISTS idx_restaurants_cuisine ON restaurants(cuisine)`,
    `CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id)`,
    `CREATE INDEX IF NOT EXISTS idx_dishes_veg ON dishes(veg_type)`,
    `CREATE TABLE IF NOT EXISTS cart_items (
      user_id TEXT NOT NULL,
      dish_id TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      added_at TEXT NOT NULL,
      PRIMARY KEY (user_id, dish_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (dish_id) REFERENCES dishes(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS order_confirmations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      cart_hash TEXT NOT NULL,
      total_amount REAL NOT NULL,
      requires_high_value_confirm INTEGER NOT NULL DEFAULT 0,
      delivery_address TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL,
      items_json TEXT NOT NULL,
      subtotal REAL NOT NULL,
      tax REAL NOT NULL,
      delivery_fee REAL NOT NULL,
      total REAL NOT NULL,
      delivery_address TEXT NOT NULL,
      city TEXT NOT NULL,
      eta_minutes INTEGER NOT NULL,
      confirmation_id TEXT NOT NULL,
      status_history_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id)`,
    `CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_calls_json TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_chat_user ON chat_messages(user_id)`,
    `CREATE TABLE IF NOT EXISTS group_orders (
      code TEXT PRIMARY KEY,
      host_user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      city TEXT NOT NULL,
      diet_lock TEXT,
      blocked_allergens_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'OPEN',
      created_at TEXT NOT NULL,
      FOREIGN KEY (host_user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS group_order_items (
      id TEXT PRIMARY KEY,
      group_code TEXT NOT NULL,
      participant_name TEXT NOT NULL,
      dish_id TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      added_at TEXT NOT NULL,
      FOREIGN KEY (group_code) REFERENCES group_orders(code) ON DELETE CASCADE,
      FOREIGN KEY (dish_id) REFERENCES dishes(id) ON DELETE CASCADE
    )`,
  ];

  await db.batch(ddlStatements, "write");

  // Safe incremental migration for existing SQLite DBs created before is_available existed
  const dishCols = await db.queryAll<{ name: string }>("PRAGMA table_info(dishes)");
  if (!dishCols.some((c) => c.name === "is_available")) {
    try {
      await db.run("ALTER TABLE dishes ADD COLUMN is_available INTEGER NOT NULL DEFAULT 1");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/duplicate column name/i.test(msg)) {
        throw err;
      }
    }
  }
}

function isDbClient(exec: DbExecutor): exec is DbClient {
  return "transaction" in exec && typeof (exec as DbClient).transaction === "function";
}

export async function seedCatalogIfEmpty(
  db: DbExecutor,
  force = false
): Promise<{
  restaurantsSeeded: number;
  dishesSeeded: number;
}> {
  const existing = await db.queryOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM restaurants"
  );
  const existingDishes = await db.queryOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM dishes"
  );
  if (
    !force &&
    Number(existing?.count ?? 0) >= 120 &&
    Number(existingDishes?.count ?? 0) >= 3000
  ) {
    return { restaurantsSeeded: 0, dishesSeeded: 0 };
  }

  const restaurantsPath = path.join(CONFIG.DATA_DIR, "restaurants.json");
  const dishesPath = path.join(CONFIG.DATA_DIR, "dishes.json");

  if (!fs.existsSync(restaurantsPath) || !fs.existsSync(dishesPath)) {
    throw new Error(`Dataset files not found in ${CONFIG.DATA_DIR}`);
  }

  const restaurants = JSON.parse(
    fs.readFileSync(restaurantsPath, "utf8")
  ) as Restaurant[];
  const dishes = JSON.parse(fs.readFileSync(dishesPath, "utf8")) as Dish[];

  const restaurantStmts: InStatement[] = restaurants.map((r) => ({
    sql: `
      INSERT INTO restaurants (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name,
        city=excluded.city,
        cuisine=excluded.cuisine,
        description=excluded.description,
        lat=excluded.lat,
        lng=excluded.lng,
        rating=excluded.rating,
        open_hours=excluded.open_hours,
        is_open=excluded.is_open,
        price_band=excluded.price_band
    `,
    args: [
      r.id,
      r.name,
      r.city,
      r.cuisine,
      r.description,
      r.lat,
      r.lng,
      r.rating,
      r.open_hours,
      r.is_open ? 1 : 0,
      r.price_band,
    ],
  }));

  const dishStmts: InStatement[] = dishes.map((d) => ({
    sql: `
      INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens_json, price, prep_minutes, rating)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        restaurant_id=excluded.restaurant_id,
        name=excluded.name,
        veg_type=excluded.veg_type,
        jain_friendly=excluded.jain_friendly,
        spice_level=excluded.spice_level,
        allergens_json=excluded.allergens_json,
        price=excluded.price,
        prep_minutes=excluded.prep_minutes,
        rating=excluded.rating
    `,
    args: [
      d.id,
      d.restaurant_id,
      d.name,
      d.veg_type,
      d.jain_friendly ? 1 : 0,
      d.spice_level,
      JSON.stringify(d.allergens ?? []),
      d.price,
      d.prep_minutes,
      d.rating,
    ],
  }));

  const CHUNK_SIZE = 250;
  const allStatements = [...restaurantStmts, ...dishStmts];
  const runChunks = async (exec: DbExecutor): Promise<void> => {
    for (let i = 0; i < allStatements.length; i += CHUNK_SIZE) {
      await exec.batch(allStatements.slice(i, i + CHUNK_SIZE), "write");
    }
  };

  if (isDbClient(db)) {
    await db.transaction(runChunks, "write");
  } else {
    await runChunks(db);
  }

  return { restaurantsSeeded: restaurants.length, dishesSeeded: dishes.length };
}

export function resetDbForTests(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
  initPromise = null;
}
