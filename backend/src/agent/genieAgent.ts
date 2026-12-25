import { randomUUID } from "node:crypto";
import { getDb } from "../db";
import { executeTool } from "../mcp/tools";
import { getCart } from "../services/cartService";
import type { GroupOrderView } from "../services/groupOrderService";
import type {
  CartSummary,
  OrderPreview,
  OrderRecord,
  ToolTraceEvent,
  UserProfile,
} from "../types";
import {
  type AgentTurnOutput,
  runFallbackAgentTurn,
} from "./fallbackEngine";
import {
  callActiveLlm,
  detectActiveProvider,
  type LlmMessage,
} from "./llmProviders";
import { buildGenieSystemPrompt } from "./prompts";

interface ChatRow {
  id: string;
  user_id: string;
  role: string;
  content: string;
  tool_calls_json: string | null;
  metadata_json: string | null;
  created_at: string;
}

export interface StoredChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  tool_calls: ToolTraceEvent[];
  metadata?: {
    preview?: OrderPreview | null;
    order?: OrderRecord | null;
    groupOrder?: GroupOrderView | null;
    highValueWarned?: boolean;
    provider?: string;
    model?: string;
  };
  created_at: string;
}

const MUTATING_TOOLS = new Set([
  "add_to_cart",
  "update_cart_item",
  "remove_from_cart",
  "preview_order",
  "place_order",
  "cancel_order",
]);

export async function getChatHistory(userId: string): Promise<StoredChatMessage[]> {
  const db = await getDb();
  const rows = await db.queryAll<ChatRow>(
    "SELECT * FROM chat_messages WHERE user_id = ? ORDER BY created_at ASC LIMIT 80",
    [userId]
  );

  return rows.map((r) => ({
    id: r.id,
    role: r.role as "user" | "assistant",
    content: r.content,
    tool_calls: r.tool_calls_json
      ? (JSON.parse(r.tool_calls_json) as ToolTraceEvent[])
      : [],
    metadata: r.metadata_json
      ? (JSON.parse(r.metadata_json) as StoredChatMessage["metadata"])
      : undefined,
    created_at: r.created_at,
  }));
}

export async function clearChatHistory(userId: string): Promise<void> {
  const db = await getDb();
  await db.run("DELETE FROM chat_messages WHERE user_id = ?", [userId]);
}

async function saveMessage(
  userId: string,
  role: "user" | "assistant",
  content: string,
  toolCalls: ToolTraceEvent[] = [],
  metadata?: Record<string, unknown>
): Promise<StoredChatMessage> {
  const id = `msg_${randomUUID().slice(0, 12)}`;
  const createdAt = new Date().toISOString();
  const db = await getDb();
  await db.run(
    `INSERT INTO chat_messages (id, user_id, role, content, tool_calls_json, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      userId,
      role,
      content,
      toolCalls.length > 0 ? JSON.stringify(toolCalls) : null,
      metadata ? JSON.stringify(metadata) : null,
      createdAt,
    ]
  );
  return {
    id,
    role,
    content,
    tool_calls: toolCalls,
    metadata: metadata as StoredChatMessage["metadata"],
    created_at: createdAt,
  };
}

export interface AgentStreamCallbacks {
  onToolCall?: (trace: ToolTraceEvent) => void;
  onDelta?: (chunk: string) => void;
  onCart?: (cart: CartSummary) => void;
  onOrder?: (order: OrderRecord) => void;
  onGroupOrder?: (groupOrder: GroupOrderView) => void;
  onPreview?: (preview: OrderPreview | null) => void;
}

export async function buildLlmMessagesWithContext(
  user: UserProfile,
  history: StoredChatMessage[],
  userMessage: string,
  ctx: { lastPreview: OrderPreview | null; highValueWarned: boolean }
): Promise<LlmMessage[]> {
  const previewContextNote = ctx.lastPreview
    ? [
        "",
        "ACTIVE ORDER PREVIEW STATE (authoritative from server DB):",
        `- confirmation_id: ${ctx.lastPreview.confirmation_id}`,
        `- total: ₹${ctx.lastPreview.cart.total}`,
        `- expires_at: ${ctx.lastPreview.expires_at}`,
        `- requires_high_value_confirmation: ${ctx.lastPreview.requires_high_value_confirmation}`,
        `- high_value_already_warned: ${ctx.highValueWarned}`,
        ctx.lastPreview.requires_high_value_confirmation
          ? `- HIGH-VALUE RULE: Only call place_order with confirm_high_value=true after the user explicitly confirms the high-value amount (e.g. "yes, confirm high value" or confirming ₹${ctx.lastPreview.cart.total}). A bare "yes" must ask again.`
          : `- If the user explicitly confirms ordering this preview, call place_order with confirmation_id="${ctx.lastPreview.confirmation_id}".`,
      ].join("\n")
    : "";

  const messages: LlmMessage[] = [
    {
      role: "system",
      content: `${await buildGenieSystemPrompt(user)}${previewContextNote}`,
    },
  ];

  // Include last 10 turns for multi-turn context
  for (const h of history.slice(-10)) {
    messages.push({ role: h.role, content: h.content });
  }
  messages.push({ role: "user", content: userMessage });
  return messages;
}

function formatCartRecoveryReply(
  user: UserProfile,
  cart: CartSummary,
  preview: OrderPreview | null,
  order: OrderRecord | null
): string {
  if (order) {
    return `I completed your order **${order.id}** (status: **${order.status}**, total: **₹${order.total}**), though my AI assistant ran into a temporary issue while finishing the reply.`;
  }
  if (cart.items.length === 0) {
    return `I ran into a temporary issue reaching the AI provider before completing your reply. Your cart is currently empty — please try again.`;
  }
  const itemsText = cart.items
    .map((i) => `• ${i.quantity}× **${i.dish_name}** (${i.restaurant_name}) — ₹${i.line_total}`)
    .join("\n");
  const previewLine = preview
    ? `\n\nActive preview confirmation ID: \`${preview.confirmation_id}\`${
        preview.requires_high_value_confirmation
          ? ` (⚠️ requires explicit high-value confirmation above ₹2,000)`
          : ""
      }.`
    : "";
  return [
    `I ran into a temporary issue reaching the AI provider after updating your cart, so I stopped safely without repeating any changes.`,
    "",
    `Your current cart (${cart.item_count} item${cart.item_count === 1 ? "" : "s"}, **₹${cart.total}**, ETA ~${cart.eta_minutes} min):`,
    itemsText + previewLine,
    "",
    `Reply **"yes"** to confirm your order, or tell me what you'd like to adjust.`,
  ].join("\n");
}

function streamChunks(
  text: string,
  onDelta: AgentStreamCallbacks["onDelta"],
  wordsPerChunk = 3
): void {
  if (!onDelta || !text) return;
  const words = text.split(/(\s+)/);
  for (let i = 0; i < words.length; i += wordsPerChunk) {
    onDelta(words.slice(i, i + wordsPerChunk).join(""));
  }
}

export async function runGenieTurn(
  user: UserProfile,
  userMessage: string,
  callbacks: AgentStreamCallbacks = {},
  options: {
    persist?: boolean;
    forceFallback?: boolean;
    llmCaller?: typeof callActiveLlm;
    forceProviderMode?: "llm" | "fallback";
  } = { persist: true }
): Promise<AgentTurnOutput> {
  const history = await getChatHistory(user.id);
  const lastAssistantMeta = [...history]
    .reverse()
    .find((m) => m.role === "assistant")?.metadata;

  const cartAtStart = await getCart(user);
  const ctx = {
    lastPreview: cartAtStart.items.length > 0 ? lastAssistantMeta?.preview ?? null : null,
    highValueWarned:
      cartAtStart.items.length > 0 ? Boolean(lastAssistantMeta?.highValueWarned) : false,
  };

  if (options.persist !== false) {
    await saveMessage(user.id, "user", userMessage);
  }

  const active = detectActiveProvider();
  const useLlm =
    !options.forceFallback &&
    (options.forceProviderMode === "llm" || active.provider !== "fallback");

  let output: AgentTurnOutput | null = null;
  let partialLlmResult: AgentTurnOutput | null = null;

  if (useLlm) {
    const loopState = {
      traces: [] as ToolTraceEvent[],
      mutated: false,
      preview: ctx.lastPreview,
      order: null as OrderRecord | null,
      groupOrder: null as GroupOrderView | null,
      highValueWarned: ctx.highValueWarned,
      guardrailTriggered: false,
      totalIn: 0,
      totalOut: 0,
      totalCost: 0,
      provider: active.provider,
      model: active.model,
    };

    try {
      output = await runLlmToolLoop(
        user,
        history,
        userMessage,
        ctx,
        callbacks,
        loopState,
        options.llmCaller ?? callActiveLlm
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(
        `LLM provider (${loopState.provider}) failed (mutated=${loopState.mutated}):`,
        errMsg
      );

      // CRITICAL: Only restart with deterministic fallback if ZERO mutating tools succeeded!
      // Otherwise we would risk duplicate add_to_cart / order mutations.
      if (loopState.mutated) {
        const cartNow = await getCart(user);
        const recoveryReply = formatCartRecoveryReply(
          user,
          cartNow,
          loopState.preview,
          loopState.order
        );
        streamChunks(recoveryReply, callbacks.onDelta, 4);
        partialLlmResult = {
          reply: recoveryReply,
          toolTraces: loopState.traces,
          cart: cartNow,
          preview: loopState.preview,
          order: loopState.order,
          highValueWarned:
            loopState.highValueWarned ||
            Boolean(loopState.preview?.requires_high_value_confirmation),
          provider: loopState.provider,
          model: `${loopState.model}-partial-recovery`,
          inputTokens: loopState.totalIn,
          outputTokens: loopState.totalOut,
          costUsd: loopState.totalCost,
          guardrailTriggered: loopState.guardrailTriggered,
          asksClarifyingQuestion: false,
        };
      }
    }
  }

  if (partialLlmResult) {
    output = partialLlmResult;
  } else if (!output) {
    output = await runFallbackAgentTurn(
      user,
      userMessage,
      ctx,
      callbacks.onToolCall
    );
    streamChunks(output.reply, callbacks.onDelta, 3);
  }

  callbacks.onCart?.(output.cart);
  callbacks.onPreview?.(output.preview);
  if (output.order) {
    callbacks.onOrder?.(output.order);
  }
  if (output.groupOrder) {
    callbacks.onGroupOrder?.(output.groupOrder);
  }

  if (options.persist !== false) {
    await saveMessage(user.id, "assistant", output.reply, output.toolTraces, {
      preview: output.preview,
      order: output.order,
      groupOrder: output.groupOrder ?? null,
      highValueWarned: output.highValueWarned,
      provider: output.provider,
      model: output.model,
    });
  }

  return output;
}

interface LoopMutableState {
  traces: ToolTraceEvent[];
  mutated: boolean;
  preview: OrderPreview | null;
  order: OrderRecord | null;
  groupOrder: GroupOrderView | null;
  highValueWarned: boolean;
  guardrailTriggered: boolean;
  totalIn: number;
  totalOut: number;
  totalCost: number;
  provider: string;
  model: string;
}

async function runLlmToolLoop(
  user: UserProfile,
  history: StoredChatMessage[],
  userMessage: string,
  ctx: { lastPreview: OrderPreview | null; highValueWarned: boolean },
  callbacks: AgentStreamCallbacks,
  state: LoopMutableState,
  llmCaller: typeof callActiveLlm
): Promise<AgentTurnOutput> {
  const messages = await buildLlmMessagesWithContext(user, history, userMessage, ctx);
  let finalReply = "";

  const MAX_STEPS = 6;
  for (let step = 0; step < MAX_STEPS; step++) {
    const turn = await llmCaller(messages);
    state.provider = turn.provider;
    state.model = turn.model;
    state.totalIn += turn.inputTokens;
    state.totalOut += turn.outputTokens;
    state.totalCost += turn.costUsd;

    if (turn.toolCalls.length === 0) {
      finalReply = turn.text;
      break;
    }

    messages.push({
      role: "assistant",
      content: turn.text,
      tool_calls: turn.toolCalls,
    });

    for (const tc of turn.toolCalls) {
      const start = Date.now();
      const res = await executeTool(user, tc.name, tc.args);
      const trace: ToolTraceEvent = {
        id: `tc_${randomUUID().slice(0, 8)}`,
        tool: tc.name,
        input: tc.args,
        output_summary: res.summary,
        blocked: Boolean(res.isError),
        duration_ms: Date.now() - start,
        timestamp: new Date().toISOString(),
      };
      state.traces.push(trace);
      callbacks.onToolCall?.(trace);

      if (!res.isError && MUTATING_TOOLS.has(tc.name)) {
        state.mutated = true;
      }

      if (res.isError) {
        state.guardrailTriggered = true;
      } else if (tc.name === "preview_order") {
        state.preview = res.data as OrderPreview;
        if (state.preview.requires_high_value_confirmation) {
          state.highValueWarned = true;
        }
      } else if (tc.name === "place_order") {
        state.order = res.data as OrderRecord;
        state.preview = null;
        state.highValueWarned = false;
      } else if (tc.name === "cancel_order") {
        state.order = res.data as OrderRecord;
      } else if (tc.name === "create_group_order") {
        state.groupOrder = res.data as GroupOrderView;
      }

      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(res.data),
      });
    }
  }

  streamChunks(finalReply, callbacks.onDelta, 4);

  return {
    reply: finalReply || "I've updated your request. What would you like to do next?",
    toolTraces: state.traces,
    cart: await getCart(user),
    preview: state.preview,
    order: state.order,
    groupOrder: state.groupOrder,
    highValueWarned:
      state.highValueWarned ||
      Boolean(state.preview?.requires_high_value_confirmation),
    provider: state.provider,
    model: state.model,
    inputTokens: state.totalIn,
    outputTokens: state.totalOut,
    costUsd: state.totalCost,
    guardrailTriggered: state.guardrailTriggered,
    asksClarifyingQuestion: finalReply.includes("?") && state.traces.length === 0,
  };
}
