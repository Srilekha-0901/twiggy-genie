import { Router, type Response } from "express";
import {
  clearChatHistory,
  getChatHistory,
  runGenieTurn,
} from "../agent/genieAgent";
import { detectActiveProvider } from "../agent/llmProviders";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";

const router = Router();

router.get("/chat/provider", (_req, res: Response) => {
  return res.json(detectActiveProvider());
});

router.get("/chat/history", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  return res.json({ messages: getChatHistory(req.user!.id) });
});

router.delete("/chat/history", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  clearChatHistory(req.user!.id);
  return res.json({ ok: true });
});

/**
 * SSE streaming endpoint for Twiggy Genie chat.
 * Events: tool_call, delta, cart, preview, order, done, error
 */
router.post("/chat", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const message =
    typeof req.body?.message === "string" ? req.body.message.trim() : "";
  if (!message) {
    return res.status(400).json({ error: "message is required" });
  }

  const wantsStream =
    req.headers.accept?.includes("text/event-stream") ||
    req.body?.stream !== false;

  if (!wantsStream) {
    try {
      const output = await runGenieTurn(req.user!, message);
      return res.json(output);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Agent error";
      return res.status(500).json({ error: msg });
    }
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const emit = (event: string, data: unknown) => {
    if (!res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  try {
    const output = await runGenieTurn(req.user!, message, {
      onToolCall: (trace) => emit("tool_call", trace),
      onDelta: (chunk) => emit("delta", { text: chunk }),
      onCart: (cart) => emit("cart", cart),
      onPreview: (preview) => emit("preview", preview),
      onOrder: (order) => emit("order", order),
      onGroupOrder: (groupOrder) => emit("group_order", groupOrder),
    });

    emit("done", {
      reply: output.reply,
      toolTraces: output.toolTraces,
      provider: output.provider,
      model: output.model,
      guardrailTriggered: output.guardrailTriggered,
      groupOrder: output.groupOrder ?? null,
    });
  } catch (err) {
    emit("error", {
      error: err instanceof Error ? err.message : "Genie encountered an error",
    });
  } finally {
    if (!res.writableEnded) res.end();
  }
});

export default router;
