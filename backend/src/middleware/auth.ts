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

export function authenticateUserFromToken(token: string | null): UserProfile | null {
  if (!token) return null;
  try {
    const { userId } = verifyToken(token);
    return getUserById(userId);
  } catch {
    return null;
  }
}

export function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void {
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

  const user = authenticateUserFromToken(token);
  if (!user) {
    res.status(401).json({
      error: "Invalid or expired bearer token",
      code: "INVALID_TOKEN",
    });
    return;
  }

  req.user = user;
  next();
}
