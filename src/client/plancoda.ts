import { z } from "zod";
import { attemptSchema, auditSchema, id, issueSchema, minute, planSchema, recoveryStrategies, runRequestSchema, runSchema, runTraceSchema, streamMetricsSchema, type EventPlan, type RunRequest } from "../domain/schema";
import { auditMatches, saveReview } from "../domain/state";
import type { RunEvent, RunResult } from "../server/orchestrate";

export { simulateDisruption } from "../domain/simulation";
export { briefSchema, catalogSchema, disruptionSchema, planSchema, runRequestSchema } from "../domain/schema";
export { auditMatches, diff, readWorkspace, STORAGE_KEY } from "../domain/state";
export type { Brief, Catalog, Disruption, EventPlan, RunRequest, Simulation, StreamMetrics } from "../domain/schema";
export type { RunEvent, RunResult } from "../server/orchestrate";

export function applyReview(candidate: EventPlan, expectedRevision: string | null, mode: Parameters<typeof saveReview>[3]) {
  const save = () => saveReview(localStorage, candidate, expectedRevision, mode);
  return navigator.locks ? navigator.locks.request("eventiq-save", save) : save();
}

export async function getAvailability(transport: typeof fetch = fetch): Promise<boolean> {
  const response = await transport("/api/status", { cache: "no-store" });
  const availability = response.ok ? z.object({ configured: z.boolean() }).safeParse(await response.json().catch(() => null)) : null;
  if (!availability?.success) throw new Error("Plancoda could not check inference availability.");
  return availability.data.configured;
}

export type PlanningProgress = Exclude<RunEvent, { type: "result" | "error" | "heartbeat" }>;

export class PlanningWarmup extends Error {
  constructor(message: string, readonly retryAfterSeconds: number) { super(message); }
}

const integer = z.number().int().nonnegative();
const strategy = z.enum(recoveryStrategies);
const searchStats = z.object({ explored: integer, combinations: integer, validated: integer, floor: integer, minimumBudget: integer.nullable(), gap: integer, allowance: integer });
const option = z.object({
  strategies: z.array(strategy), optionSet: z.string(), choices: z.record(id, id.nullable()), spend: integer, headroom: integer,
  affectedIds: z.array(id), changedCosts: z.array(id), cancelledCosts: z.array(id), cancelledActivities: z.array(id), movedActivities: z.array(id), changedTasks: z.array(id),
  scheduleMoves: z.array(z.object({ id, start: minute, end: minute })),
});
const searchResult = z.union([
  searchStats.extend({ ...option.shape, status: z.literal("candidate"), strategy, candidates: z.array(option).min(1) }),
  searchStats.extend({ status: z.enum(["known-floor", "no-solution", "unknown"]), reason: z.string(), affectedIds: z.array(id).optional() }),
]);
const resultSchema = z.object({
  status: runSchema.shape.status, message: z.string(), plan: planSchema.nullable(), run: runSchema, trace: runTraceSchema,
  checks: z.array(issueSchema), audit: auditSchema.nullable(),
  search: searchResult.nullable(),
});
const streamEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("stage"), stage: attemptSchema.shape.stage, role: attemptSchema.shape.role, attempt: attemptSchema.shape.attempt }),
  z.object({ type: z.literal("attempt"), record: attemptSchema }),
  z.object({ type: z.literal("provider-progress"), attempt: attemptSchema.shape.attempt, metrics: streamMetricsSchema }),
  z.object({ type: z.literal("check"), blockers: z.number().int().nonnegative(), warnings: z.number().int().nonnegative() }),
  z.object({ type: z.literal("error"), message: z.string() }),
  z.object({ type: z.literal("heartbeat") }),
  z.object({ type: z.literal("result"), result: resultSchema }),
]);

export async function runPlan(
  request: RunRequest, options: { signal: AbortSignal; onProgress?: (event: PlanningProgress) => void; transport?: typeof fetch },
): Promise<RunResult> {
  const body = runRequestSchema.parse(request);
  const response = await (options.transport ?? fetch)("/api/plan", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: options.signal,
  });
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    const message = typeof details?.message === "string" ? details.message : `The server returned HTTP ${response.status}.`;
    const retry = Number(response.headers.get("retry-after"));
    if (response.status === 503 && Number.isInteger(retry) && retry > 0 && retry <= 60) throw new PlanningWarmup(message, retry);
    throw new Error(message);
  }
  if (!response.body || !(response.headers.get("content-type") ?? "").startsWith("application/x-ndjson")) {
    throw new Error("The server did not return a planning stream.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let activeAttempt: number | null = null;
  const state: { result: RunResult | null } = { result: null };
  function readEvent(line: string) {
    if (!line.trim()) return;
    if (state.result) throw new Error("The server sent an event after the planning result.");
    let value: unknown;
    try { value = JSON.parse(line); }
    catch { throw new Error("The server returned an invalid planning event."); }
    const parsed = streamEvent.safeParse(value);
    if (!parsed.success) throw new Error("The server returned an invalid planning event.");
    const event = parsed.data;
    if (event.type === "error") throw new Error(event.message);
    if (event.type === "result") {
      state.result = event.result;
    } else if (event.type === "stage") {
      activeAttempt = event.attempt;
      options.onProgress?.(event);
    } else if (event.type === "attempt" || event.type === "check") {
      if (event.type === "attempt" && event.record.attempt === activeAttempt) activeAttempt = null;
      options.onProgress?.(event);
    } else if (event.type === "provider-progress" && event.attempt === activeAttempt) {
      options.onProgress?.(event);
    }
  }
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end = buffer.indexOf("\n");
      while (end !== -1) {
        readEvent(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf("\n");
      }
    }
    readEvent(buffer + decoder.decode());
    options.signal.throwIfAborted();
    const authoritative = state.result;
    if (!authoritative) throw new Error("The run ended before a planning result arrived.");
    const { run, trace, plan, status, audit } = authoritative;
    const baseRevision = body.mode === "create" ? null : body.plan.revision;
    if (run.mode !== body.mode || run.status !== status || trace.runId !== run.id || trace.baseRevision !== baseRevision ||
        trace.candidateRevision !== (plan?.revision ?? null) || (plan && plan.parentRevision !== baseRevision) || (status === "review") !== Boolean(plan)) {
      throw new Error("The planning result did not match this request and revision.");
    }
    if (plan && (!await auditMatches(plan) || JSON.stringify(audit) !== JSON.stringify(plan.audit?.result))) {
      throw new Error("The returned audit did not match the candidate revision.");
    }
    options.signal.throwIfAborted();
    return authoritative;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
