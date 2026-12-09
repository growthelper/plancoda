import { mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { appendFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { auditMatches } from "../src/domain/state";
import { totals } from "../src/domain/money";
import { validate } from "../src/domain/validate";
import type { RunRequest } from "../src/domain/schema";
import { materialize, orchestrate, type RunResult } from "../src/server/orchestrate";
import { createClient, ModelOutputError, providerConfigured, type AgentClient, type Output, type Stage } from "../src/server/provider";
import { sanitizeModelData } from "../src/server/model-evidence";
import { modalProxyHeaders } from "../src/server/modal-serving";
import { focusedCreateMs, focusedOperationMs, focusedRecoverMs, focusedStageWindow, qualificationMilestones, qualify } from "./qualification";
import focusedProfile from "./focused-qualification.json";
import { repairCafe, wedding } from "./scenarios";

const MODEL = "Qwen/Qwen4-35B-A3B-FP8";

async function verifyEndpoint(signal: AbortSignal, minimumContext?: number) {
  const base = new URL(process.env.AI_BASE_URL!);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash || !base.pathname.replace(/\/$/, "").endsWith("/v1")) {
    throw new Error("Use the confirmed HTTPS Modal API base ending in /v1.");
  }
  const url = new URL(base.pathname.replace(/\/$/, "") + "/models", base.origin);
  const proxy = modalProxyHeaders(process.env, base);
  const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), redirect: "error" as const };
  const anonymous = await fetch(url, { ...options, headers: proxy });
  await anonymous.body?.cancel();
  if (anonymous.status !== 401 && anonymous.status !== 403) throw new Error("The endpoint did not reject an unauthenticated request.");
  const authenticated = await fetch(url, { ...options, headers: { ...proxy, Authorization: `Bearer ${process.env.AI_API_KEY}` } });
  if (!authenticated.ok) {
    await authenticated.body?.cancel();
    throw new Error(`The authenticated model-list request returned HTTP ${authenticated.status}.`);
  }
  const models = z.object({ data: z.array(z.object({ id: z.string(), max_model_len: z.number().int().optional() })).max(100) }).safeParse(await authenticated.json());
  const served = models.success ? models.data.data.find(({ id }) => id === MODEL) : undefined;
  if (!served) throw new Error("The endpoint did not list the exact Qwen4 FP8 model.");
  if (minimumContext !== undefined && (served.max_model_len ?? 0) < minimumContext) throw new Error("The endpoint did not advertise the focused 32,768-token context.");
}

async function main() {
  const isolated = process.env.EVENTIQ_MODAL_QUALIFICATION === "authorized-single-sandbox";
  const { values } = parseArgs({ options: {
    "execute-authorized": { type: "boolean" }, "attempt-limit": { type: "string" }, "max-seconds": { type: "string" },
    "scope": { type: "string" },
  }, strict: true });
  if (!isolated && !values["execute-authorized"]) {
    console.log("Qualification skipped. An existing authorized Modal endpoint and explicit attempt and time limits are required.");
    return;
  }
  if (!providerConfigured() || process.env.AI_MODEL !== MODEL) throw new Error("Configure the exact FP8 Modal endpoint on the server and set AI_ENABLED=true.");
  const scope = isolated ? process.env.EVENTIQ_QUALIFICATION_SCOPE ?? "full" : values.scope ?? "full";
  if (scope !== "full" && scope !== "catalog-recovery" && scope !== "creation-only") throw new Error("Unknown qualification scope.");
  const creationOnly = scope === "creation-only";
  const focused = scope !== "full";
  const buffered = process.env.EVENTIQ_QUALIFICATION_BUFFERED === "1";
  if (buffered && (!isolated || !creationOnly)) throw new Error("Buffered qualification requires an authorized creation-only sandbox.");
  const workhorseEffort = creationOnly ? "high" : "low";
  const workhorseThinking = creationOnly ? "1536" : "768";
  const minimum = creationOnly ? 3 : focused ? 7 : 10;
  const maximum = creationOnly ? 5 : focused ? 10 : 15;
  const limit = isolated ? maximum : Number(values["attempt-limit"]);
  const maxSeconds = Number(isolated ? process.env.EVENTIQ_QUALIFICATION_MAX_SECONDS ?? "900" : values["max-seconds"]);
  const secondsLimit = creationOnly ? 360 : focused ? 480 : 900;
  if (!Number.isInteger(limit) || limit < minimum || limit > maximum || !Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > secondsLimit) {
    throw new Error(`Qualification requires ${minimum}–${maximum} total attempts and a 1–${secondsLimit} second time limit.`);
  }
  if (focused && (process.env.AI_STREAM_OUTPUT !== (buffered ? "false" : "true") || process.env.AI_RESPONSE_FORMAT !== "json_schema" ||
      (process.env.AI_REASONING_FIELD ?? "reasoning_effort") !== "reasoning_effort" || process.env.AI_MASTERMIND_REASONING_TOKENS !== "2048" ||
      process.env.AI_WORKHORSE_REASONING_TOKENS !== workhorseThinking || process.env.AI_DEVIL_REASONING_TOKENS !== "2048")) {
    throw new Error("Qualification requires the specified response delivery and focused JSON-schema and thinking-budget profile.");
  }
  const stop = new AbortController();
  const launcherDeadline = isolated && process.env.EVENTIQ_QUALIFICATION_DEADLINE_EPOCH_MS ? Number(process.env.EVENTIQ_QUALIFICATION_DEADLINE_EPOCH_MS) : undefined;
  if (launcherDeadline !== undefined && !Number.isSafeInteger(launcherDeadline)) throw new Error("Qualification requires a valid launcher deadline.");
  const sessionMs = Math.max(1, Math.min(maxSeconds * 1000, launcherDeadline === undefined ? Infinity : launcherDeadline - Date.now()));
  const stopAt = performance.now() + sessionMs;
  process.once("SIGTERM", () => stop.abort());
  process.once("SIGINT", () => stop.abort());
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(sessionMs)]);
  let destination = process.env.EVENTIQ_ASSESSMENT_PATH;
  if (!isolated) {
    await verifyEndpoint(signal, focused ? 32768 : undefined);
    await mkdir(".eventiq-local", { recursive: true, mode: 0o700 });
    destination = join(await mkdtemp(".eventiq-local/qualification-connected-"), "assessment.json");
  }
  if (!destination) throw new Error("The local qualification artifact path is missing.");
  const journalPath = join(dirname(destination), "attempts.ndjson");
  writeFileSync(journalPath, "", { flag: "wx", mode: 0o600 });
  const secrets = [process.env.AI_API_KEY!, new URL(process.env.AI_BASE_URL!).origin, process.env.AI_BASE_URL!];
  function journal(details: Record<string, unknown>) {
    appendFileSync(journalPath, JSON.stringify({ at: new Date().toISOString(), ...sanitizeModelData(details, secrets) }) + "\n", { mode: 0o600 });
  }
  const startedAt = new Date().toISOString();
  const observations: { scenario: string; responseFormat: string; quality: unknown; result: RunResult }[] = [];
  const paired: { effort: string; elapsedMs: number; quality: unknown; response: unknown }[] = [];
  let originalWeddingDraft: { input: unknown; attempt: number } | undefined;
  let attempts = 0;
  const outcomes = new Map<string, boolean>();
  let admission: string | null = null;
  const milestones = { creation: { status: "not-run" }, creationAudit: { status: "not-run" }, recovery: { status: "not-run" }, finalVerification: { status: "not-run" } };
  let responseFormat = process.env.AI_RESPONSE_FORMAT ?? "json_schema";
  const client = (workhorse: "low" | "high") => createClient({ ...process.env, AI_RESPONSE_FORMAT: responseFormat }, { mastermind: "high", workhorse, devil: "high" }, { retainEvidence: true });
  const baseline = client(workhorseEffort);
  if (focused && (Object.keys(focusedProfile.stages) as Stage[]).some((stage) => baseline.completionLimitFor?.(stage) !== focusedProfile.stages[stage].tokens)) {
    throw new Error("Qualification requires the exact focused role completion limits.");
  }
  const source = baseline.source === "fixture" ? "fixture" : "modal";
  function bounded(client: AgentClient, scenario: string): AgentClient {
    const operationAttemptOffset = attempts;
    return { ...client, async invoke(stage, payload, signal, correction, progress) {
      if (attempts >= limit) throw new Error("Qualification attempt ceiling reached.");
      signal.throwIfAborted();
      const attempt = attempts + 1;
      const context = { attempt, scenario, stage, model: client.model, responseFormat,
        responseDelivery: process.env.AI_STREAM_OUTPUT === "true" ? "streaming" : "buffered",
        requestedCompletionTokens: client.completionLimitFor?.(stage),
        requestedEffort: client.effortFor?.(stage), requestedThinkingTokens: client.thinkingBudgetFor?.(stage) };
      journal({ type: "dispatch", ...context, protocol: client.protocol, correctionPaths: correction?.issues.map(({ path }) => path) });
      attempts = attempt;
      if (scenario === "wedding" && stage === "draft" && !correction) {
        originalWeddingDraft ??= { input: payload, attempt: attempt - operationAttemptOffset };
      }
      const began = performance.now();
      let lastProgress = -5_000;
      let lastSnapshot = -5_000;
      let observedReasoning = false;
      let observedVisible = false;
      let reply;
      try {
        reply = await client.invoke(stage, payload, signal, correction, (stream) => {
          const elapsedMs = Math.round(performance.now() - began);
          const reasoning = (stream.reasoningChars ?? 0) > 0;
          const visible = stream.firstVisibleMs !== null;
          if (elapsedMs - lastProgress >= 5_000 || reasoning !== observedReasoning || visible !== observedVisible) {
            journal({ type: "stream-progress", ...context, elapsedMs, stream });
            lastProgress = elapsedMs;
            observedReasoning = reasoning;
            observedVisible = visible;
          }
          progress?.(stream);
        }, stage === "draft" || stage === "repair" ? (evidence, usage) => {
          const elapsedMs = Math.round(performance.now() - began);
          if (evidence.completion && elapsedMs - lastSnapshot >= 5_000) {
            journal({ type: "stream-snapshot", ...context, elapsedMs, evidence, usage });
            lastSnapshot = elapsedMs;
          }
        } : undefined);
      } catch (error) {
        journal({
          type: "failed", ...context, elapsedMs: Math.round(performance.now() - began),
          usage: error instanceof ModelOutputError ? error.usage : null,
          abortKind: signal.aborted ? signal.reason?.name === "TimeoutError" ? "deadline" : "cancelled" : null,
          finding: error instanceof ModelOutputError ? error.message : signal.aborted ? "Request interrupted." : "Provider call did not complete.",
          evidence: error instanceof ModelOutputError ? error.evidence : undefined,
        });
        throw error;
      }
      journal({ type: "response", ...context, elapsedMs: Math.round(performance.now() - began), usage: reply.usage, output: reply.output, evidence: reply.evidence });
      return reply;
    } };
  }
  async function save() {
    const temporary = `${destination}.tmp`;
    const body = {
      source, model: MODEL, scope, startedAt, updatedAt: new Date().toISOString(), attemptLimit: limit, maxSeconds, attempts,
      attemptJournal: "attempts.ndjson", providerMeteredCostUsd: null, observations, paired,
      ...(focused ? { milestones, admission, timing: { creationMs: focusedCreateMs, recoveryMs: creationOnly ? 0 : focusedRecoverMs, operationMs: focusedOperationMs } } : {}),
    };
    await writeFile(temporary, JSON.stringify(sanitizeModelData(body, secrets), null, 2) + "\n", { mode: 0o600 });
    await rename(temporary, destination!);
  }
  async function run(scenario: "wedding" | "entered-catalog" | "recovery", request: RunRequest, allowed = 5) {
    if (attempts + allowed > limit) throw new Error("The next operation cannot reserve its remaining attempt bound.");
    signal.throwIfAborted();
    if (scenario === "wedding") originalWeddingDraft = undefined;
    const reservedRecoveryMs = scope === "catalog-recovery" && request.mode === "create" ? focusedRecoverMs : 0;
    const operationMs = Math.max(1, Math.floor(Math.min(stopAt - performance.now() - reservedRecoveryMs, focusedOperationMs)));
    const operationStopAt = performance.now() + operationMs;
    const allocateWindow = focused && request.mode !== "audit" ? focusedStageWindow(request.mode, () => operationStopAt - performance.now()) : undefined;
    const beforeAttempt = allocateWindow ? (stage: Stage, label?: string) => {
      const timeoutMs = allocateWindow(stage, label);
      journal({ type: "stage-window", scenario, stage, attempt: attempts + 1, timeoutMs });
      return timeoutMs;
    } : undefined;
    const result = await orchestrate({
      request, client: bounded(client(workhorseEffort), scenario), signal, deadlineMs: operationMs, attemptLimit: allowed, beforeAttempt,
      emit(event) {
        if (event.type === "attempt") {
          if (focused && event.record.status === "error") journal({ type: "attempt-outcome", scenario, attempt: attempts, record: event.record });
          console.log(`${scenario} · ${event.record.stage} · ${event.record.status} · ${event.record.latencyMs} ms`);
        }
      },
    });
    const plan = result.plan;
    const taskText = plan?.tasks.filter((row) => row.status === "open").map((row) => `${row.label} ${row.criterion}`).join(" ") ?? "";
    const quality = scenario === "wedding" ? {
      verified: !!plan && await auditMatches(plan) && !validate(plan).some((row) => row.severity === "blocker"),
      completedAllRoles: ["Mastermind", "Workhorse", "Devil’s Advocate"].every((role) =>
        result.run.attempts.some((record) => record.role === role && record.status === "success" && record.model === MODEL)),
      briefPreserved: plan?.brief.guests === 200 && plan.brief.budget === 50_000_000 && plan.brief.currency === "INR",
      fixedWeddingSchedule: plan?.activities.some((row) => row.id === "ceremony" && row.start === 1050 && row.coversGuests) === true &&
        plan.activities.some((row) => row.id === "dinner" && row.start === 1170 && row.coversGuests),
      portraitsAndTeardown: !!plan && plan.activities.some((row) => row.active && /portrait|family photo/i.test(row.label)) &&
        plan.activities.some((row) => row.active && row.kind === "teardown" && row.end <= 1380),
      guestFollowups: [/accessib|mobility|step.free/i, /vegetarian/i, /allerg/i].every((term) => term.test(taskText)),
      disclosedEstimates: !!plan && plan.costs.length > 0 && plan.evidence.every((row) => row.kind === "estimate") && totals(plan).unknown,
      underAllowance: !!plan && totals(plan).headroom >= 0,
    } : await qualify(scenario, request, result);
    const passed = scenario === "wedding" ? Object.values(quality).every((item) => item === true) : "passed" in quality && quality.passed === true;
    if (focused && request.mode !== "audit") Object.assign(milestones, await qualificationMilestones(request.mode, result, MODEL));
    outcomes.set(scenario, passed && (!focused || (scenario === "recovery" ? milestones.finalVerification : milestones.creationAudit).status === "passed"));
    observations.push({ scenario, responseFormat, quality, result });
    await save();
    console.log(`${scenario} · ${result.status} · ${result.run.attempts.length} attempts`);
    if (focused && result.status !== "review") console.log(result.message);
    return result;
  }
  if (focused && stopAt - performance.now() < focusedCreateMs + (creationOnly ? 0 : focusedRecoverMs)) {
    admission = creationOnly ? "Insufficient runtime for creation with an independent audit."
      : "Insufficient runtime for creation and recovery with both independent audits.";
    await save();
    console.log(admission);
    process.exitCode = 1;
    return;
  }
  await save();
  async function createCase(scenario: "wedding" | "entered-catalog", request: RunRequest, allowed: number) {
    let result = await run(scenario, request, allowed);
    const used = result.run.attempts.length;
    if (!focused && !result.plan && !signal.aborted && responseFormat === "json_schema" && allowed - used >= 3 &&
        result.run.attempts.some((item) => item.status === "error" && item.finding.includes("Structured output was rejected."))) {
      responseFormat = "json_object";
      console.log("Structured decoding was rejected. Retrying within the operation cap with the same local contracts.");
      result = await run(scenario, request, allowed - used);
    }
    return result;
  }
  const entered = await createCase("entered-catalog", repairCafe, Math.min(5, limit - (creationOnly ? 0 : focused ? 4 : 7)));
  if (creationOnly) {
    console.log(`Creation qualification ended with ${attempts} of ${limit} allowed model attempts. Assessment saved to ${destination}.`);
    if (!outcomes.get("entered-catalog")) process.exitCode = 1;
    return;
  }
  const firstFailure = entered.run.attempts[0];
  if (!entered.plan && firstFailure?.status === "error" &&
      /http (400|401|403|404|422|429)|did not identify the configured model/i.test(firstFailure.finding)) {
    console.log("The first stage hit a provider configuration or quota error. Stopping before the next event.");
    process.exitCode = 1;
    return;
  }
  if (entered.plan && outcomes.get("entered-catalog")) {
    await run("recovery", { mode: "recover", plan: entered.plan, budget: 145_000 }, Math.min(5, limit - attempts - (focused ? 0 : 3)));
  } else {
    console.log("Recovery requires a qualifying custom-catalog plan.");
  }
  if (focused) {
    console.log(`Focused qualification ended with ${attempts} of ${limit} allowed model attempts. Assessment saved to ${destination}.`);
    if (!outcomes.get("entered-catalog") || !outcomes.get("recovery")) process.exitCode = 1;
    return;
  }
  const weddingResult = await createCase("wedding", wedding, Math.min(5, limit - attempts));

  if (!signal.aborted && attempts < limit && originalWeddingDraft) {
    const { input, attempt } = originalWeddingDraft;
    const original = weddingResult.run.attempts.find((entry) => entry.attempt === attempt);
    const draft = weddingResult.trace.entries.find((entry) => entry.type === "artifact" && entry.attempt === attempt && entry.output.contract === "PlanDraft");
    const scoreDraft = (candidate: Output<"draft">) => {
      try {
        const content = materialize(wedding, candidate);
        const checks = validate(content);
        return { checks, blockers: checks.filter((row) => row.severity === "blocker").length,
          budget: totals(content), activities: content.activities.length, tasks: content.tasks.length };
      } catch { return "Draft could not materialize"; }
    };
    const low = draft?.type === "artifact" && draft.output.contract === "PlanDraft" ? draft.output.value : null;
    paired.push({ effort: "low", elapsedMs: original?.latencyMs ?? 0, quality: low ? scoreDraft(low) : original?.finding ?? "No complete draft",
      response: { draft: low, attempt: original } });
    const alternate = bounded(client("high"), "wedding-effort-comparison");
    const start = performance.now();
    try {
      const reply = await alternate.invoke("draft", input, AbortSignal.any([signal, AbortSignal.timeout(95_000)]));
      const quality = scoreDraft(reply.output);
      paired.push({ effort: "high", elapsedMs: Math.round(performance.now() - start), quality, response: reply });
    } catch (error) {
      paired.push({ effort: "high", elapsedMs: Math.round(performance.now() - start), quality: "Paired call failed validation or exceeded its deadline",
        response: error instanceof ModelOutputError ? { message: error.message, usage: error.usage, stream: error.stream } : null });
    }
    await save();
  }
  console.log(`Qualification ended with ${attempts} of ${limit} allowed model attempts.`);
  console.log(`Local assessment saved to ${destination}.`);
  if (["wedding", "entered-catalog", "recovery"].some((scenario) => outcomes.get(scenario) !== true)) process.exitCode = 1;
}
main().catch((error) => {
  const message = error instanceof Error ? error.message : "";
  console.error(/^Configure the exact FP8|^Qualification requires |^Use the confirmed HTTPS|^The endpoint did not |^The authenticated model-list/.test(message)
    ? message : "Qualification stopped. Check the private assessment for any completed attempts.");
  process.exitCode = 1;
});
