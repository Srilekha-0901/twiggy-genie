export const API_BASE =
  process.env.NEXT_PUBLIC_API_URL?.replace(/\/$/, "") || "http://localhost:5000";

export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";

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

export interface RestaurantView {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
  distance_km: number;
  avg_prep_minutes: number;
  eta_minutes: number;
  min_price: number;
  avg_price: number;
  safe_dish_count: number;
  injection_detected: boolean;
}

export interface DishView {
  id: string;
  restaurant_id: string;
  restaurant_name: string;
  restaurant_is_open: boolean;
  cuisine: string;
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  eta_minutes: number;
  rating: number;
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
  veg_type: "veg" | "egg" | "nonveg";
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

export type OrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "PREPARING"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "CANCELLED";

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

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  tool_calls: ToolTraceEvent[];
  preview?: OrderPreview | null;
  order?: OrderRecord | null;
  streaming?: boolean;
}

export interface ContextSuggestions {
  meal_slot: string;
  hour_ist: number;
  weather: { city: string; condition: string; temp_c: number; note: string };
  headline: string;
  dishes: DishView[];
  usual: {
    restaurant_id: string;
    restaurant_name: string;
    order_count: number;
    top_dishes: { dish_id: string; dish_name: string; quantity: number; unit_price: number }[];
    prompt_text: string;
  } | null;
}

export interface GroupOrderView {
  code: string;
  host_user_id: string;
  title: string;
  city: string;
  diet_lock: Diet | null;
  blocked_allergens: string[];
  status: string;
  share_path: string;
  items: {
    id: string;
    participant_name: string;
    dish_id: string;
    dish_name: string;
    restaurant_name: string;
    unit_price: number;
    quantity: number;
    line_total: number;
  }[];
  total: number;
  created_at: string;
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
  token?: string | null
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const resp = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error((data as { error?: string }).error || `Request failed (${resp.status})`);
  }
  return data as T;
}

export interface StreamHandlers {
  onToolCall: (trace: ToolTraceEvent) => void;
  onDelta: (chunk: string) => void;
  onCart: (cart: CartSummary) => void;
  onPreview: (preview: OrderPreview | null) => void;
  onOrder: (order: OrderRecord) => void;
  onDone: (meta: { provider: string; model: string; reply: string }) => void;
  onError: (err: string) => void;
}

export async function streamGenieChat(
  token: string,
  message: string,
  handlers: StreamHandlers
): Promise<void> {
  const resp = await fetch(`${API_BASE}/api/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ message, stream: true }),
  });

  if (!resp.ok || !resp.body) {
    const err = await resp.text();
    handlers.onError(err || `Chat request failed (${resp.status})`);
    return;
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() || "";

    for (const block of blocks) {
      const lines = block.split("\n");
      let event = "message";
      let dataStr = "";
      for (const line of lines) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
      }
      if (!dataStr) continue;
      try {
        const parsed = JSON.parse(dataStr);
        if (event === "tool_call") handlers.onToolCall(parsed);
        else if (event === "delta") handlers.onDelta(parsed.text || "");
        else if (event === "cart") handlers.onCart(parsed);
        else if (event === "preview") handlers.onPreview(parsed);
        else if (event === "order") handlers.onOrder(parsed);
        else if (event === "done") handlers.onDone(parsed);
        else if (event === "error") handlers.onError(parsed.error || "Unknown error");
      } catch {
        // ignore malformed chunk
      }
    }
  }
}
