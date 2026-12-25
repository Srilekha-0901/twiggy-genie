import type { NextFunction, Request, RequestHandler, Response } from "express";

export interface RateLimitOptions {
  /** Window duration in milliseconds. */
  windowMs: number;
  /** Maximum number of requests allowed per key within windowMs. */
  max: number;
  /** Internal bucket namespace prefix (never returned to clients). */
  keyPrefix: string;
  /** Safe client-facing message returned with HTTP 429. */
  message?: string;
  /** Optional custom key extractor (defaults to req.ip / socket address). */
  keyGenerator?: (req: Request) => string;
  /** Optional cap on tracked keys to bound memory usage. */
  maxEntries?: number;
  /** Optional clock override (primarily for deterministic unit tests). */
  now?: () => number;
}

interface BucketEntry {
  count: number;
  resetAt: number;
}

export interface RateLimiterInstance {
  middleware: RequestHandler;
  reset: () => void;
  size: () => number;
}

const activeLimiters = new Set<RateLimiterInstance>();

function defaultKeyGenerator(req: Request): string {
  return req.ip || req.socket?.remoteAddress || "unknown";
}

export function createRateLimiter(options: RateLimitOptions): RateLimiterInstance {
  const {
    windowMs,
    max,
    keyPrefix,
    message = "Too many requests. Please try again later.",
    keyGenerator = defaultKeyGenerator,
    maxEntries = 10_000,
    now = () => Date.now(),
  } = options;

  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new Error("Rate limiter windowMs must be a positive finite number");
  }
  if (!Number.isInteger(max) || max <= 0) {
    throw new Error("Rate limiter max must be a positive integer");
  }

  const buckets = new Map<string, BucketEntry>();

  const sweepExpired = (currentTime: number) => {
    for (const [k, entry] of buckets) {
      if (currentTime >= entry.resetAt) {
        buckets.delete(k);
      }
    }
  };

  // Periodically prune expired buckets without keeping the Node event loop alive.
  const sweepInterval = setInterval(
    () => sweepExpired(now()),
    Math.max(windowMs, 30_000)
  );
  sweepInterval.unref?.();

  const middleware: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
    const currentTime = now();
    const rawKey = keyGenerator(req) || "unknown";
    const key = `${keyPrefix}:${rawKey}`;

    let entry = buckets.get(key);
    if (!entry || currentTime >= entry.resetAt) {
      if (!entry && buckets.size >= maxEntries) {
        sweepExpired(currentTime);
        if (buckets.size >= maxEntries) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) {
            buckets.delete(oldestKey);
          }
        }
      }
      entry = { count: 0, resetAt: currentTime + windowMs };
      buckets.set(key, entry);
    }

    entry.count += 1;

    const remaining = Math.max(0, max - entry.count);
    const resetEpochSeconds = Math.ceil(entry.resetAt / 1000);
    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    res.setHeader("X-RateLimit-Reset", String(resetEpochSeconds));

    if (entry.count > max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - currentTime) / 1000));
      res.setHeader("Retry-After", String(retryAfterSeconds));
      res.status(429).json({
        error: message,
        code: "RATE_LIMITED",
        retry_after_seconds: retryAfterSeconds,
      });
      return;
    }

    next();
  };

  const instance: RateLimiterInstance = {
    middleware,
    reset: () => {
      buckets.clear();
    },
    size: () => buckets.size,
  };

  activeLimiters.add(instance);
  return instance;
}

/** Clears all registered in-memory rate-limit buckets (useful in test isolation). */
export function resetAllRateLimiters(): void {
  for (const limiter of activeLimiters) {
    limiter.reset();
  }
}

// Default application rate limiters (tuned to protect endpoints without disrupting normal use).
export const authRateLimiter = createRateLimiter({
  keyPrefix: "auth",
  windowMs: 60_000,
  max: 20,
  message: "Too many authentication attempts. Please try again shortly.",
});

export const evalTokenRateLimiter = createRateLimiter({
  keyPrefix: "eval_token",
  windowMs: 60_000,
  max: 30,
  message: "Too many token requests. Please try again shortly.",
});

export const chatRateLimiter = createRateLimiter({
  keyPrefix: "chat",
  windowMs: 60_000,
  max: 40,
  message: "Too many chat requests. Please slow down and try again shortly.",
});

export const mcpRateLimiter = createRateLimiter({
  keyPrefix: "mcp",
  windowMs: 60_000,
  max: 120,
  message: "Too many MCP requests. Please try again shortly.",
});

export const groupPublicWriteRateLimiter = createRateLimiter({
  keyPrefix: "group_public_write",
  windowMs: 60_000,
  max: 60,
  message: "Too many group order item requests. Please try again shortly.",
});

export const orderWriteRateLimiter = createRateLimiter({
  keyPrefix: "order_write",
  windowMs: 60_000,
  max: 60,
  message: "Too many order requests. Please try again shortly.",
});
