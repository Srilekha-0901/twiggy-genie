import express, { type Request, type Response } from "express";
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

  app.use(
    cors({
      origin: CONFIG.FRONTEND_ORIGIN === "*" ? true : CONFIG.FRONTEND_ORIGIN.split(","),
      credentials: true,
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

  return app;
}

if (require.main === module) {
  const app = createApp();
  app.listen(CONFIG.PORT, "0.0.0.0", () => {
    const provider = detectActiveProvider();
    console.log(
      `Twiggy Genie running on http://localhost:${CONFIG.PORT} (MCP: /mcp, Eval Token: /api/eval/token, Agent: ${provider.provider}/${provider.model})`
    );
  });
}
