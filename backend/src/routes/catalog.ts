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

router.get("/cuisines", async (_req, res: Response) => {
  try {
    return res.json({ cuisines: await getCuisines() });
  } catch (err) {
    console.error(`Load cuisines error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/restaurants", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const q = req.query;
    const result = await searchRestaurants(req.user!, {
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
    console.error(`Search restaurants error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/restaurants/:id/menu", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const q = req.query;
    const result = await getMenu(req.user!, String(req.params.id), {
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
    if (status >= 500) {
      console.error(`Load menu error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
      return res.status(status).json({ error: "Internal server error" });
    }
    const message = err instanceof Error ? err.message : "Failed to load menu";
    return res.status(status).json({ error: message });
  }
});

router.get("/dishes", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const q = req.query;
    const dishes = await searchSafeDishes(req.user!, {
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
    console.error(`Search dishes error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/suggestions", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const suggestions = await getContextSuggestions(req.user!);
    return res.json(suggestions);
  } catch (err) {
    console.error(`Load suggestions error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
    return res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
