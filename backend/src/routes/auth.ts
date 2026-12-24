import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import {
  createEvalUser,
  getOrCreateDemoUser,
  loginUser,
  signupUser,
  updateUserProfile,
} from "../services/authService";

const router = Router();

/**
 * REQUIRED EVAL CONTRACT:
 * POST /api/eval/token
 * Body: { diet, allergens, city, budget }
 * Returns: { token, user } (token usable as MCP Bearer token)
 */
router.post("/eval/token", (req: Request, res: Response) => {
  try {
    const { diet, allergens, city, budget } = req.body ?? {};
    const { user, token } = createEvalUser({ diet, allergens, city, budget });
    return res.status(200).json({
      token,
      user: {
        id: user.id,
        diet: user.diet,
        allergens: user.allergens,
        city: user.city,
        address: user.address,
        budget: user.budget,
      },
    });
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    const message = err instanceof Error ? err.message : "Token generation failed";
    if (status === 400) {
      return res.status(400).json({
        error: message,
        hint: "Send JSON with header Content-Type: application/json including required fields 'diet' and 'city'.",
        expected_body: {
          diet: "veg | jain | eggetarian | nonveg",
          city: "Bengaluru",
          allergens: ["peanut"],
          budget: 500,
        },
      });
    }
    return res.status(status).json({ error: message });
  }
});

router.post("/auth/signup", async (req: Request, res: Response) => {
  try {
    const result = await signupUser(req.body ?? {});
    return res.status(201).json(result);
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    const message = err instanceof Error ? err.message : "Signup failed";
    return res.status(status).json({ error: message });
  }
});

router.post("/auth/login", async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body ?? {};
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }
    const result = await loginUser(email, password);
    return res.json(result);
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    const message = err instanceof Error ? err.message : "Login failed";
    return res.status(status).json({ error: message });
  }
});

router.post("/auth/demo", async (_req: Request, res: Response) => {
  try {
    const result = await getOrCreateDemoUser();
    return res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Demo login failed";
    return res.status(500).json({ error: message });
  }
});

router.get("/auth/profile", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  return res.json({ user: req.user });
});

router.put("/auth/profile", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const updated = updateUserProfile(req.user!.id, req.body ?? {});
    return res.json({ user: updated });
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    const message = err instanceof Error ? err.message : "Profile update failed";
    return res.status(status).json({ error: message });
  }
});

export default router;
