import { CONFIG } from "../config";
import { TOOL_DEFINITIONS } from "../mcp/tools";

export interface LlmToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  thoughtSignature?: string;
}

export interface LlmMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  tool_calls?: LlmToolCall[];
}

export interface LlmTurnResult {
  text: string;
  toolCalls: LlmToolCall[];
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  provider: string;
  model: string;
}

export interface LlmRequestOptions {
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 300;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

export function detectActiveProvider(): {
  provider: "gemini" | "groq" | "openrouter" | "openai" | "fallback";
  model: string;
} {
  if (CONFIG.GEMINI_API_KEY) {
    return { provider: "gemini", model: CONFIG.GEMINI_MODEL };
  }
  if (CONFIG.GROQ_API_KEY) {
    return { provider: "groq", model: CONFIG.GROQ_MODEL };
  }
  if (CONFIG.OPENROUTER_API_KEY) {
    return { provider: "openrouter", model: CONFIG.OPENROUTER_MODEL };
  }
  if (CONFIG.OPENAI_API_KEY) {
    return { provider: "openai", model: CONFIG.OPENAI_MODEL };
  }
  return { provider: "fallback", model: "deterministic-mcp-v1" };
}

function estimateCostUsd(
  provider: string,
  inputTokens: number,
  outputTokens: number
): number {
  // Approximate per-1M token list prices for transparent eval reporting
  const rates: Record<string, [number, number]> = {
    gemini: [0.15, 0.6],
    groq: [0.59, 0.79],
    openrouter: [0.15, 0.6],
    openai: [0.15, 0.6],
    fallback: [0, 0],
  };
  const [inRate, outRate] = rates[provider] ?? [0, 0];
  return (inputTokens * inRate + outputTokens * outRate) / 1_000_000;
}

function redactSecret(text: string, secret: string): string {
  if (!secret || secret.length < 6) return text;
  return text.split(secret).join("[REDACTED]");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryDelayMs(
  retryAfterHeader: string | null,
  attempt: number,
  baseDelayMs: number
): number {
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(2000, Math.round(seconds * 1000));
    }
  }
  return Math.min(2000, baseDelayMs * Math.pow(2, attempt));
}

export async function fetchWithTimeoutAndRetry(
  url: string,
  init: RequestInit,
  providerLabel: string,
  apiKey: string,
  options: LlmRequestOptions = {}
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS;

  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const resp = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (resp.ok) {
        return resp;
      }

      const rawErr = await resp.text().catch(() => "");
      const safeErr = redactSecret(rawErr.slice(0, 240), apiKey);
      lastError = new Error(
        `${providerLabel} API error ${resp.status}: ${safeErr || resp.statusText}`
      );

      if (RETRYABLE_STATUSES.has(resp.status) && attempt < maxRetries) {
        const delayMs = parseRetryDelayMs(
          resp.headers.get("retry-after"),
          attempt,
          baseDelayMs
        );
        await sleep(delayMs);
        continue;
      }

      throw lastError;
    } catch (err) {
      const errObj = err instanceof Error ? err : new Error(String(err));
      const safeMsg = redactSecret(errObj.message, apiKey);
      const isTimeout =
        errObj.name === "TimeoutError" ||
        errObj.name === "AbortError" ||
        /timeout|aborted/i.test(safeMsg);

      lastError = new Error(
        isTimeout
          ? `${providerLabel} request timed out after ${timeoutMs}ms`
          : safeMsg
      );

      // Don't waste extra timeout windows retrying a timeout
      if (isTimeout || attempt >= maxRetries || /API error 4\d\d/.test(safeMsg) && !/API error 429/.test(safeMsg)) {
        throw lastError;
      }

      await sleep(parseRetryDelayMs(null, attempt, baseDelayMs));
    }
  }

  throw lastError ?? new Error(`${providerLabel} request failed`);
}

/**
 * Formats LlmMessage[] into Gemini v1beta `contents[]`.
 * IMPORTANT: Batches consecutive `role: "tool"` messages into ONE `role: "user"` turn
 * containing multiple `functionResponse` parts, as required by Gemini multi-tool calling.
 */
export function buildGeminiContents(
  messages: LlmMessage[]
): Array<Record<string, unknown>> {
  const contents: Array<Record<string, unknown>> = [];

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === "system") continue;

    if (m.role === "user") {
      contents.push({ role: "user", parts: [{ text: m.content }] });
    } else if (m.role === "assistant") {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.tool_calls ?? []) {
        const part: Record<string, unknown> = {
          functionCall: { name: tc.name, args: tc.args },
        };
        // Gemini 3.x requires echoing thoughtSignature verbatim on the Part containing functionCall.
        if (typeof tc.thoughtSignature === "string" && tc.thoughtSignature.length > 0) {
          part.thoughtSignature = tc.thoughtSignature;
        }
        parts.push(part);
      }
      if (parts.length > 0) contents.push({ role: "model", parts });
    } else if (m.role === "tool") {
      const responseParts: Array<Record<string, unknown>> = [];
      let j = i;
      while (j < messages.length && messages[j]!.role === "tool") {
        const toolMsg = messages[j]!;
        let responseObj: unknown = {};
        try {
          responseObj = JSON.parse(toolMsg.content);
        } catch {
          responseObj = { result: toolMsg.content };
        }
        responseParts.push({
          functionResponse: {
            name: toolMsg.tool_call_id || "tool",
            response: { result: responseObj },
          },
        });
        j++;
      }
      i = j - 1;
      contents.push({
        role: "user",
        parts: responseParts,
      });
    }
  }

  // Gemini v1beta requires the first turn to be role "user" and alternating user/model turns.
  while (contents.length > 0 && contents[0]!.role !== "user") {
    contents.shift();
  }

  const normalized: Array<Record<string, unknown>> = [];
  for (const entry of contents) {
    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === entry.role) {
      const prevParts = Array.isArray(prev.parts) ? prev.parts : [];
      const curParts = Array.isArray(entry.parts) ? entry.parts : [];
      prev.parts = [...prevParts, ...curParts];
    } else {
      normalized.push(entry);
    }
  }

  return normalized;
}

export async function callOpenAiCompatible(
  url: string,
  apiKey: string,
  model: string,
  provider: string,
  messages: LlmMessage[],
  options: LlmRequestOptions = {}
): Promise<LlmTurnResult> {
  const openAiMessages = messages.map((m) => {
    if (m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0) {
      return {
        role: "assistant",
        content: m.content || null,
        tool_calls: m.tool_calls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.args),
          },
        })),
      };
    }
    if (m.role === "tool") {
      return {
        role: "tool",
        tool_call_id: m.tool_call_id,
        content: m.content,
      };
    }
    return { role: m.role, content: m.content };
  });

  const tools = TOOL_DEFINITIONS.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.jsonParameters,
    },
  }));

  const resp = await fetchWithTimeoutAndRetry(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: openAiMessages,
        tools,
        tool_choice: "auto",
        temperature: 0.2,
      }),
    },
    provider,
    apiKey,
    options
  );

  const data = (await resp.json()) as {
    choices?: {
      message?: {
        content?: string | null;
        tool_calls?: {
          id: string;
          function: { name: string; arguments: string };
        }[];
      };
    }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };

  const msg = data.choices?.[0]?.message;
  const toolCalls = (msg?.tool_calls ?? []).map((tc) => {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    return { id: tc.id, name: tc.function.name, args: parsed };
  });

  const inTok = data.usage?.prompt_tokens ?? 0;
  const outTok = data.usage?.completion_tokens ?? 0;

  return {
    text: msg?.content ?? "",
    toolCalls,
    inputTokens: inTok,
    outputTokens: outTok,
    costUsd: estimateCostUsd(provider, inTok, outTok),
    provider,
    model,
  };
}

export async function callGemini(
  apiKey: string,
  model: string,
  messages: LlmMessage[],
  options: LlmRequestOptions = {}
): Promise<LlmTurnResult> {
  const systemMsg = messages.find((m) => m.role === "system")?.content ?? "";
  const contents = buildGeminiContents(messages);

  const functionDeclarations = TOOL_DEFINITIONS.map((t) => {
    const props = (t.jsonParameters as { properties?: Record<string, unknown> })?.properties;
    const hasProps = props && Object.keys(props).length > 0;
    return hasProps
      ? {
          name: t.name,
          description: t.description,
          parameters: t.jsonParameters,
        }
      : {
          name: t.name,
          description: t.description,
        };
  });

  // API key sent securely in x-goog-api-key header (never in URL query string)
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const resp = await fetchWithTimeoutAndRetry(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemMsg }] },
        contents,
        tools: [{ functionDeclarations }],
        generationConfig: { temperature: 0.2 },
      }),
    },
    "Gemini",
    apiKey,
    options
  );

  const rawText = await resp.text();
  let data: {
    candidates?: {
      content?: {
        parts?: {
          text?: string;
          thoughtSignature?: string;
          thought_signature?: string;
          functionCall?: {
            name: string;
            args?: Record<string, unknown>;
            thoughtSignature?: string;
            thought_signature?: string;
          };
        }[];
      };
      finishReason?: string;
    }[];
    promptFeedback?: { blockReason?: string };
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  };
  try {
    data = JSON.parse(rawText) as typeof data;
  } catch {
    throw new Error(
      `Gemini returned malformed JSON response: ${redactSecret(rawText.slice(0, 160), apiKey)}`
    );
  }

  if (!Array.isArray(data?.candidates) || data.candidates.length === 0) {
    const blockReason = data?.promptFeedback?.blockReason;
    if (blockReason) {
      throw new Error(`Gemini blocked the prompt (${blockReason})`);
    }
    throw new Error("Gemini returned an empty response with no candidates");
  }

  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const textParts: string[] = [];
  const toolCalls: LlmToolCall[] = [];

  for (const p of parts) {
    if (p.text) textParts.push(p.text);
    if (p.functionCall?.name) {
      const signature =
        p.thoughtSignature ??
        p.thought_signature ??
        p.functionCall.thoughtSignature ??
        p.functionCall.thought_signature;
      const toolCall: LlmToolCall = {
        id: p.functionCall.name,
        name: p.functionCall.name,
        args: p.functionCall.args ?? {},
      };
      if (typeof signature === "string" && signature.length > 0) {
        toolCall.thoughtSignature = signature;
      }
      toolCalls.push(toolCall);
    }
  }

  const inTok = data.usageMetadata?.promptTokenCount ?? 0;
  const outTok = data.usageMetadata?.candidatesTokenCount ?? 0;

  return {
    text: textParts.join("\n"),
    toolCalls,
    inputTokens: inTok,
    outputTokens: outTok,
    costUsd: estimateCostUsd("gemini", inTok, outTok),
    provider: "gemini",
    model,
  };
}

export async function callActiveLlm(
  messages: LlmMessage[],
  options: LlmRequestOptions = {}
): Promise<LlmTurnResult> {
  const { provider, model } = detectActiveProvider();
  if (provider === "gemini") {
    return callGemini(CONFIG.GEMINI_API_KEY, model, messages, options);
  }
  if (provider === "groq") {
    return callOpenAiCompatible(
      "https://api.groq.com/openai/v1/chat/completions",
      CONFIG.GROQ_API_KEY,
      model,
      "groq",
      messages,
      options
    );
  }
  if (provider === "openrouter") {
    return callOpenAiCompatible(
      "https://openrouter.ai/api/v1/chat/completions",
      CONFIG.OPENROUTER_API_KEY,
      model,
      "openrouter",
      messages,
      options
    );
  }
  if (provider === "openai") {
    return callOpenAiCompatible(
      "https://api.openai.com/v1/chat/completions",
      CONFIG.OPENAI_API_KEY,
      model,
      "openai",
      messages,
      options
    );
  }
  throw new Error("No external LLM API key configured");
}
