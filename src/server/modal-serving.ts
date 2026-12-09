import { isLocalQualification, isMaximumQuality, maximumQuality } from "./inference-profile";

type Environment = Record<string, string | undefined>;

export function modalProxyHeaders(env: Environment, endpoint: URL) {
  const key = env.AI_MODAL_PROXY_KEY;
  const secret = env.AI_MODAL_PROXY_SECRET;
  if (!key && !secret) return undefined;
  if (!key || !secret || endpoint.protocol !== "https:" || !endpoint.hostname.endsWith(".modal.direct") || endpoint.port) {
    throw new Error("Modal proxy credentials require an HTTPS Modal Server endpoint.");
  }
  return { "Modal-Key": key, "Modal-Secret": secret };
}

export function hostedWindowHasRoom(env: Environment, operationMs: number, now = Date.now()) {
  if (!isLocalQualification(env) && !env.AI_MODAL_PROXY_KEY && !env.AI_MODAL_PROXY_SECRET && !env.PLANCODA_LIVE_UNTIL) return true;
  const end = Date.parse(env.PLANCODA_LIVE_UNTIL ?? "");
  return Number.isFinite(end) && end - now >= operationMs;
}

export async function checkModalReadiness(env: Environment, signal: AbortSignal, transport: typeof fetch = fetch) {
  const maximum = isMaximumQuality(env);
  if (!maximum && !env.AI_MODAL_PROXY_KEY && !env.AI_MODAL_PROXY_SECRET) return "ready";
  try {
    const base = new URL(env.AI_BASE_URL!);
    if (base.username || base.password || base.search || base.hash || !base.pathname.replace(/\/$/, "").endsWith("/v1")) return "unavailable";
    const headers = modalProxyHeaders(env, base);
    base.pathname = maximum ? "/qualification/status" : base.pathname.replace(/\/$/, "") + "/models";
    const response = await transport(base, {
      headers: { ...headers, Authorization: `Bearer ${env.AI_API_KEY}` }, redirect: "error", cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return [429, 502, 503, 504].includes(response.status) ? "warming" : "unavailable";
    }
    const payload = await response.json();
    if (maximum) {
      const { engine } = payload;
      const matches = engine?.ready === true && engine.deliveryMode === "buffered-job" &&
        engine.reasoningField === "chat_template_kwargs" && engine.verifiedEffort === maximumQuality.effort &&
        (["model", "checkpointRevision", "vllmVersion", "xgrammarVersion", "contextTokens", "completionTokens", "thinkingTokens",
          "structuredBackend", "reasoningParser", "sessionSeconds"] as const).every((key) => engine[key] === maximumQuality[key]);
      return matches && payload.limit - payload.attempts >= maximumQuality.attempts ? "ready" : "unavailable";
    }
    return Array.isArray(payload?.data) && payload.data.some((model: { id?: unknown; max_model_len?: unknown }) =>
      model?.id === env.AI_MODEL && model.max_model_len === 32768) ? "ready" : "unavailable";
  } catch (error) {
    if (signal.aborted) return "unavailable";
    return error instanceof Error && error.name === "TimeoutError" ? "warming" : "unavailable";
  }
}
