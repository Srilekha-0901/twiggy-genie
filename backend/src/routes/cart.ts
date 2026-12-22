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

router.get("/cart", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  return res.json(getCart(req.user!));
});

router.post("/cart/items", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const { dish_id, quantity } = req.body ?? {};
    if (!dish_id || typeof dish_id !== "string") {
      return res.status(400).json({ error: "dish_id is required" });
    }
    const cart = addToCart(req.user!, dish_id, quantity ?? 1);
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
    const message = err instanceof Error ? err.message : "Failed to add item";
    return res.status(status).json({ error: message });
  }
});

router.patch("/cart/items/:dishId", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const { quantity } = req.body ?? {};
    const cart = updateCartQuantity(req.user!, String(req.params.dishId), Number(quantity));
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
    const message = err instanceof Error ? err.message : "Failed to update cart item";
    return res.status(status).json({ error: message });
  }
});

router.delete("/cart/items/:dishId", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const cart = removeFromCart(req.user!, String(req.params.dishId));
  return res.json(cart);
});

router.delete("/cart", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const cart = clearCart(req.user!);
  return res.json(cart);
});

export default router;
