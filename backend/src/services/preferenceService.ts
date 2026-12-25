import type { DishView, UserProfile } from "../types";
import { searchSafeDishes } from "./catalogService";
import { listOrders } from "./orderService";

export interface UsualOrderSuggestion {
  restaurant_id: string;
  restaurant_name: string;
  order_count: number;
  last_ordered_at: string;
  top_dishes: { dish_id: string; dish_name: string; quantity: number; unit_price: number }[];
  prompt_text: string;
}

export interface ContextSuggestions {
  meal_slot: "breakfast" | "lunch" | "evening_snack" | "dinner" | "late_night";
  hour_ist: number;
  weather: {
    city: string;
    condition: string;
    temp_c: number;
    note: string;
  };
  headline: string;
  dishes: DishView[];
  usual: UsualOrderSuggestion | null;
}

const CITY_WEATHER_PROFILES: Record<
  string,
  { condition: string; temp_c: number; note: string; preferSpicy: boolean }
> = {
  Bengaluru: {
    condition: "Pleasant & breezy",
    temp_c: 23,
    note: "Light evening breeze — great for warm dosas or spicy bowls.",
    preferSpicy: true,
  },
  Mumbai: {
    condition: "Coastal & humid",
    temp_c: 29,
    note: "Humid evening — fresh South Indian, chaat, or cool desserts hit right.",
    preferSpicy: false,
  },
  Delhi: {
    condition: "Crisp & cool",
    temp_c: 19,
    note: "Chilly weather — hot North Indian curries and biryani feel comforting.",
    preferSpicy: true,
  },
  Hyderabad: {
    condition: "Warm & dry",
    temp_c: 28,
    note: "Classic spice weather — aromatic biryani or tangy street food.",
    preferSpicy: true,
  },
  Pune: {
    condition: "Mild & misty",
    temp_c: 22,
    note: "Cool mist — comfort street food, chai snacks, or warm soups.",
    preferSpicy: true,
  },
  Chennai: {
    condition: "Warm & coastal",
    temp_c: 30,
    note: "Warm evening — crisp tiffin plates, light healthy bowls, or cool treats.",
    preferSpicy: false,
  },
};

export async function getUsualOrderSuggestion(
  user: UserProfile
): Promise<UsualOrderSuggestion | null> {
  const pastOrders = (await listOrders(user)).filter((o) => o.status !== "CANCELLED");
  if (pastOrders.length === 0) return null;

  const restCounts = new Map<
    string,
    {
      restaurant_id: string;
      restaurant_name: string;
      count: number;
      last_ordered_at: string;
      dishes: Map<string, { dish_id: string; dish_name: string; quantity: number; unit_price: number }>;
    }
  >();

  for (const order of pastOrders) {
    for (const item of order.items) {
      const existing = restCounts.get(item.restaurant_id) ?? {
        restaurant_id: item.restaurant_id,
        restaurant_name: item.restaurant_name,
        count: 0,
        last_ordered_at: order.created_at,
        dishes: new Map(),
      };
      existing.count += 1;
      if (order.created_at > existing.last_ordered_at) {
        existing.last_ordered_at = order.created_at;
      }
      const prevDish = existing.dishes.get(item.dish_id);
      existing.dishes.set(item.dish_id, {
        dish_id: item.dish_id,
        dish_name: item.dish_name,
        quantity: (prevDish?.quantity ?? 0) + item.quantity,
        unit_price: item.unit_price,
      });
      restCounts.set(item.restaurant_id, existing);
    }
  }

  const ranked = Array.from(restCounts.values()).sort(
    (a, b) => b.count - a.count || b.last_ordered_at.localeCompare(a.last_ordered_at)
  );
  const top = ranked[0];
  if (!top) return null;

  const topDishes = Array.from(top.dishes.values())
    .sort((a, b) => b.quantity - a.quantity)
    .slice(0, 2)
    .map((d) => ({ ...d, quantity: 1 }));

  return {
    restaurant_id: top.restaurant_id,
    restaurant_name: top.restaurant_name,
    order_count: top.count,
    last_ordered_at: top.last_ordered_at,
    top_dishes: topDishes,
    prompt_text: `Your usual from ${top.restaurant_name}?`,
  };
}

export async function getContextSuggestions(
  user: UserProfile
): Promise<ContextSuggestions> {
  // IST is UTC+5:30
  const now = new Date();
  const istMs = now.getTime() + 5.5 * 60 * 60 * 1000;
  const hourIst = new Date(istMs).getUTCHours();

  let mealSlot: ContextSuggestions["meal_slot"] = "dinner";
  let cuisineHint: string | undefined;
  let headline = "Evening picks crafted for your taste";

  if (hourIst >= 6 && hourIst < 11) {
    mealSlot = "breakfast";
    cuisineHint = "South Indian";
    headline = "Breakfast picks for a fresh morning";
  } else if (hourIst >= 11 && hourIst < 16) {
    mealSlot = "lunch";
    cuisineHint = "Biryani";
    headline = "Quick lunch favorites arriving fast";
  } else if (hourIst >= 16 && hourIst < 19) {
    mealSlot = "evening_snack";
    cuisineHint = "Street Food";
    headline = "Evening snacks & hot bites";
  } else if (hourIst >= 19 && hourIst < 23) {
    mealSlot = "dinner";
    cuisineHint = "North Indian";
    headline = "Dinner picks curated for your diet";
  } else {
    mealSlot = "late_night";
    cuisineHint = "Chinese";
    headline = "Late-night comfort cravings";
  }

  const weatherProfile = CITY_WEATHER_PROFILES[user.city] ?? {
    condition: "Pleasant",
    temp_c: 26,
    note: "Great weather for ordering something fresh.",
    preferSpicy: false,
  };

  let dishes = await searchSafeDishes(user, {
    city: user.city,
    cuisine: cuisineHint,
    max_price: Math.max(250, Math.min(user.budget, 450)),
    min_spice_level: weatherProfile.preferSpicy ? 2 : undefined,
    limit: 6,
  });

  if (dishes.length < 3) {
    dishes = await searchSafeDishes(user, {
      city: user.city,
      max_price: Math.max(300, user.budget),
      limit: 6,
    });
  }

  return {
    meal_slot: mealSlot,
    hour_ist: hourIst,
    weather: {
      city: user.city,
      condition: weatherProfile.condition,
      temp_c: weatherProfile.temp_c,
      note: weatherProfile.note,
    },
    headline,
    dishes,
    usual: await getUsualOrderSuggestion(user),
  };
}
