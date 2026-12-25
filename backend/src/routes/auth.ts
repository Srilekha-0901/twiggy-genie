import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { authRateLimiter, evalTokenRateLimiter } from "../middleware/rateLimit";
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
router.post("/eval/token", evalTokenRateLimiter.middleware, async (req: Request, res: Response) => {
  try {
    const { diet, allergens, city, budget } = req.body ?? {};
    const { user, token } = await createEvalUser({ diet, allergens, city, budget });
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
    if (status >= 500) {
      const errCode = (err as { code?: string })?.code;
      const errName = err instanceof Error ? err.name : "UnknownError";
      console.error(`Eval token error (${errCode || errName})`);
      return res.status(status).json({ error: "Internal server error" });
    }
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

router.post("/auth/signup", authRateLimiter.middleware, async (req: Request, res: Response) => {
  try {
    const result = await signupUser(req.body ?? {});
    return res.status(201).json(result);
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    if (status >= 500) {
      console.error(`Signup error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
      return res.status(status).json({ error: "Internal server error" });
    }
    const message = err instanceof Error ? err.message : "Signup failed";
    return res.status(status).json({ error: message });
  }
});

router.post("/auth/login", authRateLimiter.middleware, async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body ?? {};
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }
    const result = await loginUser(email, password);
    return res.json(result);
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    if (status >= 500) {
      console.error(`Login error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
      return res.status(status).json({ error: "Internal server error" });
    }
    const message = err instanceof Error ? err.message : "Login failed";
    return res.status(status).json({ error: message });
  }
});

router.post("/auth/demo", authRateLimiter.middleware, async (_req: Request, res: Response) => {
  try {
    const result = await getOrCreateDemoUser();
    return res.json(result);
  } catch (err) {
    console.error(`Demo login error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/auth/profile", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  return res.json({ user: req.user });
});

router.put("/auth/profile", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const updated = await updateUserProfile(req.user!.id, req.body ?? {});
    return res.json({ user: updated });
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    if (status >= 500) {
      console.error(`Profile update error (${(err as { code?: string })?.code || (err instanceof Error ? err.name : "UnknownError")})`);
      return res.status(status).json({ error: "Internal server error" });
    }
    const message = err instanceof Error ? err.message : "Profile update failed";
    return res.status(status).json({ error: message });
  }
});

export default router;
