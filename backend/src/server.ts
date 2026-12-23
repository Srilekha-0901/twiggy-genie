import express, { type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import { CONFIG } from "./config";
import { getDb } from "./db";
import { handleMcpRequest } from "./mcp/server";
import authRoutes from "./routes/auth";
import catalogRoutes from "./routes/catalog";
import cartRoutes from "./routes/cart";
import orderRoutes from "./routes/orders";
import chatRoutes from "./routes/chat";
import groupOrderRoutes from "./routes/groupOrders";
import { detectActiveProvider } from "./agent/llmProviders";

export function parseAllowedOrigins(raw: string): string[] | "*" {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "*") return "*";
  const origins = trimmed
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return origins.length > 0 ? origins : "*";
}

export function createApp() {
  // Initialize SQLite database & seed dataset on startup
  const db = getDb();
  const rCount = (
    db.prepare("SELECT COUNT(*) AS c FROM restaurants").get() as { c: number }
  ).c;
  const dCount = (
    db.prepare("SELECT COUNT(*) AS c FROM dishes").get() as { c: number }
  ).c;

  const app = express();
  const allowedOrigins = parseAllowedOrigins(CONFIG.FRONTEND_ORIGIN);

  app.use(
    cors({
      origin: (origin, callback) => {
        // Allow server-to-server, curl, health checks, and MCP clients with no Origin header
        if (!origin) {
          callback(null, true);
          return;
        }
        const normalized = origin.trim().replace(/\/+$/, "");
        if (allowedOrigins === "*" || allowedOrigins.includes(normalized)) {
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
      exposedHeaders: ["Mcp-Session-Id"],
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
  app.all("/mcp", (req: Request, res: Response) => {
    void handleMcpRequest(req, res);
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
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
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
  if (CONFIG.IS_PROD) {
    if (CONFIG.FRONTEND_ORIGIN.trim() === "*") {
      console.warn(
        "WARNING: FRONTEND_ORIGIN is '*'. Set it to your deployed frontend URL (comma-separated if multiple) for strict production CORS."
      );
    }
    if (CONFIG.JWT_SECRET === "twiggy-genie-dev-secret-change-in-prod") {
      console.warn(
        "WARNING: JWT_SECRET is using the development fallback. Set a strong secret in your production environment."
      );
    }
  }
  const app = createApp();
  app.listen(CONFIG.PORT, "0.0.0.0", () => {
    const provider = detectActiveProvider();
    console.log(
      `Twiggy Genie running on port ${CONFIG.PORT} (env=${CONFIG.NODE_ENV}, MCP: /mcp, Eval Token: /api/eval/token, Agent: ${provider.provider}/${provider.model})`
    );
  });
}
