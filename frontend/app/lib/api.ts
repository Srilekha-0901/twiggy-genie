const RAW_API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "")
  .trim()
  .replace(/\/+$/, "");

// Never fall back to localhost in production builds; require NEXT_PUBLIC_API_URL explicitly.
export const API_BASE =
  RAW_API_URL || (process.env.NODE_ENV === "production" ? "" : "http://localhost:5000");

export function assertApiBase(): string {
  if (!API_BASE) {
    throw new Error(
      "Backend API URL is not configured. Set NEXT_PUBLIC_API_URL in your deployment environment."
    );
  }
  return API_BASE;
}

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
  is_available?: boolean;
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
  share_url?: string;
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
  const baseUrl = assertApiBase();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  let resp: Response;
  try {
    resp = await fetch(`${baseUrl}${path}`, {
      ...options,
      headers,
    });
  } catch {
    throw new Error(
      "Unable to reach the Twiggy Genie backend. Please check your connection or try again shortly."
    );
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = Object.assign(
      new Error((data as { error?: string }).error || `Request failed (${resp.status})`),
      { status: resp.status, code: (data as { code?: string }).code }
    );
    throw err;
  }
  return data as T;
}

export async function checkBackendHealth(): Promise<{
  status: string;
  restaurants: number;
  dishes: number;
}> {
  return apiRequest("/health");
}

export interface StreamHandlers {
  onToolCall: (trace: ToolTraceEvent) => void;
  onDelta: (chunk: string) => void;
  onCart: (cart: CartSummary) => void;
  onPreview: (preview: OrderPreview | null) => void;
  onOrder: (order: OrderRecord) => void;
  onGroupOrder?: (groupOrder: GroupOrderView) => void;
  onDone: (meta: { provider: string; model: string; reply: string }) => void;
  onError: (err: string) => void;
}

function dispatchSseBlock(block: string, handlers: StreamHandlers): void {
  const lines = block.split(/\r?\n/);
  let event = "message";
  let dataStr = "";
  for (const line of lines) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
  }
  if (!dataStr) return;
  try {
    const parsed = JSON.parse(dataStr);
    if (event === "tool_call") handlers.onToolCall(parsed);
    else if (event === "delta") handlers.onDelta(parsed.text || "");
    else if (event === "cart") handlers.onCart(parsed);
    else if (event === "preview") handlers.onPreview(parsed);
    else if (event === "order") handlers.onOrder(parsed);
    else if (event === "group_order") handlers.onGroupOrder?.(parsed);
    else if (event === "done") handlers.onDone(parsed);
    else if (event === "error") handlers.onError(parsed.error || "Unknown error");
  } catch {
    // ignore malformed chunk
  }
}

export async function streamGenieChat(
  token: string,
  message: string,
  handlers: StreamHandlers
): Promise<void> {
  const baseUrl = assertApiBase();
  let resp: Response;
  try {
    resp = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ message, stream: true }),
    });
  } catch {
    handlers.onError(
      "Unable to reach the Twiggy Genie backend. Please check your connection or try again shortly."
    );
    return;
  }

  if (!resp.ok || !resp.body) {
    const raw = await resp.text().catch(() => "");
    let messageText = raw;
    try {
      const parsed = JSON.parse(raw) as { error?: string };
      if (parsed.error) messageText = parsed.error;
    } catch {
      // keep raw text
    }
    handlers.onError(messageText || `Chat request failed (${resp.status})`);
    return;
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() || "";

    for (const block of blocks) {
      dispatchSseBlock(block, handlers);
    }
  }

  // Flush any trailing SSE block emitted without a terminating blank line
  buffer += decoder.decode();
  if (buffer.trim()) {
    dispatchSseBlock(buffer, handlers);
  }
}
