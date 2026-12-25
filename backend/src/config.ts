import path from "node:path";
import dotenv from "dotenv";

dotenv.config();

const BACKEND_ROOT =
  path.basename(path.resolve(__dirname, "..")) === "dist"
    ? path.resolve(__dirname, "..", "..")
    : path.resolve(__dirname, "..");

export function parseOrderStepSeconds(
  raw: string | undefined,
  defaultSeconds = 12
): number {
  if (raw === undefined || raw.trim() === "") {
    return defaultSeconds;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid ORDER_STEP_SECONDS value "${raw}". Expected a finite positive number of seconds.`
    );
  }
  return parsed;
}

const DEFAULT_DEV_JWT_SECRET = "twiggy-genie-dev-secret-change-in-prod";
const WEAK_PROD_JWT_SECRETS = new Set([
  DEFAULT_DEV_JWT_SECRET.toLowerCase(),
  "secret",
  "changeme",
  "change-me",
  "change_me",
  "jwt-secret",
  "jwt_secret",
  "dev-secret",
  "dev_secret",
  "test-secret",
  "test_secret",
  "password",
  "default",
  "your-secret-here",
]);
const MIN_PROD_JWT_SECRET_LENGTH = 32;

export function assertProductionJwtSecret(secret: string, isProd: boolean): void {
  if (!isProd) return;
  const trimmed = secret.trim();
  if (!trimmed) {
    throw new Error(
      "JWT_SECRET environment variable is required in production."
    );
  }
  if (WEAK_PROD_JWT_SECRETS.has(trimmed.toLowerCase())) {
    throw new Error(
      "JWT_SECRET must not use a default or placeholder value in production."
    );
  }
  if (trimmed.length < MIN_PROD_JWT_SECRET_LENGTH) {
    throw new Error(
      `JWT_SECRET must be at least ${MIN_PROD_JWT_SECRET_LENGTH} characters long in production.`
    );
  }
}

export function resolveJwtSecret(
  raw: string | undefined,
  isProd: boolean
): string {
  const trimmed = (raw ?? "").trim();
  if (!isProd) {
    return trimmed || DEFAULT_DEV_JWT_SECRET;
  }
  assertProductionJwtSecret(trimmed, true);
  return trimmed;
}

const NODE_ENV = process.env.NODE_ENV || "development";
const IS_PROD = NODE_ENV === "production";

export const CONFIG = {
  NODE_ENV,
  IS_PROD,
  PORT: Number(process.env.PORT || 5000),
  JWT_SECRET: resolveJwtSecret(process.env.JWT_SECRET, IS_PROD),
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || "7d",
  HIGH_VALUE_THRESHOLD: 2000, // INR: require explicit re-confirmation above ₹2,000
  CONFIRMATION_TTL_MS: Number(process.env.CONFIRMATION_TTL_MS || 10 * 60 * 1000), // 10 minutes
  ORDER_STEP_SECONDS: parseOrderStepSeconds(process.env.ORDER_STEP_SECONDS), // Simulator transitions every 12s
  DELIVERY_FEE: 35,
  FREE_DELIVERY_ABOVE: 499,
  TAX_RATE: 0.05, // 5% GST
  DATA_DIR: path.resolve(
    process.env.DATA_DIR || path.join(BACKEND_ROOT, "..", "data", "twiggy_genie_v1")
  ),
  DB_PATH: path.resolve(
    process.env.DB_PATH || path.join(BACKEND_ROOT, "data", "twiggy.db")
  ),
  // Optional remote Turso (libSQL) connection for persistent production storage
  TURSO_DATABASE_URL: (process.env.TURSO_DATABASE_URL || "").trim(),
  TURSO_AUTH_TOKEN: (process.env.TURSO_AUTH_TOKEN || "").trim(),
  // Optional LLM API keys (auto-detected in order)
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || "",
  GEMINI_MODEL: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  GROQ_API_KEY: process.env.GROQ_API_KEY || "",
  GROQ_MODEL: process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY || "",
  OPENROUTER_MODEL: process.env.OPENROUTER_MODEL || "google/gemini-2.5-flash",
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || "",
  OPENAI_MODEL: process.env.OPENAI_MODEL || "gpt-4o-mini",
  FRONTEND_ORIGIN: process.env.FRONTEND_ORIGIN || "*",
};

export interface CityCoords {
  lat: number;
  lng: number;
  defaultAddress: string;
}

export const CITY_COORDS: Record<string, CityCoords> = {
  Bengaluru: {
    lat: 12.9716,
    lng: 77.5946,
    defaultAddress: "100 Feet Road, Indiranagar, Bengaluru",
  },
  Mumbai: {
    lat: 19.076,
    lng: 72.8777,
    defaultAddress: "Linking Road, Bandra West, Mumbai",
  },
  Delhi: {
    lat: 28.6139,
    lng: 77.209,
    defaultAddress: "Connaught Place, New Delhi",
  },
  Hyderabad: {
    lat: 17.385,
    lng: 78.4867,
    defaultAddress: "Road No. 36, Jubilee Hills, Hyderabad",
  },
  Pune: {
    lat: 18.5204,
    lng: 73.8567,
    defaultAddress: "Lane 7, Koregaon Park, Pune",
  },
  Chennai: {
    lat: 13.0827,
    lng: 80.2707,
    defaultAddress: "Khader Nawaz Khan Road, Nungambakkam, Chennai",
  },
};

export const VALID_CITIES = Object.keys(CITY_COORDS);
export const VALID_DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export const ORDER_STATUSES = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
] as const;
