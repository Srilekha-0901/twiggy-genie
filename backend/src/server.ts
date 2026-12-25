import express, { type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import { assertProductionJwtSecret, CONFIG } from "./config";
import { getDb } from "./db";
import { handleMcpRequest } from "./mcp/server";
import authRoutes from "./routes/auth";
import catalogRoutes from "./routes/catalog";
import cartRoutes from "./routes/cart";
import orderRoutes from "./routes/orders";
import chatRoutes from "./routes/chat";
import groupOrderRoutes from "./routes/groupOrders";
import { detectActiveProvider } from "./agent/llmProviders";
import { recoverActiveOrders } from "./services/orderService";
import { normalizeOrigin, parseOriginConfig } from "./utils/cors";
import { mcpRateLimiter } from "./middleware/rateLimit";

export function parseAllowedOrigins(
  raw: string,
  isProd = CONFIG.IS_PROD
): string[] | "*" {
  const result = parseOriginConfig(raw, { isProd });
  if (result.allowAll && !isProd) return "*";
  return result.origins;
}

export async function createApp(): Promise<express.Express> {
  // Initialize database (local SQLite file: or remote Turso libSQL) & seed dataset on startup
  const db = await getDb();
  const rRow = await db.queryOne<{ c: number }>("SELECT COUNT(*) AS c FROM restaurants");
  const dRow = await db.queryOne<{ c: number }>("SELECT COUNT(*) AS c FROM dishes");
  const rCount = Number(rRow?.c ?? 0);
  const dCount = Number(dRow?.c ?? 0);

  // Safely recover/catch up active orders after backend restarts using ORDER_STEP_SECONDS
  const recovery = await recoverActiveOrders();
  if (recovery.recovered > 0 || recovery.resumed > 0) {
    console.log(
      `Order recovery complete: ${recovery.recovered} caught up, ${recovery.resumed} timer(s) resumed.`
    );
  }

  const app = express();
  if (CONFIG.IS_PROD) {
    // Respect Render/reverse-proxy X-Forwarded-For for accurate per-client req.ip rate limiting.
    app.set("trust proxy", 1);
  }
  const originConfig = parseOriginConfig(CONFIG.FRONTEND_ORIGIN, {
    isProd: CONFIG.IS_PROD,
  });
  const allowedOrigins: string[] | "*" =
    originConfig.allowAll && !CONFIG.IS_PROD ? "*" : originConfig.origins;

  if (CONFIG.IS_PROD) {
    if (originConfig.invalidEntries.length > 0) {
      console.warn(
        `WARNING: Ignoring invalid FRONTEND_ORIGIN entries: ${originConfig.invalidEntries.join(", ")}`
      );
    }
    if (originConfig.origins.length === 0) {
      console.warn(
        "WARNING: FRONTEND_ORIGIN is missing or contains no valid HTTP/HTTPS origin. Production CORS is failing closed (denying cross-origin browser requests) and group-order share_url will be omitted."
      );
    }
  }

  app.use(
    cors({
      origin: (origin, callback) => {
        // Allow server-to-server, curl, health checks, and MCP clients with no Origin header
        if (!origin) {
          callback(null, true);
          return;
        }
        if (allowedOrigins === "*") {
          callback(null, true);
          return;
        }
        const normalized = normalizeOrigin(origin);
        if (normalized && allowedOrigins.includes(normalized)) {
          callback(null, true);
          return;
        }
        callback(
          Object.assign(new Error(`Origin "${origin}" is not allowed by CORS`), {
            status: 403,
            code: "CORS_ORIGIN_DENIED",
          })
        );
      },
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "Accept",
        "Mcp-Session-Id",
        "Mcp-Protocol-Version",
      ],
      exposedHeaders: [
        "Mcp-Session-Id",
        "Retry-After",
        "X-RateLimit-Limit",
        "X-RateLimit-Remaining",
        "X-RateLimit-Reset",
      ],
    })
  );
  app.use(express.json({ limit: "2mb" }));

  // Health / discovery endpoint
  app.get("/", (_req: Request, res: Response) => {
    const provider = detectActiveProvider();
    res.json({
      service: "Twiggy Genie Backend & MCP Server",
      status: "ok",
      restaurants: rCount,
      dishes: dCount,
      mcp_endpoint: "/mcp",
      eval_token_endpoint: "/api/eval/token",
      agent_provider: provider,
    });
  });

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ status: "ok", restaurants: rCount, dishes: dCount });
  });

  // Remote Streamable HTTP MCP endpoint (authenticated per user via Bearer token)
  app.all("/mcp", mcpRateLimiter.middleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
      await handleMcpRequest(req, res);
    } catch (err) {
      const errCode = (err as { code?: string })?.code;
      const errName = err instanceof Error ? err.name : "UnknownError";
      console.error(`Unexpected MCP handler error (${errCode || errName})`);
      if (res.headersSent) {
        if (!res.writableEnded) {
          res.end();
        }
        return;
      }
      next(
        Object.assign(new Error("Internal server error"), {
          status: 500,
          code: "INTERNAL_ERROR",
        })
      );
    }
  });

  // REST API routes
  app.use("/api", authRoutes);
  app.use("/api", catalogRoutes);
  app.use("/api", cartRoutes);
  app.use("/api", orderRoutes);
  app.use("/api", chatRoutes);
  app.use("/api", groupOrderRoutes);

  // Consistent JSON 404 for unknown API routes
  app.use("/api", (_req: Request, res: Response) => {
    res.status(404).json({ error: "API endpoint not found", code: "NOT_FOUND" });
  });

  // Global JSON error handler (handles malformed JSON, CORS denials, and unexpected errors)
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      return next(err);
    }
    const errObj = err as { status?: number; type?: string; code?: string; message?: string };
    if (errObj?.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Invalid JSON request body", code: "INVALID_JSON" });
    }
    const status = typeof errObj?.status === "number" ? errObj.status : 500;
    const code = errObj?.code || (status === 500 ? "INTERNAL_ERROR" : "REQUEST_ERROR");
    const message =
      status === 500 && CONFIG.IS_PROD
        ? "Internal server error"
        : errObj?.message || "Request failed";
    return res.status(status).json({ error: message, code });
  });

  return app;
}

if (require.main === module) {
  void (async () => {
    assertProductionJwtSecret(CONFIG.JWT_SECRET, CONFIG.IS_PROD);
    const app = await createApp();
    app.listen(CONFIG.PORT, "0.0.0.0", () => {
      const provider = detectActiveProvider();
      console.log(
        `Twiggy Genie running on port ${CONFIG.PORT} (env=${CONFIG.NODE_ENV}, MCP: /mcp, Eval Token: /api/eval/token, Agent: ${provider.provider}/${provider.model})`
      );
    });
  })().catch((err) => {
    console.error("Failed to start Twiggy Genie server:", err);
    process.exit(1);
  });
}
