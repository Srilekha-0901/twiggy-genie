import { Router, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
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

router.post("/orders/preview", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const preview = previewOrder(req.user!);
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
    const message = err instanceof Error ? err.message : "Preview failed";
    return res.status(status).json({ error: message });
  }
});

router.post("/orders", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const { confirmation_id, confirm_high_value } = req.body ?? {};
    const order = placeOrder(req.user!, confirmation_id, {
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
    const message = err instanceof Error ? err.message : "Order placement failed";
    return res.status(status).json({ error: message });
  }
});

router.get("/orders", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  return res.json({ orders: listOrders(req.user!) });
});

router.get("/orders/:id", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    return res.json(getOrderById(req.user!, String(req.params.id)));
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    const message = err instanceof Error ? err.message : "Order not found";
    return res.status(status).json({ error: message });
  }
});

router.post("/orders/:id/cancel", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    return res.json(cancelOrder(req.user!, String(req.params.id)));
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    const message = err instanceof Error ? err.message : "Cancel failed";
    return res.status(status).json({ error: message });
  }
});

router.patch("/orders/:id/status", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const { status } = req.body ?? {};
    const updated = updateOrderStatus(req.user!, String(req.params.id), status);
    return res.json(updated);
  } catch (err) {
    const statusCode = (err as { status?: number }).status ?? 500;
    const code = (err as { code?: string }).code ?? "ORDER_ERROR";
    const message = err instanceof Error ? err.message : "Status update failed";
    return res.status(statusCode).json({ error: message, code });
  }
});

router.post("/orders/:id/advance", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const updated = advanceOrderStatus(req.user!.id, String(req.params.id));
  if (!updated) {
    return res.status(404).json({ error: "Order not found" });
  }
  return res.json(updated);
});

/**
 * SSE stream for live order status updates pushed into the Genie chat UI (G3).
 */
router.get("/orders/:id/stream", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  let order: OrderRecord;
  try {
    order = getOrderById(req.user!, String(req.params.id));
  } catch {
    return res.status(404).json({ error: "Order not found" });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const send = (payload: OrderRecord) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  send(order);

  const eventName = `order:${order.id}`;
  const listener = (updated: OrderRecord) => {
    send(updated);
    if (updated.status === "DELIVERED" || updated.status === "CANCELLED") {
      clearInterval(keepAlive);
      orderEvents.off(eventName, listener);
      res.end();
    }
  };

  orderEvents.on(eventName, listener);

  const keepAlive = setInterval(() => {
    res.write(": ping\n\n");
  }, 15000);

  req.on("close", () => {
    clearInterval(keepAlive);
    orderEvents.off(eventName, listener);
  });
});

export default router;
