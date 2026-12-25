import { Router, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { orderWriteRateLimiter } from "../middleware/rateLimit";
import { GuardrailError } from "../services/guardrails";
import {
  advanceOrderStatus,
  cancelOrder,
  getOrderById,
  listOrders,
  orderEvents,
  placeOrder,
  previewOrder,
  updateOrderStatus,
} from "../services/orderService";
import type { OrderRecord } from "../types";

const router = Router();

router.post("/orders/preview", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const preview = await previewOrder(req.user!);
    return res.json(preview);
  } catch (err) {
    if (err instanceof GuardrailError) {
      return res.status(err.status).json({
        error: err.message,
        code: err.code,
        violations: err.violations,
      });
    }
    const status = (err as { status?: number }).status ?? 500;
    if (status >= 500) {
      console.error(`Preview order error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
      return res.status(status).json({ error: "Internal server error" });
    }
    const message = err instanceof Error ? err.message : "Preview failed";
    return res.status(status).json({ error: message });
  }
});

router.post("/orders", orderWriteRateLimiter.middleware, requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { confirmation_id, confirm_high_value } = req.body ?? {};
    const order = await placeOrder(req.user!, confirmation_id, {
      confirm_high_value: Boolean(confirm_high_value),
    });
    return res.status(201).json(order);
  } catch (err) {
    if (err instanceof GuardrailError) {
      return res.status(err.status).json({
        error: err.message,
        code: err.code,
        violations: err.violations,
      });
    }
    const status = (err as { status?: number }).status ?? 500;
    if (status >= 500) {
      console.error(`Place order error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
      return res.status(status).json({ error: "Internal server error" });
    }
    const message = err instanceof Error ? err.message : "Order placement failed";
    return res.status(status).json({ error: message });
  }
});

router.get("/orders", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    return res.json({ orders: await listOrders(req.user!) });
  } catch (err) {
    console.error(`List orders error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/orders/:id", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    return res.json(await getOrderById(req.user!, String(req.params.id)));
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    if (status >= 500) {
      console.error(`Get order error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
      return res.status(status).json({ error: "Internal server error" });
    }
    const message = err instanceof Error ? err.message : "Order not found";
    return res.status(status).json({ error: message });
  }
});

router.post("/orders/:id/cancel", orderWriteRateLimiter.middleware, requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    return res.json(await cancelOrder(req.user!, String(req.params.id)));
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    if (status >= 500) {
      console.error(`Cancel order error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
      return res.status(status).json({ error: "Internal server error" });
    }
    const message = err instanceof Error ? err.message : "Cancel failed";
    return res.status(status).json({ error: message });
  }
});

router.patch("/orders/:id/status", orderWriteRateLimiter.middleware, requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { status } = req.body ?? {};
    const updated = await updateOrderStatus(req.user!, String(req.params.id), status);
    return res.json(updated);
  } catch (err) {
    const statusCode = (err as { status?: number }).status ?? 500;
    if (statusCode >= 500) {
      console.error(`Update order status error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
      return res.status(statusCode).json({ error: "Internal server error", code: "INTERNAL_ERROR" });
    }
    const code = (err as { code?: string }).code ?? "ORDER_ERROR";
    const message = err instanceof Error ? err.message : "Status update failed";
    return res.status(statusCode).json({ error: message, code });
  }
});

router.post("/orders/:id/advance", orderWriteRateLimiter.middleware, requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const updated = await advanceOrderStatus(req.user!.id, String(req.params.id));
    if (!updated) {
      return res.status(404).json({ error: "Order not found" });
    }
    return res.json(updated);
  } catch (err) {
    console.error(`Advance order error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
    return res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * SSE stream for live order status updates pushed into the Genie chat UI (G3).
 */
router.get("/orders/:id/stream", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  let order: OrderRecord;
  try {
    order = await getOrderById(req.user!, String(req.params.id));
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 404) {
      return res.status(404).json({ error: "Order not found" });
    }
    console.error(`Order stream error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
    return res.status(500).json({ error: "Internal server error", code: "INTERNAL_ERROR" });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const send = (payload: OrderRecord) => {
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    }
  };

  send(order);

  // Close immediately when order is already in a terminal state (prevents leaking keepalive timers/connections).
  if (order.status === "DELIVERED" || order.status === "CANCELLED") {
    if (!res.writableEnded) res.end();
    return;
  }

  const eventName = `order:${order.id}`;
  const listener = (updated: OrderRecord) => {
    send(updated);
    if (updated.status === "DELIVERED" || updated.status === "CANCELLED") {
      clearInterval(keepAlive);
      orderEvents.off(eventName, listener);
      if (!res.writableEnded) res.end();
    }
  };

  orderEvents.on(eventName, listener);

  const keepAlive = setInterval(() => {
    if (!res.writableEnded) {
      res.write(": ping\n\n");
    }
  }, 15000);

  req.on("close", () => {
    clearInterval(keepAlive);
    orderEvents.off(eventName, listener);
  });
});

export default router;
