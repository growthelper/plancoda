import OpenAI from "openai";
import { modalProxyHeaders } from "./modal-serving";
import { isGeminiQualification, maximumQuality, neonQualification } from "./inference-profile";
import type { StreamMetrics } from "../domain/schema";
import { setTimeout as delay } from "node:timers/promises";

export type Effort = "low" | "medium" | "high" | "xhigh" | "none";
export type ModelRequest = {
  model: string; system: string; prompt: string; schema: Record<string, unknown>; schemaName: string;
  completionLimit: number; effort: Effort; thinkingBudget?: number;
};
export type Completion = {
  model: string | null; responseId: string | null; inputTokens: number | null; outputTokens: number | null;
  thinkingTokens: number | null; finishReason: string | null; content: string | null; stream?: StreamMetrics; httpStatus?: number;
};
export type Transport = (request: ModelRequest, signal: AbortSignal, progress?: (metrics: StreamMetrics) => void,
  capture?: (partial: Completion) => void) => Promise<Completion>;
export type ModelEnvironment = Record<string, string | undefined>;
export const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta";
export const QWEN4_FP8 = "Qwen/Qwen4-35B-A3B-FP8";
const MAX_RESPONSE_BYTES = 262_144;

export class TransportRejection extends Error {
  constructor(readonly status: number, readonly payload: unknown, readonly responseId?: string | null) { super(`Provider HTTP ${status}`); }
}
export class StreamInterrupted extends Error {
  constructor(message: string, readonly partial: Completion, options?: ErrorOptions) { super(message, options); }
}

function empty(): Completion {
  return { model: null, responseId: null, inputTokens: null, outputTokens: null, thinkingTokens: null, finishReason: null, content: null };
}

function streamOutput(progress?: (metrics: StreamMetrics) => void, capture?: (partial: Completion) => void) {
  const start = performance.now();
  const encoder = new TextEncoder();
  const metrics: StreamMetrics = { chunks: 0, firstVisibleMs: null, outputBytes: 0, nonWhitespaceChars: 0, longestWhitespaceRun: 0,
    firstTokenMs: null, firstReasoningMs: null, lastTokenMs: null, reasoningChars: 0, visibleBytesPerSecond: null };
  let spaces = 0;
  let notified = -1_000;
  const parts: string[] = [];
  function result(completion: Completion): Completion {
    const tokenWindow = (metrics.lastTokenMs ?? 0) - (metrics.firstTokenMs ?? 0);
    const observedTokensPerSecond = completion.outputTokens !== null && tokenWindow >= 1000
      ? Math.round(completion.outputTokens * 1000 / tokenWindow) : null;
    return { ...completion, content: parts.length ? parts.join("") : null, stream: { ...metrics, observedTokensPerSecond } };
  }
  return {
    record(text: string, completion: Completion, reasoningLength = 0) {
      metrics.chunks += 1;
      const elapsed = Math.round(performance.now() - start);
      const visibleStart = metrics.firstVisibleMs === null && /\S/u.test(text);
      const phaseChanged = (reasoningLength > 0 && metrics.firstReasoningMs === null) || visibleStart;
      if (text || reasoningLength > 0) {
        metrics.firstTokenMs ??= elapsed;
        metrics.lastTokenMs = elapsed;
      }
      if (reasoningLength > 0) {
        metrics.firstReasoningMs ??= elapsed;
        metrics.reasoningChars = (metrics.reasoningChars ?? 0) + reasoningLength;
      }
      if (text) {
        if (visibleStart) metrics.firstVisibleMs = elapsed;
        metrics.outputBytes += encoder.encode(text).byteLength;
        if (metrics.outputBytes > MAX_RESPONSE_BYTES) throw new StreamInterrupted("The provider exceeded the structured output size limit.", completion);
        for (const char of text) {
          if (/\s/u.test(char)) { spaces++; metrics.longestWhitespaceRun = Math.max(metrics.longestWhitespaceRun, spaces); }
          else { spaces = 0; metrics.nonWhitespaceChars++; }
        }
        parts.push(text);
        if (metrics.firstVisibleMs !== null && elapsed > metrics.firstVisibleMs) {
          metrics.visibleBytesPerSecond = Math.round(metrics.outputBytes * 1000 / (elapsed - metrics.firstVisibleMs));
        }
        if (metrics.longestWhitespaceRun >= 2_048) throw new StreamInterrupted("The provider produced 2,048 consecutive whitespace characters without advancing the JSON.", completion);
      }
      if (phaseChanged || elapsed - notified >= 1_000) {
        notified = elapsed;
        progress?.({ ...metrics });
        capture?.(result(completion));
      }
    },
    result,
  };
}

export function openAITransport(env: ModelEnvironment, endpoint: URL): Transport {
  const client = new OpenAI({ baseURL: endpoint.toString(), apiKey: env.AI_API_KEY, maxRetries: 0,
    defaultHeaders: modalProxyHeaders(env, endpoint), fetchOptions: { redirect: "error" } });
  const objectMode = env.AI_RESPONSE_FORMAT === "json_object";
  const useStreaming = env.AI_STREAM_OUTPUT === "true";
  return async (request, signal, progress, capture) => {
    const args = {
      model: request.model, max_completion_tokens: request.completionLimit,
      ...(request.thinkingBudget === undefined ? {} : { thinking_token_budget: request.thinkingBudget }),
      messages: [
        { role: "system" as const, content: request.system + (objectMode ? ` Return JSON matching this schema exactly: ${JSON.stringify(request.schema)}` : "") },
        { role: "user" as const, content: request.prompt },
      ],
      response_format: objectMode ? { type: "json_object" as const } :
        { type: "json_schema" as const, json_schema: { name: request.schemaName, strict: true, schema: request.schema } },
      ...(env.AI_REASONING_FIELD === "chat_template_kwargs" ?
        { chat_template_kwargs: { reasoning_effort: request.model === QWEN4_FP8 && request.effort === "none" ? "off" : request.effort,
          enable_thinking: request.effort !== "none" } } : { reasoning_effort: request.effort }),
    };
    const result = empty();
    const diagnostics = streamOutput(progress, capture);
    try {
      if (!useStreaming) {
        const { data, response } = await client.chat.completions.create({ ...args, stream: false }, { signal }).withResponse();
        const choice = data.choices?.[0];
        return { ...result, httpStatus: response.status, model: data.model, responseId: data.id, inputTokens: data.usage?.prompt_tokens ?? null,
          outputTokens: data.usage?.completion_tokens ?? null, thinkingTokens: data.usage?.completion_tokens_details?.reasoning_tokens ?? null,
          finishReason: choice?.finish_reason ?? null, content: choice?.message?.content ?? null };
      }
      const { data: stream, response } = await client.chat.completions.create({ ...args, stream: true, stream_options: { include_usage: true } }, { signal }).withResponse();
      result.httpStatus = response.status;
      for await (const chunk of stream) {
        if (chunk.model && result.model && result.model !== chunk.model) throw new StreamInterrupted("The provider model changed during the response.", result);
        result.model = chunk.model || result.model;
        result.responseId = chunk.id || result.responseId;
        if (chunk.usage) {
          result.inputTokens = chunk.usage.prompt_tokens;
          result.outputTokens = chunk.usage.completion_tokens;
          result.thinkingTokens = chunk.usage.completion_tokens_details?.reasoning_tokens ?? null;
        }
        const choice = chunk.choices[0];
        if (choice?.finish_reason) result.finishReason = choice.finish_reason;
        const delta = choice?.delta as { content?: string | null; reasoning_content?: unknown; reasoning?: unknown } | undefined;
        const reasoning = delta?.reasoning_content ?? delta?.reasoning;
        diagnostics.record(delta?.content ?? "", result, typeof reasoning === "string" ? reasoning.length : 0);
      }
      signal.throwIfAborted();
      return diagnostics.result(result);
    } catch (error) {
      if (error instanceof OpenAI.APIError && error.status) throw new TransportRejection(error.status, error.error, error.requestID);
      if (useStreaming) throw new StreamInterrupted(error instanceof StreamInterrupted ? error.message : "The provider stream was interrupted.", diagnostics.result(result), { cause: error });
      throw error;
    }
  };
}

export function bufferedJobTransport(env: ModelEnvironment, endpoint: URL): Transport {
  const base = new URL(endpoint);
  if (base.pathname.replace(/\/$/, "") !== "/v1") throw new Error("Maximum-quality requires the gateway's /v1 base URL.");
  return async (request, signal) => {
    const job = new URL(`/qualification/jobs/${crypto.randomUUID()}`, base);
    const headers = { Authorization: `Bearer ${env.AI_API_KEY}`, "Content-Type": "application/json" };
    const attempt = AbortSignal.any([signal, AbortSignal.timeout(maximumQuality.sessionMs)]);
    const exchange = (method: string, body?: string) => fetch(job, {
      method, body, headers, redirect: "error", cache: "no-store",
      signal: AbortSignal.any([attempt, AbortSignal.timeout(30_000)]),
    });
    let delivered = false;
    try {
      const accepted = await exchange("POST", JSON.stringify({
        model: request.model, stream: false, max_completion_tokens: request.completionLimit,
        thinking_token_budget: request.thinkingBudget, chat_template_kwargs: {
          reasoning_effort: request.effort, enable_thinking: true,
        },
        messages: [{ role: "system", content: request.system }, { role: "user", content: request.prompt }],
        response_format: { type: "json_schema", json_schema: { name: request.schemaName, strict: true, schema: request.schema } },
      }));
      if (accepted.status !== 202) throw new TransportRejection(accepted.status, await accepted.json().catch(() => null));
      await accepted.body?.cancel();
      for (;;) {
        await delay(1_000, undefined, { signal: attempt });
        // Retrying a status read never triggers another invocation.
        const response = await exchange("GET").catch(() => {
          attempt.throwIfAborted();
          return null;
        });
        if (!response) continue;
        if (response.status === 202 || [502, 503, 504].includes(response.status) && !response.headers.has("x-plancoda-job-result")) {
          await response.body?.cancel();
          continue;
        }
        const data = await response.json();
        delivered = true;
        if (!response.ok) throw new TransportRejection(response.status, data);
        const choice = data.choices?.[0];
        return {
          ...empty(), httpStatus: response.status, model: data.model, responseId: data.id,
          inputTokens: data.usage?.prompt_tokens ?? null, outputTokens: data.usage?.completion_tokens ?? null,
          thinkingTokens: data.usage?.completion_tokens_details?.reasoning_tokens ?? null,
          finishReason: choice?.finish_reason ?? null, content: choice?.message?.content ?? null,
        };
      }
    } finally {
      if (!delivered) await fetch(job, { method: "DELETE", headers, redirect: "error", signal: AbortSignal.timeout(2_000) })
        .then((response) => response.body?.cancel(), () => undefined).catch(() => undefined);
    }
  };
}

type GeminiPart = { text?: unknown; thought?: boolean };
export type GeminiResponse = {
  responseId?: string; modelVersion?: string; candidates?: { index?: number; content?: { parts?: GeminiPart[] }; finishReason?: string }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; totalTokenCount?: number };
  promptFeedback?: { blockReason?: string }; error?: { code?: number; message?: string };
};

async function* sse(response: Response): AsyncGenerator<GeminiResponse> {
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new Error("The managed endpoint did not provide an SSE stream.");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  let data: string[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      if (pending.length > MAX_RESPONSE_BYTES) throw new Error("The provider sent an oversized stream frame.");
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        const line = pending.slice(0, newline).replace(/\r$/, "");
        pending = pending.slice(newline + 1);
        if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        if (!line && data.length) {
          const payload = data.join("\n");
          data = [];
          if (payload === "[DONE]") return;
          yield JSON.parse(payload) as GeminiResponse;
        }
        newline = pending.indexOf("\n");
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function applyGeminiFrame(result: Completion, frame: GeminiResponse) {
  if (frame.modelVersion && result.model && frame.modelVersion !== result.model) throw new StreamInterrupted("The provider model changed during the response.", result);
  if (frame.modelVersion) result.model = frame.modelVersion;
  if (frame.responseId) result.responseId = frame.responseId;
  if (frame.error) throw new TransportRejection(frame.error.code ?? 502, frame.error, result.responseId);
  const usage = frame.usageMetadata;
  if (usage) {
    result.inputTokens = usage.promptTokenCount ?? result.inputTokens;
    result.thinkingTokens = usage.thoughtsTokenCount ?? result.thinkingTokens;
    if (usage.candidatesTokenCount !== undefined) result.outputTokens = usage.candidatesTokenCount + (usage.thoughtsTokenCount ?? 0);
    else if (usage.totalTokenCount !== undefined && result.inputTokens !== null) result.outputTokens = Math.max(0, usage.totalTokenCount - result.inputTokens);
  }
  const candidate = frame.candidates?.find(({ index }) => index === undefined || index === 0);
  if (candidate?.finishReason) result.finishReason = candidate.finishReason === "STOP" ? "stop" : candidate.finishReason === "MAX_TOKENS" ? "length" : candidate.finishReason;
  else if (frame.promptFeedback?.blockReason) result.finishReason = frame.promptFeedback.blockReason;
  return candidate?.content?.parts?.filter((part) => !part.thought && typeof part.text === "string").map(({ text }) => text).join("") ?? "";
}

export function geminiTransport(env: ModelEnvironment): Transport {
  const useStreaming = env.AI_STREAM_OUTPUT !== "false";
  return async (request, signal, progress, capture) => {
    const dispatch = useStreaming ? "streamGenerateContent?alt=sse" : "generateContent";
    const base = `${GEMINI_API}/models/${encodeURIComponent(request.model)}`;
    const headers = { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY! };
    const body = { systemInstruction: { parts: [{ text: request.system }] }, contents: [{ role: "user", parts: [{ text: request.prompt }] }],
      generationConfig: { responseMimeType: "application/json", responseJsonSchema: request.schema, maxOutputTokens: request.completionLimit,
        candidateCount: 1, thinkingConfig: { thinkingLevel: request.effort.toUpperCase(), includeThoughts: false } } };
    if (isGeminiQualification(env) && request.model === neonQualification.model) {
      const counted = await fetch(`${base}:countTokens`, {
        method: "POST", redirect: "error", headers, signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
        body: JSON.stringify({ generateContentRequest: { model: `models/${request.model}`, ...body } }),
      });
      const result = await counted.json().catch(() => null);
      if (!counted.ok) throw new TransportRejection(counted.status, result, counted.headers.get("x-goog-request-id"));
      const count = result?.totalTokens;
      if (!Number.isSafeInteger(count) || count <= 0 || count > neonQualification.inputTokens) {
        throw new TransportRejection(422, { error: {
          message: "The Neon qualification requires a verified prompt within the authorized input token limit.",
          inputTokenLimit: neonQualification.inputTokens, countedInputTokens: Number.isSafeInteger(count) ? count : null,
        } });
      }
    }
    const response = await fetch(`${base}:${dispatch}`, {
      method: "POST", redirect: "error", signal,
      headers, body: JSON.stringify(body),
    });
    const result = { ...empty(), httpStatus: response.status, responseId: response.headers.get("x-goog-request-id") };
    if (!response.ok) throw new TransportRejection(response.status, await response.json().catch(() => null), result.responseId);
    if (!useStreaming) {
      const frame = await response.json() as GeminiResponse;
      const content = applyGeminiFrame(result, frame);
      return { ...result, content: content || null };
    }
    const diagnostics = streamOutput(progress, capture);
    try {
      for await (const frame of sse(response)) diagnostics.record(applyGeminiFrame(result, frame), result);
      signal.throwIfAborted();
      return diagnostics.result(result);
    } catch (error) {
      if (error instanceof TransportRejection) throw error;
      throw new StreamInterrupted(error instanceof StreamInterrupted ? error.message : "The managed provider stream was interrupted.", diagnostics.result(result), { cause: error });
    }
  };
}
