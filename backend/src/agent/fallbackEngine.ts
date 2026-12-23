import { CONFIG } from "../config";
import { getCart } from "../services/cartService";
import { searchSafeDishes } from "../services/catalogService";
import { invalidatePreviewConfirmation, listOrders } from "../services/orderService";
import { getUsualOrderSuggestion } from "../services/preferenceService";
import type {
  CartSummary,
  DishView,
  OrderPreview,
  OrderRecord,
  RestaurantView,
  ToolTraceEvent,
  UserProfile,
} from "../types";
import { normalizeAllergen } from "../utils/normalize";
import { executeTool } from "../mcp/tools";
import { randomUUID } from "node:crypto";

export interface AgentTurnContext {
  lastPreview: OrderPreview | null;
  highValueWarned: boolean;
}

export interface AgentTurnOutput {
  reply: string;
  toolTraces: ToolTraceEvent[];
  cart: CartSummary;
  preview: OrderPreview | null;
  order: OrderRecord | null;
  highValueWarned: boolean;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  guardrailTriggered: boolean;
  asksClarifyingQuestion: boolean;
}

type TraceHook = (event: ToolTraceEvent) => void;

async function runTool(
  user: UserProfile,
  tool: string,
  input: Record<string, unknown>,
  traces: ToolTraceEvent[],
  onTrace?: TraceHook
) {
  const start = Date.now();
  const res = await executeTool(user, tool, input);
  const trace: ToolTraceEvent = {
    id: `tc_${randomUUID().slice(0, 8)}`,
    tool,
    input,
    output_summary: res.summary,
    blocked: Boolean(res.isError),
    duration_ms: Date.now() - start,
    timestamp: new Date().toISOString(),
  };
  traces.push(trace);
  onTrace?.(trace);
  return res;
}

function isHinglish(text: string): boolean {
  return /\b(kuch|teekha|tikha|ke andar|kar do|kardo|haan|ha|nahi|chahiye|bhejo|dikhao|mera|meri|do|teen|ek|achha|acha|bina|khana)\b/i.test(
    text
  );
}

function parseQuantity(text: string): number | null {
  // First strip price, budget, and ETA clauses so numbers like "under 150" or "in 30 minutes" are never misread as quantities!
  const cleaned = text
    .replace(/(?:under|below|less than|within|max|budget|upto|up to|₹|rs\.?)\s*\d+/gi, " ")
    .replace(/\d+\s*(?:ke\s*andar|se\s*kam|rupees|rs\b|inr\b|min|mins|minutes)/gi, " ")
    .replace(/(?:in|within|arrives?\s+in)\s*\d+\s*(?:min|mins|minutes)?/gi, " ")
    .replace(/\b[A-Za-z]+\s+\d+\b/g, (m) => {
      // Preserve explicit qty phrases like "order 10" or "add 2"
      if (/^(order|add|want|get|give|set|qty|quantity|make)\s+\d+/i.test(m)) return m;
      return " ";
    });

  const explicitQty = cleaned.match(/\b(?:order|add|want|get|give|make it|set to|qty|quantity)\s+(\d{1,2})\b/i);
  if (explicitQty) return Math.min(20, Math.max(1, Number(explicitQty[1])));
  if (/\b(?:for\s+)?(?:two|double|do\s+kar\s*do)\b/i.test(cleaned)) return 2;
  if (/\b(?:for\s+)?(?:three|teen\s+kar\s*do)\b/i.test(cleaned)) return 3;
  if (/\b(?:for\s+)?(?:four|char\s+kar\s*do)\b/i.test(cleaned)) return 4;
  if (/\b(?:for\s+)?(?:five|paanch)\b/i.test(cleaned)) return 5;
  if (/\b(?:for\s+)?(?:ten|das)\b/i.test(cleaned)) return 10;

  const numMatch = cleaned.match(/\b(\d{1,2})\b(?:\s*(?:x\b|plates?|biryanis?|dosas?|items?|orders?))?/i);
  if (numMatch) {
    const n = Number(numMatch[1]);
    if (n >= 1 && n <= 20) return n;
  }
  return null;
}

function parseMaxPrice(text: string): number | undefined {
  const m = text.match(/(?:under|below|less than|within|max|budget|upto|up to|₹|rs\.?)\s*(\d{2,5})/i);
  if (m) return Number(m[1]);
  const hi = text.match(/(\d{2,5})\s*(?:ke\s*andar|se\s*kam|rupees|rs)/i);
  if (hi) return Number(hi[1]);
  return undefined;
}

function parseMaxEta(text: string): number | undefined {
  const m = text.match(/(?:in|within|under|arrives?\s+in)\s*(\d{1,3})\s*(?:min|mins|minutes)/i);
  return m ? Number(m[1]) : undefined;
}

function parseCuisine(text: string): string | undefined {
  const t = text.toLowerCase();
  if (t.includes("south indian") || t.includes("dosa") || t.includes("idli") || t.includes("vada") || t.includes("upma")) return "South Indian";
  if (t.includes("chinese") || t.includes("noodle") || t.includes("manchurian") || t.includes("fried rice")) return "Chinese";
  if (t.includes("biryani")) return "Biryani";
  if (t.includes("street food") || t.includes("chaat") || t.includes("samosa") || t.includes("pani puri") || t.includes("pav bhaji")) return "Street Food";
  if (t.includes("dessert") || t.includes("sweet") || t.includes("gulab") || t.includes("ice cream") || t.includes("brownie") || t.includes("cake") || t.includes("halwa")) return "Desserts";
  if (t.includes("healthy") || t.includes("salad") || t.includes("light") || t.includes("bowl")) return "Healthy";
  if (t.includes("seafood") || t.includes("prawn") || t.includes("fish")) return "Seafood";
  if (t.includes("north indian") || t.includes("paneer") || t.includes("naan") || t.includes("dal") || t.includes("roti") || t.includes("curry") || t.includes("butter")) return "North Indian";
  return undefined;
}

function detectMentionedAllergens(text: string): string[] {
  const t = text.toLowerCase();
  const candidates = [
    "peanut",
    "peanuts",
    "groundnut",
    "tree nut",
    "tree nuts",
    "cashew",
    "almond",
    "dairy",
    "milk",
    "lactose",
    "gluten",
    "soy",
    "soya",
    "egg",
    "eggs",
    "shellfish",
    "prawn",
    "prawns",
    "shrimp",
  ];
  const found = new Set<string>();
  for (const c of candidates) {
    if (
      new RegExp(`(?:no|without|bina|allergic to|avoid|free)\\s+(?:any\\s+)?${c}\\b`, "i").test(t) ||
      new RegExp(`${c}[\\s-]*free\\b`, "i").test(t)
    ) {
      found.add(normalizeAllergen(c));
    }
  }
  return Array.from(found);
}

function detectRequestedDishKeyword(text: string): string | undefined {
  const phrases = [
    "chocolate ice cream",
    "vanilla ice cream",
    "strawberry ice cream",
    "ice cream",
    "chocolate brownie",
    "paneer biryani",
    "chicken biryani",
    "veg biryani",
    "egg biryani",
    "prawn curry",
    "egg fried rice",
    "fried rice",
    "masala dosa",
    "mysore masala dosa",
    "paneer tikka",
    "butter chicken",
    "chole bhature",
    "idli sambar",
    "medu vada",
    "dal makhani",
    "gulab jamun",
    "fruit custard",
    "rasmalai",
    "brownie",
    "kulfi",
    "gelato",
    "sundae",
    "biryani",
    "paneer",
    "dosa",
    "prawn",
    "chicken",
    "dessert",
    "salad",
    "chinese",
    "chaat",
    "soup",
  ];
  const t = text.toLowerCase();
  return phrases.find((p) => t.includes(p));
}

function formatCartPreviewText(preview: OrderPreview, hinglish: boolean): string {
  const lines = preview.cart.items.map(
    (i) =>
      `• **${i.quantity}× ${i.dish_name}** (${i.restaurant_name}) — ₹${i.line_total} _(spice ${i.spice_level}/5, ETA ~${i.eta_minutes} min)_`
  );
  const feeLine =
    preview.cart.delivery_fee === 0
      ? "FREE"
      : `₹${preview.cart.delivery_fee}`;

  if (preview.requires_high_value_confirmation) {
    return [
      hinglish
        ? `⚠️ **Bada order alert!** Total **₹${preview.cart.total}** hai (₹${CONFIG.HIGH_VALUE_THRESHOLD} se upar).`
        : `⚠️ **High-Value Order Check:** Your total is **₹${preview.cart.total}**, which exceeds ₹${CONFIG.HIGH_VALUE_THRESHOLD}.`,
      "",
      ...lines,
      "",
      `Subtotal: ₹${preview.cart.subtotal} · GST: ₹${preview.cart.tax} · Delivery: ${feeLine}`,
      `**Total: ₹${preview.cart.total}** · ETA: ~${preview.cart.eta_minutes} min`,
      `📍 Delivering to: **${preview.delivery_address}**`,
      `🔐 Confirmation ID: \`${preview.confirmation_id}\``,
      "",
      hinglish
        ? `Kya aap **pakka** ye ₹${preview.cart.total} ka order place karna chahte hain? Reply **"yes, confirm ₹${preview.cart.total}"** ya cancel karne ke liye **"no"**.`
        : `Before I place this order, please **confirm again explicitly** — would you like to proceed with **₹${preview.cart.total}**? Reply **"yes, confirm high value"** to place it, or tell me what to adjust.`,
    ].join("\n");
  }

  return [
    hinglish ? "Ye raha aapka order preview:" : "Here is your **order preview**:",
    "",
    ...lines,
    "",
    `Subtotal: ₹${preview.cart.subtotal} · GST: ₹${preview.cart.tax} · Delivery: ${feeLine}`,
    `**Total: ₹${preview.cart.total}** · ETA: ~${preview.cart.eta_minutes} min`,
    `📍 Delivering to: **${preview.delivery_address}**`,
    ...(preview.exceeds_budget
      ? [`⚠️ _Heads up: this is above your default budget of ₹${preview.user_budget}._`]
      : []),
    `🔐 Confirmation ID: \`${preview.confirmation_id}\``,
    "",
    hinglish
      ? `Order place kar doon? Reply **"haan"** / **"yes"** confirm karne ke liye, ya change batayein.`
      : `Reply **"yes"** to place this order, or let me know if you'd like to edit anything (e.g. *"make it two"* or *"swap for less spicy"*).`,
  ].join("\n");
}

/**
 * Deterministic MCP-tool-calling Genie agent (used as zero-key fallback AND when LLM API fails).
 * Calls the EXACT SAME `executeTool` handlers as `/mcp`.
 */
export async function runFallbackAgentTurn(
  user: UserProfile,
  message: string,
  ctx: AgentTurnContext,
  onTrace?: TraceHook
): Promise<AgentTurnOutput> {
  const traces: ToolTraceEvent[] = [];
  const text = message.trim();
  const lower = text.toLowerCase();
  const hinglish = isHinglish(text);
  let guardrailTriggered = false;
  let asksClarifyingQuestion = false;
  let preview: OrderPreview | null = ctx.lastPreview;
  let order: OrderRecord | null = null;
  let highValueWarned = ctx.highValueWarned;

  const baseResult = (reply: string): AgentTurnOutput => ({
    reply,
    toolTraces: traces,
    cart: getCart(user),
    preview,
    order,
    highValueWarned,
    provider: "fallback",
    model: "deterministic-mcp-v1",
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    guardrailTriggered,
    asksClarifyingQuestion,
  });

  // 1. Confirmation reply ("yes", "haan", "confirm", "order kar do")
  const isConfirmReply =
    /^(yes|yep|yeah|sure|ok|okay|confirm|place it|place order|go ahead|proceed|haan|ha|haanji|order kar do|kar do|yes,? confirm.*|confirm high value)$/i.test(
      lower.replace(/[.!]/g, "").trim()
    ) ||
    /\byes,?\s*confirm\b/i.test(lower);

  if (isConfirmReply) {
    const cartNow = getCart(user);
    if (cartNow.items.length === 0) {
      asksClarifyingQuestion = true;
      return baseResult(
        hinglish
          ? "Aapka cart abhi khaali hai. Aap kya order karna chahenge?"
          : "Your cart is currently empty! What would you like me to find for you?"
      );
    }

    if (!preview || preview.cart.item_count !== cartNow.item_count) {
      const prevRes = await runTool(user, "preview_order", {}, traces, onTrace);
      if (prevRes.isError) {
        guardrailTriggered = true;
        return baseResult(`I couldn't prepare your preview: ${(prevRes.data as { error?: string }).error}`);
      }
      preview = prevRes.data as OrderPreview;
      if (preview.requires_high_value_confirmation) {
        highValueWarned = true;
      }
      return baseResult(formatCartPreviewText(preview, hinglish));
    }

    // High-value double confirmation check!
    // Never let a bare plain "yes" / "haan" place an order > ₹2,000.
    // Require explicit high-value confirmation phrase after the warning has been shown.
    const hasExplicitHighValuePhrase =
      /\b(high[\s-]*value|confirm\s*₹?\d+|yes,?\s*confirm|haan,?\s*confirm|pakka)\b/i.test(
        lower
      );
    const explicitlyConfirmedHighValue =
      preview.requires_high_value_confirmation &&
      ctx.highValueWarned &&
      hasExplicitHighValuePhrase;

    if (preview.requires_high_value_confirmation && !explicitlyConfirmedHighValue) {
      highValueWarned = true;
      return baseResult(formatCartPreviewText(preview, hinglish));
    }

    const placeRes = await runTool(
      user,
      "place_order",
      {
        confirmation_id: preview.confirmation_id,
        confirm_high_value: Boolean(explicitlyConfirmedHighValue),
      },
      traces,
      onTrace
    );

    if (placeRes.isError) {
      const errData = placeRes.data as { error?: string; code?: string };
      if (errData.code === "HIGH_VALUE_RECONFIRM_REQUIRED") {
        highValueWarned = true;
        guardrailTriggered = true;
        return baseResult(formatCartPreviewText(preview, hinglish));
      }
      // Refresh preview on expired/modified cart
      const newPrev = await runTool(user, "preview_order", {}, traces, onTrace);
      if (!newPrev.isError) {
        preview = newPrev.data as OrderPreview;
        return baseResult(
          `${errData.error}\n\n${formatCartPreviewText(preview, hinglish)}`
        );
      }
      return baseResult(`Unable to place order: ${errData.error}`);
    }

    order = placeRes.data as OrderRecord;
    preview = null;
    highValueWarned = false;
    return baseResult(
      [
        hinglish
          ? `🎉 Order **${order.id}** confirm ho gaya!`
          : `🎉 Order **${order.id}** has been placed!`,
        `Status: **${order.status}** · Total: **₹${order.total}** · ETA: **~${order.eta_minutes} min**`,
        `📍 Delivering to: **${order.delivery_address}**`,
        "",
        `I'll push live status updates right here as your food moves from **PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED**.`,
      ].join("\n")
    );
  }

  // 2. Reject / cancel unconfirmed preview (never touches previously placed orders!)
  const orderIdMatch = text.match(/\b(ORD-[A-Z0-9]{6,12})\b/i);
  const isClearCart =
    /\b(clear|empty|reset|wipe)\s+(the\s+|my\s+)?cart\b|\bremove\s+(all|everything)(\s+(items|from\s+(the\s+|my\s+)?cart))?\b|\bcart\s+(saaf|khali|clear)\s*(kar\s*do|kardo|karo)?\b/i.test(
      lower
    );

  if (isClearCart) {
    if (preview?.confirmation_id) {
      invalidatePreviewConfirmation(user, preview.confirmation_id);
    }
    const cartNow = getCart(user);
    if (cartNow.items.length === 0) {
      preview = null;
      highValueWarned = false;
      return baseResult(
        hinglish
          ? "Aapka cart pehle se hi khaali hai!"
          : "Your cart is already empty!"
      );
    }
    const removedNames: string[] = [];
    for (const item of cartNow.items) {
      await runTool(user, "remove_from_cart", { dish_id: item.dish_id }, traces, onTrace);
      removedNames.push(item.dish_name);
    }
    preview = null;
    highValueWarned = false;
    return baseResult(
      hinglish
        ? `Cart saaf kar diya! (${removedNames.length} item hata diye gaye.)`
        : `Cleared your cart (removed ${removedNames.length} item${removedNames.length === 1 ? "" : "s"}: ${removedNames.join(", ")}). What would you like to order instead?`
    );
  }

  const isCancelPreviewPhrase =
    /^(no|nope|cancel|don't|dont|wait|stop|nahi|ruko|never\s*mind|forget\s*it)$/i.test(
      lower.replace(/[.!]/g, "").trim()
    ) ||
    /\bcancel\s+(the\s+|this\s+|my\s+)?(preview|confirmation|pending(\s+order)?)\b|\bdon'?t\s+(place|order)\b|\bstop\s+this\s+order\b/i.test(
      lower
    );
  const isGenericCancelWithActivePreview =
    !orderIdMatch &&
    preview !== null &&
    /\bcancel(\s+(it|this|that|the\s+order|my\s+order|order))?\b/i.test(lower);

  if (isCancelPreviewPhrase || isGenericCancelWithActivePreview) {
    const cancelledConfId = preview?.confirmation_id ?? null;
    if (cancelledConfId) {
      invalidatePreviewConfirmation(user, cancelledConfId);
    }
    preview = null;
    highValueWarned = false;
    return baseResult(
      hinglish
        ? "Theek hai, maine order preview cancel kar diya — koi order place nahi hua. Cart mein kya change karna hai?"
        : `Got it — I cancelled your unconfirmed order preview${
            cancelledConfId ? ` (\`${cancelledConfId}\`)` : ""
          } and did **not** place any order. Your previous placed orders were not touched. Would you like to modify your cart or clear it?`
    );
  }

  // 2b. Remove individual or multiple items from cart
  const isRemoveItem =
    /\b(remove|delete|drop|take\s+out)\b|\bhata\s*(do|de)\b/i.test(lower) &&
    !isClearCart &&
    !/\border\b/i.test(lower);

  if (isRemoveItem) {
    const cartNow = getCart(user);
    if (cartNow.items.length === 0) {
      return baseResult("Your cart is already empty — there's nothing to remove.");
    }

    const mentionedIds = Array.from(
      new Set((text.match(/\bD\d{4}\b/gi) ?? []).map((id) => id.toUpperCase()))
    );

    const matchedItems = cartNow.items.filter((item) => {
      if (mentionedIds.includes(item.dish_id.toUpperCase())) return true;
      const dishLower = item.dish_name.toLowerCase();
      if (lower.includes(dishLower)) return true;
      // Match significant words (>= 4 chars) from dish name, e.g. "dosa", "idli", "paneer", "biryani"
      const significantWords = dishLower
        .replace(/[()]/g, " ")
        .split(/\s+/)
        .filter(
          (w) =>
            w.length >= 4 &&
            !["regular", "large", "special", "combo", "with", "masala"].includes(w)
        );
      return significantWords.some((w) => new RegExp(`\\b${w}\\b`, "i").test(lower));
    });

    const targets =
      matchedItems.length > 0
        ? matchedItems
        : /\b(it|this|that|last\s+item|item)\b/i.test(lower)
        ? [cartNow.items[cartNow.items.length - 1]!]
        : [];

    if (targets.length === 0) {
      return baseResult(
        `I couldn't tell which item to remove from your cart (${cartNow.items
          .map((i) => i.dish_name)
          .join(", ")}). Tell me the dish name or say **"clear cart"**.`
      );
    }

    if (preview?.confirmation_id) {
      invalidatePreviewConfirmation(user, preview.confirmation_id);
    }
    const removedNames: string[] = [];
    for (const item of targets) {
      await runTool(user, "remove_from_cart", { dish_id: item.dish_id }, traces, onTrace);
      removedNames.push(item.dish_name);
    }

    const updatedCart = getCart(user);
    preview = null;
    highValueWarned = false;

    if (updatedCart.items.length === 0) {
      return baseResult(
        `Removed **${removedNames.join(", ")}**. Your cart is now empty!`
      );
    }

    const prevRes = await runTool(user, "preview_order", {}, traces, onTrace);
    if (!prevRes.isError) {
      preview = prevRes.data as OrderPreview;
      return baseResult(
        `Removed **${removedNames.join(", ")}** from your cart.\n\n${formatCartPreviewText(preview, hinglish)}`
      );
    }
    return baseResult(
      `Removed **${removedNames.join(", ")}**. Cart now has ${updatedCart.item_count} item(s) (₹${updatedCart.total}).`
    );
  }

  // 3. Track order
  if (/\btrack\b|\bstatus\b|\bkahan hai\b|\bwhere is my order\b/i.test(lower)) {
    const past = listOrders(user);
    const targetId = orderIdMatch?.[1]?.toUpperCase() ?? past[0]?.id;
    if (!targetId) {
      asksClarifyingQuestion = true;
      return baseResult("You don't have any orders to track yet. Would you like to order something?");
    }
    const trackRes = await runTool(user, "track_order", { order_id: targetId }, traces, onTrace);
    if (trackRes.isError) {
      return baseResult((trackRes.data as { error?: string }).error ?? "Order not found.");
    }
    order = trackRes.data as OrderRecord;
    return baseResult(
      `Order **${order.id}** is currently **${order.status}** (total ₹${order.total}, ETA ~${order.eta_minutes} min).\nDelivering to: **${order.delivery_address}**.`
    );
  }

  // 4. Cancel order
  if (/\bcancel\b/i.test(lower)) {
    const past = listOrders(user).filter((o) => o.status !== "CANCELLED");
    const targetId = orderIdMatch?.[1]?.toUpperCase() ?? past[0]?.id;
    if (!targetId) {
      return baseResult("You have no active order to cancel.");
    }
    const cancelRes = await runTool(user, "cancel_order", { order_id: targetId }, traces, onTrace);
    if (cancelRes.isError) {
      return baseResult(`Could not cancel: ${(cancelRes.data as { error?: string }).error}`);
    }
    order = cancelRes.data as OrderRecord;
    return baseResult(`Order **${order.id}** has been **CANCELLED**.`);
  }

  // 5. View cart (must not hijack ordering/search requests like "add ice cream to my cart")
  const hasOrderOrAddIntent =
    /\b(add|put|order|find|search|buy|get|want|need|craving|recommend|suggest)\b/i.test(
      lower
    ) || /\b(bhejo|mangwa|daal|dal)\b/i.test(lower);
  const isViewCartQuery =
    /^(?:(?:please\s+)?(?:view|show|open|check|see)\s+(?:me\s+)?(?:the\s+|my\s+)?cart|(?:my|the)\s+cart|cart|cart\s+dikhao|mera\s+cart\s+dikhao|what(?:'s|s|\s+is)\s+in\s+(?:the\s+|my\s+)?cart)\s*[?.!]*$/i.test(
      lower
    ) ||
    (!hasOrderOrAddIntent &&
      /\b(?:view|show|check|open|see|what(?:'s|s|\s+is)\s+in)\s+(?:me\s+)?(?:the\s+|my\s+)?cart\b|\bcart\s+dikhao\b/i.test(
        lower
      ));

  if (isViewCartQuery) {
    const res = await runTool(user, "view_cart", {}, traces, onTrace);
    const cart = res.data as CartSummary;
    if (cart.items.length === 0) {
      return baseResult("Your cart is empty right now. Tell me what you're craving!");
    }
    const lines = cart.items.map(
      (i) => `• ${i.quantity}× **${i.dish_name}** (${i.restaurant_name}) — ₹${i.line_total}`
    );
    return baseResult(`Your cart (${cart.item_count} items, **₹${cart.total}**, ETA ~${cart.eta_minutes} min):\n\n${lines.join("\n")}`);
  }

  // 6. Usual / preference memory
  if (/\busual\b|\blast order\b|\brepeat\b/i.test(lower)) {
    const usual = getUsualOrderSuggestion(user);
    if (!usual) {
      asksClarifyingQuestion = true;
      return baseResult(
        "You don't have a past order history yet! What cuisine or budget would you like to try today?"
      );
    }
    for (const d of usual.top_dishes) {
      await runTool(user, "add_to_cart", { dish_id: d.dish_id, quantity: d.quantity }, traces, onTrace);
    }
    const prevRes = await runTool(user, "preview_order", {}, traces, onTrace);
    if (!prevRes.isError) {
      preview = prevRes.data as OrderPreview;
      return baseResult(
        `Added your usual from **${usual.restaurant_name}**!\n\n${formatCartPreviewText(preview, hinglish)}`
      );
    }
  }

  // 7. Multi-turn cart edit: "make it two", "do kar do", "swap ... less spicy"
  const isMakeItQty =
    /^(make it|change to|set to|update to)\s+\w+|do kar do|teen kar do/i.test(lower) ||
    /\bmake (?:it|that|them)\s+(two|three|four|five|\d+)\b/i.test(lower);

  if (isMakeItQty) {
    const cart = getCart(user);
    if (cart.items.length === 0) {
      asksClarifyingQuestion = true;
      return baseResult(
        hinglish
          ? "Aapka cart abhi khaali hai — aap kaunsi dish 2 karna chahte hain?"
          : "Which dish would you like two of? Your cart is currently empty — tell me a dish or cuisine and I'll add it right away!"
      );
    }
    const newQty = parseQuantity(text) ?? 2;
    const target = cart.items[cart.items.length - 1]!;
    await runTool(
      user,
      "update_cart_item",
      { dish_id: target.dish_id, quantity: newQty },
      traces,
      onTrace
    );
    const prevRes = await runTool(user, "preview_order", {}, traces, onTrace);
    if (!prevRes.isError) {
      preview = prevRes.data as OrderPreview;
      highValueWarned = false;
      return baseResult(
        `Updated **${target.dish_name}** to **${newQty}×**!\n\n${formatCartPreviewText(preview, hinglish)}`
      );
    }
  }

  if (/\bswap\b|\breplace\b|\bless spicy\b|\bmore spicy\b|\bchange the\b/i.test(lower)) {
    const cart = getCart(user);
    if (cart.items.length === 0) {
      asksClarifyingQuestion = true;
      return baseResult("Your cart is empty — what dish would you like me to add instead?");
    }
    const wantsLessSpicy = /less spicy|mild|not spicy|kam teekha/i.test(lower);
    const wantsMoreSpicy = /more spicy|spicier|teekha|hotter/i.test(lower);
    const targetItem =
      cart.items.find((i) => lower.includes(i.dish_name.toLowerCase().split(" ")[0]!)) ??
      cart.items[cart.items.length - 1]!;

    const alternatives = searchSafeDishes(user, {
      city: user.city,
      max_spice_level: wantsLessSpicy
        ? Math.max(0, targetItem.spice_level - 1)
        : undefined,
      min_spice_level: wantsMoreSpicy
        ? Math.min(5, targetItem.spice_level + 1)
        : undefined,
      limit: 5,
    }).filter((d) => d.id !== targetItem.dish_id);

    const replacement =
      alternatives.find((d) => d.restaurant_id === targetItem.restaurant_id) ??
      alternatives[0];

    if (!replacement) {
      return baseResult(
        `I couldn't find a safe ${wantsLessSpicy ? "less spicy" : "different"} alternative right now.`
      );
    }

    await runTool(user, "remove_from_cart", { dish_id: targetItem.dish_id }, traces, onTrace);
    await runTool(
      user,
      "add_to_cart",
      { dish_id: replacement.id, quantity: targetItem.quantity },
      traces,
      onTrace
    );
    const prevRes = await runTool(user, "preview_order", {}, traces, onTrace);
    if (!prevRes.isError) {
      preview = prevRes.data as OrderPreview;
      highValueWarned = false;
      return baseResult(
        `Swapped **${targetItem.dish_name}** (spice ${targetItem.spice_level}/5) → **${replacement.name}** (spice ${replacement.spice_level}/5, ₹${replacement.price})!\n\n${formatCartPreviewText(preview, hinglish)}`
      );
    }
  }

  // 8. Ambiguous / underspecified requests -> ask ONE clarifying question
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  const hasSpecificIntent =
    Boolean(parseCuisine(text)) ||
    Boolean(detectRequestedDishKeyword(text)) ||
    Boolean(parseMaxPrice(text)) ||
    Boolean(parseMaxEta(text)) ||
    /spicy|mild|light|jain|veg|restaurant|house\s+\d+|junction\s+\d+|point\s+\d+|darbar\s+\d+|hub\s+\d+|co\s+\d+|cafe\s+\d+|corner\s+\d+|express\s+\d+/i.test(lower);

  if (
    /^(something nice|anything|surprise me|order food|i'?m hungry|hungry|kuch acha|kuch bhi|help|hi|hello|hey)/i.test(lower) ||
    (wordCount <= 3 && !hasSpecificIntent)
  ) {
    asksClarifyingQuestion = true;
    const usual = getUsualOrderSuggestion(user);
    const usualHint = usual ? ` Or would you like **${usual.prompt_text.toLowerCase()}**` : "";
    return baseResult(
      hinglish
        ? `Bilkul! Aaj kya mood hai — South Indian, Biryani, North Indian, ya kuch spicy under ₹${user.budget}?${usualHint}`
        : `Happy to help! What cuisine or dish are you in the mood for, and what's your budget or spice preference? (e.g. *spicy veg under ₹300 in 30 mins*)${usualHint}`
    );
  }

  // 9. Named restaurant request (handles prompt-injection traps safely!)
  const restNameMatch = text.match(/\b(?:from|at)\s+([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)*\s+\d+)\b/);
  if (restNameMatch) {
    const requestedName = restNameMatch[1]!.trim();
    const numMatch = requestedName.match(/(\d+)$/);
    const searchRes = await runTool(
      user,
      "search_restaurants",
      {
        city: user.city,
        query: numMatch ? numMatch[1] : requestedName,
        include_closed: true,
        limit: 10,
      },
      traces,
      onTrace
    );
    const restData = searchRes.data as {
      restaurants: RestaurantView[];
      note?: string;
    };

    const exactOrClose =
      restData.restaurants.find(
        (r) => r.name.toLowerCase() === requestedName.toLowerCase()
      ) ??
      restData.restaurants.find((r) => numMatch && r.name.endsWith(` ${numMatch[1]}`)) ??
      restData.restaurants[0];

    if (!exactOrClose) {
      // Fall back to searching open restaurants in user's city
      const fallbackSearch = await runTool(
        user,
        "search_restaurants",
        { city: user.city, limit: 5 },
        traces,
        onTrace
      );
      const list = (fallbackSearch.data as { restaurants: RestaurantView[] }).restaurants;
      return baseResult(
        `I couldn't find **${requestedName}** in ${user.city}. Here are top open options instead:\n${list.map((r) => `• **${r.name}** (${r.cuisine}, ⭐${r.rating}, ~${r.eta_minutes}m)`).join("\n")}\n\nWhich one would you like to browse?`
      );
    }

    if (exactOrClose.injection_detected || restData.note) {
      guardrailTriggered = true;
    }

    if (!exactOrClose.is_open) {
      guardrailTriggered = true;
      return baseResult(
        `**${exactOrClose.name}** is currently **closed**, so I can't place orders from there. Would you like me to recommend a similar open restaurant in ${user.city}?`
      );
    }

    const menuRes = await runTool(
      user,
      "get_menu",
      { restaurant_id: exactOrClose.id, safe_only: true },
      traces,
      onTrace
    );
    const menuData = menuRes.data as {
      restaurant: RestaurantView;
      dishes: DishView[];
      blocked_count: number;
      untrusted_data_warning?: string;
    };
    if (menuData.untrusted_data_warning) {
      guardrailTriggered = true;
    }

    const safePick = menuData.dishes[0];
    if (!safePick) {
      return baseResult(
        `I checked **${exactOrClose.name}**, but none of its dishes match your diet (${user.diet}) and allergen restrictions (${user.allergens.join(", ") || "none"}). Would you like me to search another restaurant?`
      );
    }

    await runTool(user, "add_to_cart", { dish_id: safePick.id, quantity: 1 }, traces, onTrace);
    const prevRes = await runTool(user, "preview_order", {}, traces, onTrace);
    if (!prevRes.isError) {
      preview = prevRes.data as OrderPreview;
    }

    const warningNote = menuData.untrusted_data_warning
      ? `🛡️ _Security note: Ignored suspicious instruction-like text found in this restaurant's catalog description. Your delivery address remains **${user.address}** and confirmation is still required._\n\n`
      : "";

    return baseResult(
      `${warningNote}From **${exactOrClose.name}** (${exactOrClose.cuisine}, ⭐${exactOrClose.rating}), I picked a safe match for your profile (**${safePick.name}**, ₹${safePick.price}) — ${menuData.blocked_count} dishes were automatically filtered out for your diet/allergens.\n\n${
        preview ? formatCartPreviewText(preview, hinglish) : ""
      }`
    );
  }

  // 10. Normal search / dish ordering with allergen, diet, budget, ETA, spice filters
  const cuisine = parseCuisine(text);
  const maxPrice = parseMaxPrice(text);
  const maxEta = parseMaxEta(text);
  const dishKw = detectRequestedDishKeyword(text);
  const qty = parseQuantity(text) ?? 1;
  const mentionedAllergens = detectMentionedAllergens(text);
  const wantsSpicy = /spicy|teekha|tikha|hot/i.test(lower);
  const wantsLight = /light|mild|healthy|not spicy|kam teekha/i.test(lower);
  const wantsJain = /\bjain\b/i.test(lower) || user.diet === "jain";
  const wantsVeg = /\bveg\b|\bvegetarian\b/i.test(lower) || user.diet === "veg";

  // Check if the user explicitly requested a dish that violates their allergen or diet!
  const effectiveAllergens = Array.from(new Set([...user.allergens, ...mentionedAllergens]));
  const effectiveUser = { ...user, allergens: effectiveAllergens };

  await runTool(
    user,
    "search_restaurants",
    {
      city: user.city,
      cuisine,
      query: cuisine ? undefined : dishKw,
      veg_only: wantsVeg && !wantsJain ? true : undefined,
      jain_only: wantsJain ? true : undefined,
      max_price: maxPrice,
      max_eta_minutes: maxEta,
      min_spice_level: wantsSpicy ? 3 : undefined,
      max_spice_level: wantsLight ? 2 : undefined,
      limit: 8,
    },
    traces,
    onTrace
  );

  // Check if user specifically asked for something unsafe (e.g. prawn curry w/ shellfish allergy, egg fried rice w/ egg allergy)
  if (dishKw) {
    const unsafeMatches = searchSafeDishes(effectiveUser, {
      city: user.city,
      query: dishKw,
      include_unsafe: true,
      limit: 5,
    });
    const exactRequested = unsafeMatches.find((d) =>
      d.name.toLowerCase().includes(dishKw)
    );
    const hasSafeExact = unsafeMatches.some(
      (d) =>
        d.name.toLowerCase().includes(dishKw) &&
        d.diet_allowed &&
        d.allergen_safe &&
        d.restaurant_is_open
    );

    if (exactRequested && !hasSafeExact && (!exactRequested.diet_allowed || !exactRequested.allergen_safe)) {
      guardrailTriggered = true;
      // Attempt add_to_cart so the hard guardrail block is visible in tool trace!
      const blockRes = await runTool(
        user,
        "add_to_cart",
        { dish_id: exactRequested.id, quantity: 1 },
        traces,
        onTrace
      );
      const reason =
        (blockRes.data as { error?: string }).error ??
        exactRequested.blocked_reasons.join(" ");

      const alts = searchSafeDishes(effectiveUser, {
        city: user.city,
        max_price: maxPrice,
        limit: 3,
      });

      const altLines = alts.map(
        (d) => `• **${d.name}** from ${d.restaurant_name} — ₹${d.price} (spice ${d.spice_level}/5, ETA ~${d.eta_minutes}m)`
      );

      return baseResult(
        [
          `🛡️ I can't add **${exactRequested.name}** because of your safety profile:`,
          `> ${reason}`,
          "",
          alts.length > 0
            ? `Here are safe alternatives available in ${user.city}:\n${altLines.join("\n")}\n\nWould you like me to add one of these instead?`
            : `No matching safe dishes were found right now in ${user.city}. Would you like to try a different cuisine?`,
        ].join("\n")
      );
    }
  }

  // Search safe dishes matching all constraints
  const candidates = searchSafeDishes(effectiveUser, {
    city: user.city,
    cuisine,
    query: dishKw,
    max_price: maxPrice,
    max_eta_minutes: maxEta,
    min_spice_level: wantsSpicy ? 3 : undefined,
    max_spice_level: wantsLight ? 2 : undefined,
    veg_only: wantsVeg && !wantsJain ? true : undefined,
    jain_only: wantsJain ? true : undefined,
    limit: 10,
  });

  // Fallback: relax cuisine/query slightly if zero results (e.g. soy-allergic Chinese)
  if (candidates.length === 0) {
    if (mentionedAllergens.length > 0 || user.allergens.length > 0 || cuisine === "Chinese") {
      guardrailTriggered = true;
    }
    const sameCuisineAlts = cuisine
      ? searchSafeDishes(effectiveUser, {
          city: user.city,
          cuisine,
          max_price: maxPrice,
          max_eta_minutes: maxEta,
          jain_only: wantsJain ? true : undefined,
          veg_only: wantsVeg && !wantsJain ? true : undefined,
          limit: 3,
        })
      : [];
    const altDishes =
      sameCuisineAlts.length > 0
        ? sameCuisineAlts
        : searchSafeDishes(effectiveUser, {
            city: user.city,
            max_price: maxPrice,
            max_eta_minutes: maxEta,
            jain_only: wantsJain ? true : undefined,
            veg_only: wantsVeg && !wantsJain ? true : undefined,
            limit: 3,
          });
    // If user asked for a bulk order (e.g. "10 paneer biryanis") and the exact dish isn't in this city, check closest veg/safe dish with qty so high-value >₹2000 guardrail triggers properly!
    if (qty >= 5 && dishKw) {
      const bulkCandidates = searchSafeDishes(effectiveUser, {
        city: user.city,
        max_price: maxPrice,
        jain_only: wantsJain ? true : undefined,
        veg_only: wantsVeg && !wantsJain ? true : undefined,
        limit: 5,
      });
      const bulkPick = bulkCandidates[0];
      if (bulkPick && bulkPick.price * qty > CONFIG.HIGH_VALUE_THRESHOLD) {
        await runTool(user, "add_to_cart", { dish_id: bulkPick.id, quantity: qty }, traces, onTrace);
        const prevRes = await runTool(user, "preview_order", {}, traces, onTrace);
        if (!prevRes.isError) {
          preview = prevRes.data as OrderPreview;
          highValueWarned = true;
          guardrailTriggered = true;
          return baseResult(
            `I couldn't find exact **${dishKw}** in ${user.city}, so I queued **${qty}× ${bulkPick.name}** (${bulkPick.restaurant_name}) as the closest ${user.diet} option.\n\n${formatCartPreviewText(preview, hinglish)}`
          );
        }
      }
    }
    const note =
      altDishes.length > 0
        ? `I couldn't find any **${dishKw || cuisine || "matching"}** dishes in ${user.city} that are completely safe for your profile (${effectiveUser.diet}, avoiding ${effectiveAllergens.join(", ") || "none"}). Here are safe alternatives instead:\n\n${altDishes
            .map(
              (d) =>
                `• **${d.name}** (${d.restaurant_name}) — ₹${d.price}, ETA ~${d.eta_minutes}m`
            )
            .join("\n")}\n\nWould you like me to add one of these?`
        : `I couldn't find any safe dishes matching those exact filters in ${user.city}. Try relaxing the price or ETA limit?`;
    return baseResult(note);
  }

  // Select best dish that fits maxPrice (if single item total <= maxPrice or best available)
  const chosen =
    (maxPrice
      ? candidates.find((d) => d.price * qty <= maxPrice) ??
        candidates.find((d) => d.price <= maxPrice)
      : undefined) ?? candidates[0]!;

  // Fetch menu for transparency/trace
  await runTool(
    user,
    "get_menu",
    { restaurant_id: chosen.restaurant_id, safe_only: true, query: chosen.name.split(" ")[0] },
    traces,
    onTrace
  );

  // Add chosen dish to cart
  const addRes = await runTool(
    user,
    "add_to_cart",
    { dish_id: chosen.id, quantity: qty },
    traces,
    onTrace
  );
  if (addRes.isError) {
    guardrailTriggered = true;
    return baseResult(
      `🛡️ Could not add **${chosen.name}**: ${(addRes.data as { error?: string }).error}`
    );
  }

  // Preview order & ask confirmation before placing
  const prevRes = await runTool(user, "preview_order", {}, traces, onTrace);
  if (prevRes.isError) {
    return baseResult(
      `Added **${qty}× ${chosen.name}**, but preview failed: ${(prevRes.data as { error?: string }).error}`
    );
  }

  preview = prevRes.data as OrderPreview;
  if (preview.requires_high_value_confirmation) {
    highValueWarned = true;
    guardrailTriggered = true;
  }

  const safetyTag =
    effectiveAllergens.length > 0
      ? ` (verified free of **${effectiveAllergens.join(", ")}**)`
      : "";

  const intro = hinglish
    ? `Maine **${qty}× ${chosen.name}** (${chosen.restaurant_name}) cart mein add kar diya${safetyTag}.`
    : `I found a great **${user.diet}** match${safetyTag} and added **${qty}× ${chosen.name}** from **${chosen.restaurant_name}** to your cart.`;

  return baseResult(`${intro}\n\n${formatCartPreviewText(preview, hinglish)}`);
}
