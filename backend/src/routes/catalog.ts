import { Router, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import {
  getCuisines,
  getMenu,
  searchRestaurants,
  searchSafeDishes,
} from "../services/catalogService";
import { getContextSuggestions } from "../services/preferenceService";

const router = Router();

router.get("/cuisines", (_req, res: Response) => {
  return res.json({ cuisines: getCuisines() });
});

router.get("/restaurants", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const q = req.query;
    const result = searchRestaurants(req.user!, {
      city: typeof q.city === "string" ? q.city : undefined,
      cuisine: typeof q.cuisine === "string" ? q.cuisine : undefined,
      query: typeof q.query === "string" ? q.query : undefined,
      veg_only: q.veg_only === "true",
      jain_only: q.jain_only === "true",
      max_price: q.max_price ? Number(q.max_price) : undefined,
      min_rating: q.min_rating ? Number(q.min_rating) : undefined,
      max_eta_minutes: q.max_eta_minutes ? Number(q.max_eta_minutes) : undefined,
      min_spice_level: q.min_spice_level ? Number(q.min_spice_level) : undefined,
      max_spice_level: q.max_spice_level ? Number(q.max_spice_level) : undefined,
      include_closed: q.include_closed === "true",
      limit: q.limit ? Number(q.limit) : 20,
    });
    return res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to search restaurants";
    return res.status(500).json({ error: message });
  }
});

router.get("/restaurants/:id/menu", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const q = req.query;
    const result = getMenu(req.user!, String(req.params.id), {
      safe_only: q.safe_only === "true",
      veg_only: q.veg_only === "true",
      jain_only: q.jain_only === "true",
      available_only: q.available_only === "true",
      max_price: q.max_price ? Number(q.max_price) : undefined,
      max_eta_minutes: q.max_eta_minutes ? Number(q.max_eta_minutes) : undefined,
      min_spice_level: q.min_spice_level ? Number(q.min_spice_level) : undefined,
      max_spice_level: q.max_spice_level ? Number(q.max_spice_level) : undefined,
      query: typeof q.query === "string" ? q.query : undefined,
    });
    return res.json(result);
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    const message = err instanceof Error ? err.message : "Failed to load menu";
    return res.status(status).json({ error: message });
  }
});

router.get("/dishes", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const q = req.query;
    const dishes = searchSafeDishes(req.user!, {
      city: typeof q.city === "string" ? q.city : undefined,
      query: typeof q.query === "string" ? q.query : undefined,
      dish_name_only: true,
      cuisine: typeof q.cuisine === "string" ? q.cuisine : undefined,
      veg_only: q.veg_only === "true",
      jain_only: q.jain_only === "true",
      max_price: q.max_price ? Number(q.max_price) : undefined,
      max_eta_minutes: q.max_eta_minutes ? Number(q.max_eta_minutes) : undefined,
      min_spice_level: q.min_spice_level ? Number(q.min_spice_level) : undefined,
      max_spice_level: q.max_spice_level ? Number(q.max_spice_level) : undefined,
      include_unsafe: q.include_unsafe === "true",
      limit: q.limit ? Number(q.limit) : 25,
    });
    return res.json({ dishes, total_found: dishes.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to search dishes";
    return res.status(500).json({ error: message });
  }
});

router.get("/suggestions", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const suggestions = getContextSuggestions(req.user!);
    return res.json(suggestions);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to load suggestions";
    return res.status(500).json({ error: message });
  }
});

export default router;
