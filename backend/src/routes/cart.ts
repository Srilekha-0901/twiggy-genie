import { Router, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import {
  addToCart,
  clearCart,
  getCart,
  removeFromCart,
  updateCartQuantity,
} from "../services/cartService";
import { GuardrailError } from "../services/guardrails";

const router = Router();

router.get("/cart", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    return res.json(await getCart(req.user!));
  } catch (err) {
    console.error(`Load cart error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/cart/items", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { dish_id, quantity } = req.body ?? {};
    if (!dish_id || typeof dish_id !== "string") {
      return res.status(400).json({ error: "dish_id is required" });
    }
    const cart = await addToCart(req.user!, dish_id, quantity ?? 1);
    return res.status(201).json(cart);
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
      console.error(`Add cart item error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
      return res.status(status).json({ error: "Internal server error" });
    }
    const message = err instanceof Error ? err.message : "Failed to add item";
    return res.status(status).json({ error: message });
  }
});

router.patch("/cart/items/:dishId", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { quantity } = req.body ?? {};
    const cart = await updateCartQuantity(req.user!, String(req.params.dishId), Number(quantity));
    return res.json(cart);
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
      console.error(`Update cart item error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
      return res.status(status).json({ error: "Internal server error" });
    }
    const message = err instanceof Error ? err.message : "Failed to update cart item";
    return res.status(status).json({ error: message });
  }
});

router.delete("/cart/items/:dishId", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const cart = await removeFromCart(req.user!, String(req.params.dishId));
    return res.json(cart);
  } catch (err) {
    console.error(`Remove cart item error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/cart", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const cart = await clearCart(req.user!);
    return res.json(cart);
  } catch (err) {
    console.error(`Clear cart error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
    return res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
