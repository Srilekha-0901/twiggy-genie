import type { NextFunction, Request, Response } from "express";
import { getUserById, verifyToken } from "../services/authService";
import type { UserProfile } from "../types";

export interface AuthenticatedRequest extends Request {
  user?: UserProfile;
}

export function extractBearerToken(header?: string): string | null {
  if (!header) return null;
  const parts = header.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0]?.toLowerCase() !== "bearer") {
    return null;
  }
  return parts[1] || null;
}

export async function authenticateUserFromToken(
  token: string | null
): Promise<UserProfile | null> {
  if (!token) return null;
  let userId: string;
  try {
    ({ userId } = verifyToken(token));
  } catch {
    // Only token verification errors are treated as authentication failures (401).
    return null;
  }
  // Allow database/infrastructure errors from getUserById to propagate to callers.
  return await getUserById(userId);
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const headerToken = extractBearerToken(req.headers.authorization);
  const queryToken =
    typeof req.query.token === "string" ? req.query.token : null;
  const token = headerToken || queryToken;

  if (!token) {
    res.status(401).json({
      error: "Authentication required",
      code: "AUTH_REQUIRED",
    });
    return;
  }

  try {
    const user = await authenticateUserFromToken(token);
    if (!user) {
      res.status(401).json({
        error: "Invalid or expired bearer token",
        code: "INVALID_TOKEN",
      });
      return;
    }

    req.user = user;
    next();
  } catch (err) {
    const errCode = (err as { code?: string })?.code;
    const errName = err instanceof Error ? err.name : "UnknownError";
    console.error(
      `Authentication database error (${errCode || errName})`
    );
    next(
      Object.assign(new Error("Internal server error"), {
        status: 500,
        code: "INTERNAL_ERROR",
      })
    );
  }
}
