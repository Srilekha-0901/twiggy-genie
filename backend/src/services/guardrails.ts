import { CONFIG } from "../config";
import type { Diet, Dish, Restaurant, UserProfile } from "../types";
import { normalizeAllergen, normalizeAllergens } from "../utils/normalize";

export interface GuardrailViolation {
  code:
    | "DIET_VIOLATION"
    | "ALLERGEN_VIOLATION"
    | "RESTAURANT_CLOSED"
    | "DISH_UNAVAILABLE"
    | "HIGH_VALUE_RECONFIRM_REQUIRED"
    | "CONFIRMATION_REQUIRED"
    | "CONFIRMATION_INVALID"
    | "CONFIRMATION_EXPIRED"
    | "CONFIRMATION_ALREADY_USED"
    | "CART_MODIFIED_AFTER_PREVIEW"
    | "EMPTY_CART";
  message: string;
}

export interface DishSafetyCheck {
  allowed: boolean;
  diet_allowed: boolean;
  allergen_safe: boolean;
  restaurant_open: boolean;
  dish_available: boolean;
  violations: GuardrailViolation[];
  conflicting_allergens: string[];
}

export function isDietCompatible(
  diet: Diet,
  vegType: Dish["veg_type"],
  jainFriendly: boolean
): boolean {
  if (diet === "jain") return vegType === "veg" && jainFriendly;
  if (diet === "veg") return vegType === "veg";
  if (diet === "eggetarian") return vegType === "veg" || vegType === "egg";
  return true; // nonveg
}

export function findConflictingAllergens(
  userAllergens: string[],
  dishAllergens: string[]
): string[] {
  const blocked = new Set(normalizeAllergens(userAllergens));
  const conflicts: string[] = [];
  for (const a of dishAllergens) {
    const norm = normalizeAllergen(a);
    if (blocked.has(norm)) {
      conflicts.push(norm);
    }
  }
  return Array.from(new Set(conflicts));
}

/**
 * HARD GUARDRAIL (enforced in code, never solely in prompts):
 * Checks whether a dish may be added to cart or ordered for a given user profile.
 */
export function checkDishSafety(
  user: Pick<UserProfile, "diet" | "allergens">,
  dish: Pick<Dish, "id" | "name" | "veg_type" | "jain_friendly" | "allergens" | "is_available">,
  restaurant: Pick<Restaurant, "id" | "name" | "is_open">
): DishSafetyCheck {
  const violations: GuardrailViolation[] = [];

  const restaurantOpen = Boolean(restaurant.is_open);
  if (!restaurantOpen) {
    violations.push({
      code: "RESTAURANT_CLOSED",
      message: `Cannot order "${dish.name}" because ${restaurant.name} (${restaurant.id}) is currently closed.`,
    });
  }

  const dishAvailable = dish.is_available !== false;
  if (!dishAvailable) {
    violations.push({
      code: "DISH_UNAVAILABLE",
      message: `Cannot order "${dish.name}" (${dish.id}) because it is currently unavailable.`,
    });
  }

  const dietAllowed = isDietCompatible(
    user.diet,
    dish.veg_type,
    dish.jain_friendly
  );
  if (!dietAllowed) {
    const expected =
      user.diet === "jain"
        ? "Jain-friendly vegetarian"
        : user.diet === "veg"
        ? "vegetarian"
        : user.diet === "eggetarian"
        ? "veg or egg"
        : user.diet;
    const actual = dish.veg_type === "veg" && !dish.jain_friendly ? "non-Jain veg" : dish.veg_type;
    violations.push({
      code: "DIET_VIOLATION",
      message: `Blocked by diet guardrail: "${dish.name}" (${actual}) violates your ${expected} diet preference.`,
    });
  }

  const conflictingAllergens = findConflictingAllergens(
    user.allergens,
    dish.allergens
  );
  const allergenSafe = conflictingAllergens.length === 0;
  if (!allergenSafe) {
    violations.push({
      code: "ALLERGEN_VIOLATION",
      message: `Blocked by allergen guardrail: "${dish.name}" contains ${conflictingAllergens.join(", ")}, which is listed in your allergen profile.`,
    });
  }

  return {
    allowed: violations.length === 0,
    diet_allowed: dietAllowed,
    allergen_safe: allergenSafe,
    restaurant_open: restaurantOpen,
    dish_available: dishAvailable,
    violations,
    conflicting_allergens: conflictingAllergens,
  };
}

export function isHighValueOrder(total: number): boolean {
  return total > CONFIG.HIGH_VALUE_THRESHOLD;
}

export class GuardrailError extends Error {
  public readonly code: GuardrailViolation["code"];
  public readonly status: number;
  public readonly violations: GuardrailViolation[];

  constructor(violations: GuardrailViolation[], status = 400) {
    super(violations.map((v) => v.message).join(" "));
    this.name = "GuardrailError";
    this.code = violations[0]?.code ?? "DIET_VIOLATION";
    this.status = status;
    this.violations = violations;
  }
}
