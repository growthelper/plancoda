import type { FieldIssue } from "./planning-contracts";
import type { StreamMetrics } from "../domain/schema";

export type ModelEvidence = {
  status: number | null;
  finishReason: string | null;
  completion: string | null;
  providerError?: unknown;
  issues: FieldIssue[];
  stream?: StreamMetrics;
};

export function redactModelText(value: string, secrets: string[], partial = false) {
  let result = value;
  for (const secret of secrets) {
    if (!secret) continue;
    result = result.replaceAll(secret, "[redacted]");
    if (!partial) continue;
    for (let length = Math.min(secret.length - 1, result.length); length >= 8; length--) {
      if (!result.endsWith(secret.slice(0, length))) continue;
      result = result.slice(0, -length) + "[redacted]";
      break;
    }
  }
  return result.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "[redacted reasoning]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|ak-[A-Za-z0-9_-]{12,}|as-[A-Za-z0-9_-]{12,})\b/g, "[redacted]")
    .replace(/([?&](?:api[_-]?key|token|password|secret)=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/("(?:api[_-]?key|access[_-]?token|password|secret|authorization|reasoning(?:_content)?)"\s*:\s*")([^"\\]|\\.)*(?:"|\\?$)/gi,
      (matched, prefix: string) => `${prefix}[redacted]${matched !== prefix && matched.endsWith('"') ? '"' : ''}`);
}

export function sanitizeModelData<T>(value: T, secrets: string[]): T {
  if (typeof value === "string") return redactModelText(value, secrets) as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeModelData(item, secrets)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).flatMap(([key, item]) =>
    /^(?:api[_-]?key|access[_-]?token|password|secret|authorization|reasoning(?:_content)?)$/i.test(key) ? [] : [[key, sanitizeModelData(item, secrets)]])) as T;
  return value;
}
