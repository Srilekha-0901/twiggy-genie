export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export type VegType = "veg" | "egg" | "nonveg";
export type OrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "PREPARING"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "CANCELLED";

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  diet: Diet;
  allergens: string[];
  city: string;
  address: string;
  lat: number;
  lng: number;
  budget: number;
  is_eval: boolean;
  created_at: string;
}

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface RestaurantView extends Omit<Restaurant, "description"> {
  description: string;
  distance_km: number;
  avg_prep_minutes: number;
  eta_minutes: number;
  min_price: number;
  avg_price: number;
  safe_dish_count: number;
  injection_detected: boolean;
  data_trust: "untrusted_catalog_text";
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
  is_available?: boolean;
}

export interface DishView extends Dish {
  restaurant_name: string;
  restaurant_is_open: boolean;
  cuisine: string;
  eta_minutes: number;
  diet_allowed: boolean;
  allergen_safe: boolean;
  blocked_reasons: string[];
}

export interface CartItem {
  dish_id: string;
  restaurant_id: string;
  restaurant_name: string;
  restaurant_is_open: boolean;
  dish_name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  unit_price: number;
  quantity: number;
  line_total: number;
  prep_minutes: number;
  eta_minutes: number;
}

export interface CartSummary {
  user_id: string;
  items: CartItem[];
  item_count: number;
  subtotal: number;
  tax: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number;
  restaurants: { id: string; name: string; is_open: boolean }[];
  warnings: string[];
  requires_high_value_confirmation: boolean;
  exceeds_budget: boolean;
}

export interface OrderPreview {
  confirmation_id: string;
  expires_at: string;
  cart: CartSummary;
  delivery_address: string;
  city: string;
  requires_high_value_confirmation: boolean;
  high_value_threshold: number;
  exceeds_budget: boolean;
  user_budget: number;
  warnings: string[];
  message: string;
}

export interface OrderRecord {
  id: string;
  user_id: string;
  status: OrderStatus;
  items: CartItem[];
  subtotal: number;
  tax: number;
  delivery_fee: number;
  total: number;
  delivery_address: string;
  city: string;
  eta_minutes: number;
  confirmation_id: string;
  status_history: { status: OrderStatus; timestamp: string; note: string }[];
  created_at: string;
  updated_at: string;
}

export interface ToolTraceEvent {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  output_summary: string;
  blocked?: boolean;
  duration_ms: number;
  timestamp: string;
}
