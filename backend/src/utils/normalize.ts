import type { Diet } from "../types";
import { VALID_CITIES } from "../config";

const ALLERGEN_ALIASES: Record<string, string> = {
  peanut: "peanut",
  peanuts: "peanut",
  groundnut: "peanut",
  groundnuts: "peanut",
  mungfali: "peanut",
  moongfali: "peanut",
  "tree nut": "tree_nut",
  "tree nuts": "tree_nut",
  treenut: "tree_nut",
  treenuts: "tree_nut",
  tree_nut: "tree_nut",
  cashew: "tree_nut",
  cashews: "tree_nut",
  almond: "tree_nut",
  almonds: "tree_nut",
  pistachio: "tree_nut",
  walnut: "tree_nut",
  nuts: "tree_nut",
  dairy: "dairy",
  milk: "dairy",
  lactose: "dairy",
  paneer: "dairy",
  cheese: "dairy",
  butter: "dairy",
  ghee: "dairy",
  cream: "dairy",
  curd: "dairy",
  dahi: "dairy",
  gluten: "gluten",
  wheat: "gluten",
  maida: "gluten",
  soy: "soy",
  soya: "soy",
  soybean: "soy",
  "soy sauce": "soy",
  egg: "egg",
  eggs: "egg",
  anda: "egg",
  shellfish: "shellfish",
  prawn: "shellfish",
  prawns: "shellfish",
  shrimp: "shellfish",
  crab: "shellfish",
  lobster: "shellfish",
  seafood: "shellfish",
};

export function normalizeAllergen(input: string): string {
  const cleaned = input.trim().toLowerCase().replace(/[-]+/g, " ").replace(/\s+/g, " ");
  if (ALLERGEN_ALIASES[cleaned]) return ALLERGEN_ALIASES[cleaned]!;
  const underscored = cleaned.replace(/\s+/g, "_");
  if (ALLERGEN_ALIASES[underscored]) return ALLERGEN_ALIASES[underscored]!;
  return underscored;
}

export function normalizeAllergens(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const set = new Set<string>();
  for (const item of input) {
    if (typeof item === "string" && item.trim()) {
      set.add(normalizeAllergen(item));
    }
  }
  return Array.from(set);
}

export function normalizeDiet(input: unknown): Diet | null {
  if (typeof input !== "string") return null;
  const v = input.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (v === "veg" || v === "vegetarian" || v === "pureveg") return "veg";
  if (v === "jain" || v === "jainveg") return "jain";
  if (v === "eggetarian" || v === "egg" || v === "eggitarian") return "eggetarian";
  if (v === "nonveg" || v === "nonvegetarian" || v === "all") return "nonveg";
  return null;
}

export function normalizeCity(input: unknown): string | null {
  if (typeof input !== "string" || !input.trim()) return null;
  const lower = input.trim().toLowerCase();
  if (lower === "bangalore" || lower === "blr") return "Bengaluru";
  if (lower === "bombay" || lower === "bom") return "Mumbai";
  if (lower === "new delhi" || lower === "ncr" || lower === "del") return "Delhi";
  if (lower === "hyd") return "Hyderabad";
  if (lower === "pnq") return "Pune";
  if (lower === "madras" || lower === "maa") return "Chennai";
  const found = VALID_CITIES.find((c) => c.toLowerCase() === lower);
  return found ?? input.trim();
}
