import settings from "../../scripts/maximum-quality.json";
import { planDeadline } from "./deadline";

type Environment = Record<string, string | undefined>;

export const maximumQuality = {
  ...settings, effort: settings.effort as "xhigh",
  sessionMs: settings.sessionSeconds * 1000,
  verificationMs: settings.localVerificationSeconds * 1000,
  minimumOperationMs: (settings.sessionSeconds - settings.startupSeconds - settings.handoffSeconds -
    settings.teardownSeconds - settings.localVerificationSeconds) * 1000,
};
export const geminiQualification = {
  model: "gemini-4-hydrogen", effort: "xhigh" as const, completionTokens: 32_768, attempts: 5,
};
export const neonQualification = {
  model: "gemini-4-neon", effort: "medium" as const, completionTokens: 8192, attempts: 5,
  inputTokens: 16_000, authorizationUsd: "1.00",
};

export function geminiQualificationFor(model?: string) {
  return model === neonQualification.model ? neonQualification : geminiQualification;
}

export function isMaximumQuality(env: Environment) {
  return env.PLANCODA_INFERENCE_PROFILE === "maximum-quality";
}

export function isGeminiQualification(env: Environment) {
  return env.PLANCODA_INFERENCE_PROFILE === "gemini-qualification";
}

export function isLocalQualification(env: Environment) {
  return isMaximumQuality(env) || isGeminiQualification(env);
}

export function operationDeadline(env: Environment, now = Date.now()) {
  if (!isLocalQualification(env)) return planDeadline(env.PLAN_DEADLINE_MS);
  const timeLeft = Date.parse(env.PLANCODA_LIVE_UNTIL ?? "") - now - maximumQuality.verificationMs;
  return Number.isFinite(timeLeft) ? Math.max(0, Math.min(timeLeft, maximumQuality.sessionMs)) : 0;
}

export function qualificationEnvironment(gemini: boolean, model?: string) {
  const profile = gemini ? geminiQualificationFor(model) : maximumQuality;
  return {
    PLAN_DEADLINE_MS: "",
    AI_REASONING_FIELD: gemini ? "reasoning_effort" : "chat_template_kwargs", AI_RESPONSE_FORMAT: "json_schema", AI_STREAM_OUTPUT: "false",
    AI_MAX_COMPLETION_TOKENS: String(profile.completionTokens),
    ...Object.fromEntries(["MASTERMIND", "WORKHORSE", "DEVIL"].flatMap((role) => [
      [`AI_${role}_EFFORT`, profile.effort],
      [`AI_${role}_REASONING_TOKENS`, gemini ? "" : String(maximumQuality.thinkingTokens)],
    ])),
    ...Object.fromEntries(["MASTERMIND", "DRAFT", "REPAIR", "DEVIL"].map((stage) =>
      [`AI_${stage}_MAX_COMPLETION_TOKENS`, String(profile.completionTokens)])),
  };
}
