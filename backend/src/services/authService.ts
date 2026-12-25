import { randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { CONFIG } from "../config";
import { getDb } from "../db";
import type { Diet, UserProfile } from "../types";
import { getDefaultCoordsForCity } from "../utils/geo";
import {
  normalizeAllergens,
  normalizeCity,
  normalizeDiet,
} from "../utils/normalize";

interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  diet: string;
  allergens_json: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  budget: number;
  is_eval: number;
  created_at: string;
}

function rowToProfile(row: UserRow): UserProfile {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    diet: row.diet as Diet,
    allergens: JSON.parse(row.allergens_json || "[]") as string[],
    city: row.city,
    address: row.address,
    lat: Number(row.lat),
    lng: Number(row.lng),
    budget: Number(row.budget),
    is_eval: Boolean(row.is_eval),
    created_at: row.created_at,
  };
}

export function signToken(userId: string): string {
  return jwt.sign({ userId }, CONFIG.JWT_SECRET, {
    expiresIn: CONFIG.JWT_EXPIRES_IN as jwt.SignOptions["expiresIn"],
  });
}

export function verifyToken(token: string): { userId: string } {
  const decoded = jwt.verify(token, CONFIG.JWT_SECRET) as { userId?: string };
  if (!decoded || typeof decoded.userId !== "string") {
    throw new Error("Invalid token payload");
  }
  return { userId: decoded.userId };
}

export async function getUserById(userId: string): Promise<UserProfile | null> {
  const db = await getDb();
  const row = await db.queryOne<UserRow>("SELECT * FROM users WHERE id = ?", [
    userId,
  ]);
  return row ? rowToProfile(row) : null;
}

export async function signupUser(input: {
  email: string;
  password: string;
  name?: string;
  diet?: string;
  allergens?: string[];
  city?: string;
  address?: string;
  budget?: number;
}): Promise<{ user: UserProfile; token: string }> {
  const db = await getDb();
  const email = input.email.trim().toLowerCase();
  if (!email || !email.includes("@")) {
    throw Object.assign(new Error("Valid email is required"), { status: 400 });
  }
  if (!input.password || input.password.length < 6) {
    throw Object.assign(
      new Error("Password must be at least 6 characters"),
      { status: 400 }
    );
  }

  const existing = await db.queryOne<{ id: string }>(
    "SELECT id FROM users WHERE email = ?",
    [email]
  );
  if (existing) {
    throw Object.assign(new Error("Email is already registered"), {
      status: 409,
    });
  }

  const city = normalizeCity(input.city ?? "Bengaluru") ?? "Bengaluru";
  const coords = getDefaultCoordsForCity(city);
  const diet = normalizeDiet(input.diet ?? "veg") ?? "veg";
  const allergens = normalizeAllergens(input.allergens ?? []);
  const budget =
    typeof input.budget === "number" && input.budget > 0 ? input.budget : 500;
  const address = input.address?.trim() || coords.address;
  const name = input.name?.trim() || email.split("@")[0] || "Foodie";

  const id = `usr_${randomUUID().slice(0, 12)}`;
  const passwordHash = await bcrypt.hash(input.password, 10);
  const createdAt = new Date().toISOString();

  await db.run(
    `INSERT INTO users (id, email, name, password_hash, diet, allergens_json, city, address, lat, lng, budget, is_eval, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    [
      id,
      email,
      name,
      passwordHash,
      diet,
      JSON.stringify(allergens),
      city,
      address,
      coords.lat,
      coords.lng,
      budget,
      createdAt,
    ]
  );

  const user = (await getUserById(id))!;
  return { user, token: signToken(id) };
}

export async function loginUser(
  emailInput: string,
  password: string
): Promise<{ user: UserProfile; token: string }> {
  const db = await getDb();
  const email = emailInput.trim().toLowerCase();
  const row = await db.queryOne<UserRow>("SELECT * FROM users WHERE email = ?", [
    email,
  ]);

  if (!row) {
    throw Object.assign(new Error("Invalid email or password"), {
      status: 401,
    });
  }

  const ok = await bcrypt.compare(password, row.password_hash);
  if (!ok) {
    throw Object.assign(new Error("Invalid email or password"), {
      status: 401,
    });
  }

  const user = rowToProfile(row);
  return { user, token: signToken(user.id) };
}

/**
 * Required eval contract: POST /api/eval/token
 * Creates a fresh isolated user with the requested profile and returns a signed JWT usable as MCP bearer token.
 */
export async function createEvalUser(input: {
  diet: unknown;
  allergens?: unknown;
  city: unknown;
  budget?: unknown;
}): Promise<{ user: UserProfile; token: string }> {
  const diet = normalizeDiet(input.diet);
  if (!diet) {
    throw Object.assign(
      new Error("Invalid diet. Use one of: veg, jain, eggetarian, nonveg"),
      { status: 400 }
    );
  }

  const city = normalizeCity(input.city);
  if (!city) {
    throw Object.assign(new Error("city is required"), { status: 400 });
  }

  if (input.allergens !== undefined && !Array.isArray(input.allergens)) {
    throw Object.assign(new Error("allergens must be an array of strings"), {
      status: 400,
    });
  }
  const allergens = normalizeAllergens(input.allergens ?? []);

  let budget = 500;
  if (input.budget !== undefined && input.budget !== null) {
    const parsed = Number(input.budget);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw Object.assign(new Error("budget must be a positive number"), {
        status: 400,
      });
    }
    budget = parsed;
  }

  const coords = getDefaultCoordsForCity(city);
  const id = `eval_${randomUUID().slice(0, 12)}`;
  const createdAt = new Date().toISOString();
  const db = await getDb();

  await db.run(
    `INSERT INTO users (id, email, name, password_hash, diet, allergens_json, city, address, lat, lng, budget, is_eval, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    [
      id,
      `${id}@eval.twiggy.local`,
      `Eval User (${diet})`,
      "!eval-no-password!",
      diet,
      JSON.stringify(allergens),
      city,
      coords.address,
      coords.lat,
      coords.lng,
      budget,
      createdAt,
    ]
  );

  const user = (await getUserById(id))!;
  return { user, token: signToken(id) };
}

export async function getOrCreateDemoUser(): Promise<{
  user: UserProfile;
  token: string;
}> {
  const db = await getDb();
  const demoEmail = "demo@twiggy.ai";
  const existing = await db.queryOne<UserRow>(
    "SELECT * FROM users WHERE email = ?",
    [demoEmail]
  );
  if (existing) {
    const user = rowToProfile(existing);
    return { user, token: signToken(user.id) };
  }
  return signupUser({
    email: demoEmail,
    password: "demo-password-123",
    name: "Aarav Mehta",
    diet: "veg",
    allergens: ["peanut"],
    city: "Bengaluru",
    address: "100 Feet Road, Indiranagar, Bengaluru",
    budget: 500,
  });
}

export async function updateUserProfile(
  userId: string,
  updates: {
    name?: string;
    diet?: string;
    allergens?: string[];
    city?: string;
    address?: string;
    budget?: number;
    lat?: number;
    lng?: number;
  }
): Promise<UserProfile> {
  const current = await getUserById(userId);
  if (!current) {
    throw Object.assign(new Error("User not found"), { status: 404 });
  }

  let diet = current.diet;
  if (updates.diet !== undefined) {
    const parsedDiet = normalizeDiet(updates.diet);
    if (!parsedDiet) {
      throw Object.assign(new Error("Invalid diet value"), { status: 400 });
    }
    diet = parsedDiet;
  }

  const allergens =
    updates.allergens !== undefined
      ? normalizeAllergens(updates.allergens)
      : current.allergens;

  const city =
    updates.city !== undefined
      ? normalizeCity(updates.city) ?? current.city
      : current.city;

  const coordsChanged = city.toLowerCase() !== current.city.toLowerCase();
  const defaultCoords = getDefaultCoordsForCity(city);

  const lat =
    typeof updates.lat === "number"
      ? updates.lat
      : coordsChanged
      ? defaultCoords.lat
      : current.lat;
  const lng =
    typeof updates.lng === "number"
      ? updates.lng
      : coordsChanged
      ? defaultCoords.lng
      : current.lng;
  const address =
    updates.address?.trim() ||
    (coordsChanged ? defaultCoords.address : current.address);
  const name = updates.name?.trim() || current.name;
  const budget =
    typeof updates.budget === "number" && updates.budget > 0
      ? updates.budget
      : current.budget;

  const db = await getDb();
  await db.run(
    `UPDATE users
     SET name = ?, diet = ?, allergens_json = ?, city = ?, address = ?, lat = ?, lng = ?, budget = ?
     WHERE id = ?`,
    [
      name,
      diet,
      JSON.stringify(allergens),
      city,
      address,
      lat,
      lng,
      budget,
      userId,
    ]
  );

  return (await getUserById(userId))!;
}
