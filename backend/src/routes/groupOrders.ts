import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import {
  groupPublicWriteRateLimiter,
  orderWriteRateLimiter,
} from "../middleware/rateLimit";
import { searchSafeDishes } from "../services/catalogService";
import {
  addGroupOrderItem,
  createGroupOrder,
  finalizeGroupOrderToHostCart,
  getGroupOrder,
} from "../services/groupOrderService";
import { GuardrailError } from "../services/guardrails";
import { getDefaultCoordsForCity } from "../utils/geo";

const router = Router();

router.post("/group-orders", orderWriteRateLimiter.middleware, requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const group = await createGroupOrder(req.user!, req.body ?? {});
    return res.status(201).json(group);
  } catch (err) {
    console.error(`Create group order error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Public endpoint so friends can open the shared link without creating an account!
router.get("/group-orders/:code", async (req: Request, res: Response) => {
  try {
    const group = await getGroupOrder(String(req.params.code));
    const coords = getDefaultCoordsForCity(group.city);
    const dishes = await searchSafeDishes(
      {
        id: "group_preview",
        email: "",
        name: "Guest",
        diet: group.diet_lock ?? "nonveg",
        allergens: group.blocked_allergens,
        city: group.city,
        address: coords.address,
        lat: coords.lat,
        lng: coords.lng,
        budget: 1000,
        is_eval: false,
        created_at: "",
      },
      {
        city: group.city,
        limit: 20,
      }
    );
    return res.json({ group, available_dishes: dishes });
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    if (status >= 500) {
      console.error(`Load group order error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
      return res.status(status).json({ error: "Internal server error" });
    }
    const message = err instanceof Error ? err.message : "Group order not found";
    return res.status(status).json({ error: message });
  }
});

router.post("/group-orders/:code/items", groupPublicWriteRateLimiter.middleware, async (req: Request, res: Response) => {
  try {
    const { participant_name, dish_id, quantity } = req.body ?? {};
    if (!dish_id || typeof dish_id !== "string") {
      return res.status(400).json({ error: "dish_id is required" });
    }
    const parsedQty = quantity === undefined || quantity === null ? 1 : Number(quantity);
    if (!Number.isFinite(parsedQty) || parsedQty < 1) {
      return res.status(400).json({ error: "quantity must be a positive number" });
    }
    const group = await addGroupOrderItem(String(req.params.code), {
      participant_name: typeof participant_name === "string" ? participant_name : "Friend",
      dish_id,
      quantity: parsedQty,
    });
    return res.status(201).json({ group });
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
      console.error(`Add group item error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
      return res.status(status).json({ error: "Internal server error" });
    }
    const message = err instanceof Error ? err.message : "Failed to add group item";
    return res.status(status).json({ error: message });
  }
});

router.post(
  "/group-orders/:code/finalize",
  orderWriteRateLimiter.middleware,
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await finalizeGroupOrderToHostCart(
        req.user!,
        String(req.params.code)
      );
      return res.json(result);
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
        console.error(`Finalize group order error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
        return res.status(status).json({ error: "Internal server error", code: "INTERNAL_ERROR" });
      }
      const code = (err as { code?: string }).code;
      const message = err instanceof Error ? err.message : "Failed to import group order";
      return res.status(status).json(code ? { error: message, code } : { error: message });
    }
  }
);

export default router;
