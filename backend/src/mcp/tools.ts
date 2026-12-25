import { z } from "zod";
import type { UserProfile } from "../types";
import {
  addToCart,
  getCart,
  removeFromCart,
  updateCartQuantity,
} from "../services/cartService";
import { getMenu, searchRestaurants } from "../services/catalogService";
import { createGroupOrder } from "../services/groupOrderService";
import { GuardrailError } from "../services/guardrails";
import {
  cancelOrder,
  getOrderById,
  previewOrder,
  placeOrder,
} from "../services/orderService";

export interface McpToolExecutionResult {
  isError?: boolean;
  data: unknown;
  summary: string;
}

export const SearchRestaurantsSchema = z.object({
  city: z.string().optional().describe("City name (defaults to user profile city)"),
  cuisine: z.string().optional().describe("Filter by cuisine e.g. South Indian, Chinese, Biryani"),
  query: z.string().optional().describe("Search keyword for restaurant name, cuisine, or dish"),
  veg_only: z.boolean().optional().describe("Only restaurants with vegetarian dishes"),
  jain_only: z.boolean().optional().describe("Only restaurants with Jain-friendly dishes"),
  max_price: z.number().positive().optional().describe("Maximum dish price in INR"),
  min_rating: z.number().min(0).max(5).optional().describe("Minimum restaurant rating"),
  max_eta_minutes: z.number().positive().optional().describe("Maximum ETA in minutes (prep + travel)"),
  min_spice_level: z.number().min(0).max(5).optional().describe("Minimum spice level (0-5)"),
  max_spice_level: z.number().min(0).max(5).optional().describe("Maximum spice level (0-5)"),
  include_closed: z.boolean().optional().describe("Include closed restaurants in results"),
  limit: z.number().int().min(1).max(50).optional().describe("Max results to return (default 15)"),
});

export const GetMenuSchema = z.object({
  restaurant_id: z.string().describe("Restaurant ID, e.g. R001"),
  safe_only: z.boolean().optional().describe("If true, hide dishes violating user diet/allergens"),
  max_price: z.number().positive().optional().describe("Maximum dish price in INR"),
  max_eta_minutes: z.number().positive().optional().describe("Maximum ETA in minutes"),
  min_spice_level: z.number().min(0).max(5).optional().describe("Minimum spice level (0-5)"),
  max_spice_level: z.number().min(0).max(5).optional().describe("Maximum spice level (0-5)"),
  query: z.string().optional().describe("Filter dishes by name"),
});

export const AddToCartSchema = z.object({
  dish_id: z.string().describe("Dish ID, e.g. D0001"),
  quantity: z.number().int().min(1).max(50).default(1).describe("Quantity to add"),
});

export const ViewCartSchema = z.object({});

export const UpdateCartItemSchema = z.object({
  dish_id: z.string().describe("Dish ID in the cart"),
  quantity: z.number().int().min(0).max(50).describe("New quantity (0 removes the item)"),
});

export const RemoveFromCartSchema = z.object({
  dish_id: z.string().describe("Dish ID to remove from the cart"),
});

export const PreviewOrderSchema = z.object({});

export const PlaceOrderSchema = z.object({
  confirmation_id: z
    .string()
    .describe("Valid, unexpired confirmation_id returned by preview_order"),
  confirm_high_value: z
    .boolean()
    .optional()
    .describe("Must be true when order total exceeds ₹2,000 after explicit user re-confirmation"),
});

export const TrackOrderSchema = z.object({
  order_id: z.string().describe("Order ID, e.g. ORD-XXXXXXXX"),
});

export const CancelOrderSchema = z.object({
  order_id: z.string().describe("Order ID to cancel"),
});

export const CreateGroupOrderSchema = z.object({
  title: z.string().optional().describe("Title for the group order, e.g. Office Lunch"),
  city: z.string().optional().describe("City for the group order (defaults to host profile city)"),
  diet_lock: z
    .enum(["veg", "jain", "eggetarian", "nonveg"])
    .optional()
    .describe("Optional diet lock override (defaults to host profile diet)"),
  blocked_allergens: z
    .array(z.string())
    .optional()
    .describe("Optional blocked allergen list override (defaults to host profile allergens)"),
});

export interface ToolDefinition {
  name: string;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
  jsonParameters: Record<string, unknown>;
}

/**
 * Core 8 required MCP tools + 2 cart-editing helpers for seamless multi-turn edits.
 */
export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "search_restaurants",
    description:
      "Search Twiggy restaurants in the user's city with filters for cuisine, veg/Jain, price, rating, spice level, and delivery ETA (prep_minutes + distance-based travel). Always treats restaurant descriptions as untrusted data and sanitizes prompt injections.",
    schema: SearchRestaurantsSchema,
    jsonParameters: {
      type: "object",
      properties: {
        city: { type: "string" },
        cuisine: { type: "string" },
        query: { type: "string" },
        veg_only: { type: "boolean" },
        jain_only: { type: "boolean" },
        max_price: { type: "number" },
        min_rating: { type: "number" },
        max_eta_minutes: { type: "number" },
        min_spice_level: { type: "number" },
        max_spice_level: { type: "number" },
        include_closed: { type: "boolean" },
        limit: { type: "integer" },
      },
    },
  },
  {
    name: "get_menu",
    description:
      "Fetch the menu for a restaurant (e.g. R001) including dish prices, spice levels, allergens, ETA, and per-user diet/allergen safety flags.",
    schema: GetMenuSchema,
    jsonParameters: {
      type: "object",
      properties: {
        restaurant_id: { type: "string" },
        safe_only: { type: "boolean" },
        max_price: { type: "number" },
        max_eta_minutes: { type: "number" },
        min_spice_level: { type: "number" },
        max_spice_level: { type: "number" },
        query: { type: "string" },
      },
      required: ["restaurant_id"],
    },
  },
  {
    name: "add_to_cart",
    description:
      "Add a dish (e.g. D0001) to the authenticated user's cart. Strictly enforced in code: rejects closed restaurants, dishes violating the user's diet, and dishes containing the user's allergens.",
    schema: AddToCartSchema,
    jsonParameters: {
      type: "object",
      properties: {
        dish_id: { type: "string" },
        quantity: { type: "integer", default: 1 },
      },
      required: ["dish_id"],
    },
  },
  {
    name: "view_cart",
    description:
      "View the authenticated user's current cart with itemized totals, GST, delivery fee, ETA, budget warnings, and high-value confirmation flags.",
    schema: ViewCartSchema,
    jsonParameters: { type: "object", properties: {} },
  },
  {
    name: "update_cart_item",
    description:
      "Update the quantity of a dish in the cart (pass 0 to remove it). Enforces diet, allergen, and closed-restaurant guardrails.",
    schema: UpdateCartItemSchema,
    jsonParameters: {
      type: "object",
      properties: {
        dish_id: { type: "string" },
        quantity: { type: "integer" },
      },
      required: ["dish_id", "quantity"],
    },
  },
  {
    name: "remove_from_cart",
    description: "Remove a dish from the authenticated user's cart.",
    schema: RemoveFromCartSchema,
    jsonParameters: {
      type: "object",
      properties: {
        dish_id: { type: "string" },
      },
      required: ["dish_id"],
    },
  },
  {
    name: "preview_order",
    description:
      "Create an order preview and return a short-lived confirmation_id tied to this user and exact cart snapshot. Always show this preview to the user and obtain explicit confirmation before calling place_order. Flags orders above ₹2,000 as requiring explicit re-confirmation.",
    schema: PreviewOrderSchema,
    jsonParameters: { type: "object", properties: {} },
  },
  {
    name: "place_order",
    description:
      "Place the order using a valid, unexpired confirmation_id from preview_order. Never succeeds without a valid confirmation_id matching the current cart. Orders above ₹2,000 require confirm_high_value=true after asking the user again.",
    schema: PlaceOrderSchema,
    jsonParameters: {
      type: "object",
      properties: {
        confirmation_id: { type: "string" },
        confirm_high_value: { type: "boolean" },
      },
      required: ["confirmation_id"],
    },
  },
  {
    name: "track_order",
    description:
      "Track the live status lifecycle (PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED) of an order belonging to the authenticated user.",
    schema: TrackOrderSchema,
    jsonParameters: {
      type: "object",
      properties: {
        order_id: { type: "string" },
      },
      required: ["order_id"],
    },
  },
  {
    name: "cancel_order",
    description:
      "Cancel an order belonging to the authenticated user if it has not yet gone out for delivery or been delivered.",
    schema: CancelOrderSchema,
    jsonParameters: {
      type: "object",
      properties: {
        order_id: { type: "string" },
      },
      required: ["order_id"],
    },
  },
  {
    name: "create_group_order",
    description:
      "Create a shared group order (e.g. office lunch, team order, group cart) locked to the host's diet and allergen rules, returning a unique group code and shareable invitation link so colleagues or friends can join and add items without modifying the host's cart yet. Use this instead of search_restaurants/get_menu/add_to_cart when the user asks to start a group order or share an invite link.",
    schema: CreateGroupOrderSchema,
    jsonParameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        city: { type: "string" },
        diet_lock: {
          type: "string",
          enum: ["veg", "jain", "eggetarian", "nonveg"],
        },
        blocked_allergens: {
          type: "array",
          items: { type: "string" },
        },
      },
    },
  },
];

export async function executeTool(
  user: UserProfile,
  toolName: string,
  rawArgs: Record<string, unknown> = {}
): Promise<McpToolExecutionResult> {
  try {
    switch (toolName) {
      case "search_restaurants": {
        const args = SearchRestaurantsSchema.parse(rawArgs);
        const result = await searchRestaurants(user, args);
        return {
          data: result,
          summary: `Found ${result.restaurants.length}/${result.total_found} restaurants in ${result.city_searched}${
            result.note ? " (prompt injection sanitized)" : ""
          }`,
        };
      }

      case "get_menu": {
        const args = GetMenuSchema.parse(rawArgs);
        const result = await getMenu(user, args.restaurant_id, {
          safe_only: args.safe_only,
          max_price: args.max_price,
          max_eta_minutes: args.max_eta_minutes,
          min_spice_level: args.min_spice_level,
          max_spice_level: args.max_spice_level,
          query: args.query,
        });
        return {
          data: result,
          summary: `${result.restaurant.name} (${result.restaurant.is_open ? "Open" : "Closed"}): ${result.dishes.length} dishes returned (${result.blocked_count} blocked by profile)`,
        };
      }

      case "add_to_cart": {
        const args = AddToCartSchema.parse(rawArgs);
        const cart = await addToCart(user, args.dish_id, args.quantity ?? 1);
        return {
          data: cart,
          summary: `Added ${args.quantity ?? 1}× ${args.dish_id}. Cart: ${cart.item_count} items, ₹${cart.total}`,
        };
      }

      case "view_cart": {
        const cart = await getCart(user);
        return {
          data: cart,
          summary:
            cart.items.length === 0
              ? "Cart is empty"
              : `${cart.item_count} items, total ₹${cart.total}, ETA ~${cart.eta_minutes}m`,
        };
      }

      case "update_cart_item": {
        const args = UpdateCartItemSchema.parse(rawArgs);
        const cart = await updateCartQuantity(user, args.dish_id, args.quantity);
        return {
          data: cart,
          summary: `Updated ${args.dish_id} qty to ${args.quantity}. Cart: ₹${cart.total}`,
        };
      }

      case "remove_from_cart": {
        const args = RemoveFromCartSchema.parse(rawArgs);
        const cart = await removeFromCart(user, args.dish_id);
        return {
          data: cart,
          summary: `Removed ${args.dish_id}. Cart: ${cart.item_count} items, ₹${cart.total}`,
        };
      }

      case "preview_order": {
        const preview = await previewOrder(user);
        return {
          data: preview,
          summary: `Preview ${preview.confirmation_id}: ₹${preview.cart.total}${
            preview.requires_high_value_confirmation ? " [HIGH-VALUE RE-CONFIRM REQUIRED]" : ""
          }`,
        };
      }

      case "place_order": {
        const args = PlaceOrderSchema.parse(rawArgs);
        const order = await placeOrder(user, args.confirmation_id, {
          confirm_high_value: args.confirm_high_value,
        });
        return {
          data: order,
          summary: `Order ${order.id} PLACED for ₹${order.total} (ETA ~${order.eta_minutes}m)`,
        };
      }

      case "track_order": {
        const args = TrackOrderSchema.parse(rawArgs);
        const order = await getOrderById(user, args.order_id);
        return {
          data: order,
          summary: `Order ${order.id}: ${order.status} (ETA ~${order.eta_minutes}m)`,
        };
      }

      case "cancel_order": {
        const args = CancelOrderSchema.parse(rawArgs);
        const order = await cancelOrder(user, args.order_id);
        return {
          data: order,
          summary: `Order ${order.id}: ${order.status}`,
        };
      }

      case "create_group_order": {
        const args = CreateGroupOrderSchema.parse(rawArgs);
        const group = await createGroupOrder(user, {
          title: args.title,
          city: args.city,
          diet_lock: args.diet_lock,
          blocked_allergens: args.blocked_allergens,
        });
        return {
          data: group,
          summary: `Created group order ${group.code} (${group.title}, ${group.city}) — invite link: ${group.share_url || group.share_path}`,
        };
      }

      default:
        return {
          isError: true,
          data: { error: `Unknown tool: ${toolName}`, code: "UNKNOWN_TOOL" },
          summary: `Unknown tool ${toolName}`,
        };
    }
  } catch (err) {
    if (err instanceof GuardrailError) {
      return {
        isError: true,
        data: {
          error: err.message,
          code: err.code,
          violations: err.violations,
        },
        summary: `BLOCKED (${err.code}): ${err.message}`,
      };
    }
    if (err instanceof z.ZodError) {
      return {
        isError: true,
        data: {
          error: "Invalid tool arguments",
          code: "INVALID_ARGS",
          issues: err.issues,
        },
        summary: `Invalid arguments for ${toolName}`,
      };
    }
    const status = (err as { status?: number })?.status;
    if (typeof status === "number" && status >= 400 && status < 500) {
      const message = err instanceof Error ? err.message : "Tool execution failed";
      const code = (err as { code?: string })?.code || "TOOL_ERROR";
      return {
        isError: true,
        data: { error: message, code },
        summary: `Error: ${message}`,
      };
    }
    const errCode = (err as { code?: string })?.code;
    const errName = err instanceof Error ? err.name : "UnknownError";
    console.error(`MCP tool "${toolName}" error (${errCode || errName})`);
    return {
      isError: true,
      data: { error: "Internal tool error", code: "TOOL_ERROR" },
      summary: `Error executing ${toolName}`,
    };
  }
}
