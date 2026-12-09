import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { impactWalk } from "../domain/graph";
import { applyEnteredFollowups, applyPatch, changeEventInputs, moveActivities, provisionalTimingActivityIds, searchOptions, type SearchResult } from "../domain/recovery";
import { explainReferenceFailures } from "../domain/reference-hints";
import { analyseSchedule, scheduleDraft } from "../domain/schedule";
import { simulateDisruption } from "../domain/simulation";
import { contentSchema, roles, type Attempt, type Audit, type Content, type Draft, type EventPlan, type Issue, type Patch, type Run, type RunRequest, type RunTrace, type OutputArtifact, type TraceEntry, type WorkOrder, type StreamMetrics } from "../domain/schema";
import { candidateHash, revision } from "../domain/state";
import { lineTotal, protectedCost, selectedOption, totals } from "../domain/money";
import { budgetValues } from "../domain/plan-facts";
import { inputConflicts, preparationTasks, requiredStartWindows } from "../domain/validate";
import { DEFAULT_PLAN_DEADLINE_MS } from "./deadline";
import { ModelOutputError, parseOutput, type AgentClient, type Output, type Stage, type Usage } from "./provider";
import { allocateIdentifiers, type FieldCorrection } from "./planning-contracts";
import { draftFeasibility } from "./draft-feasibility";
import type { ModelEvidence } from "./model-evidence";
import qualificationTiming from "../../scripts/focused-qualification.json";

export type RunResult = {
  status: Run["status"];
  message: string;
  plan: EventPlan | null;
  search: SearchResult | null;
  run: Run;
  checks: Issue[];
  audit: Audit | null;
  trace: RunTrace;
};
export type RunEvent =
  | { type: "heartbeat" }
  | { type: "stage"; stage: string; role: Attempt["role"]; attempt: number }
  | { type: "attempt"; record: Attempt }
  | { type: "provider-progress"; attempt: number; metrics: StreamMetrics }
  | { type: "check"; blockers: number; warnings: number }
  | { type: "result"; result: RunResult }
  | { type: "error"; message: string };

export function baseCatalog(request: Extract<RunRequest, { mode: "create" }>) {
  return {
    ...request.catalog,
    resources: request.catalog.resources.length ? request.catalog.resources :
      [{ id: "main-venue", label: "Primary venue (to confirm)", exclusive: true, capacity: null }],
  };
}

function budgetFacts(plan: Pick<Content, "brief" | "costs">) {
  const { spend, reserve, allowance, headroom, unknown } = totals(plan);
  return {
    currency: plan.brief.currency,
    reserve,
    spendingAllowance: allowance,
    selectedCosts: plan.costs.length ? { knownSpend: spend, headroomAtKnownSpend: headroom, spendIsLowerBound: unknown } : null,
  };
}

export function creationInputs(request: Extract<RunRequest, { mode: "create" }>) {
  const { brief } = request;
  const catalog = baseCatalog(request);
  const budget = budgetFacts({ brief, costs: catalog.costs });
  const requiredActivityIds = [...new Set(brief.requirements.flatMap((rule) =>
    rule.kind === "keep-activity" || rule.kind === "start-by" || rule.kind === "start-after" ? [rule.targetId] : []))];
  const accessMinutes = Math.max(0, brief.accessEnd - brief.accessStart);
  const planningConstraints = {
    accessMinutes,
    resourceTimeBudgets: catalog.resources.map(({ id, exclusive }, index) => ({
      resourceId: id, accessStart: brief.accessStart, accessEnd: brief.accessEnd,
      exclusive, totalExclusiveMinutes: exclusive ? accessMinutes : null,
      defaultForUnassignedWork: index === 0,
    })),
    selectedOptionFacts: catalog.costs.flatMap((cost) => {
      const option = selectedOption(cost);
      return option ? [{ cost: cost.id, option: option.id, knownCost: lineTotal(option), feesEntered: option.additionalFees !== null,
        guestsCovered: option.guestsCovered, fixedTiming: option.timing }] : [];
    }),
  };
  return { brief, catalog, requiredActivityIds, requiredStartWindows: requiredStartWindows(brief), budgetFacts: budget, planningConstraints };
}

function assertDraftFlexibility(plan: Content, timing: NonNullable<Draft["timing"]>, patch: Patch) {
  for (const op of patch.operations) {
    if (op.op !== "put-activity") continue;
    const row = op.activity;
    const original = plan.activities.find(({ id }) => id === row.id);
    if (!original) continue; // applyPatch rejects new work on this path.
    const proposedRange = timing.durations?.find(({ id }) => id === row.id);
    const updatedRange = patch.timing?.durations?.find(({ id }) => id === row.id);
    const duration = row.end - row.start;
    if (proposedRange && (duration < proposedRange.min || duration > proposedRange.max ||
      (updatedRange && (updatedRange.min < proposedRange.min || updatedRange.max > proposedRange.max)))) {
      throw new Error("The feasibility correction exceeds an activity's declared duration range.");
    }
    const choices = [original.resourceIds, ...(timing.resources.find(({ id }) => id === row.id)?.choices ?? [])];
    const updatedChoices = patch.timing?.resources.find(({ id }) => id === row.id)?.choices ?? [];
    if ([row.resourceIds, ...updatedChoices].some((set) => !choices.some((eligible) =>
      isDeepStrictEqual([...set].sort(), [...eligible].sort())))) {
      throw new Error("The feasibility correction uses a resource set outside the draft's declared alternatives.");
    }
  }
}

function prioritizedChecks(issues: Issue[], limit = 20) {
  const counts = new Map<string, number>();
  return issues.map((issue) => {
    const key = `${issue.severity}:${issue.ruleId}`;
    const ordinal = counts.get(key) ?? 0;
    counts.set(key, ordinal + 1);
    return { issue, ordinal };
  }).sort((left, right) =>
    Number(right.issue.severity === "blocker") - Number(left.issue.severity === "blocker") ||
    left.ordinal - right.ordinal,
  ).slice(0, limit).map(({ issue }) => issue);
}

export function materialize(request: Extract<RunRequest, { mode: "create" }>, draft: Draft, useEnteredFollowups = false): Content {
  const catalog = baseCatalog(request);
  if (catalog.costs.length && draft.estimates.length) throw new Error("The draft introduced estimates into a supplied catalog.");
  if (draft.tasks.some((task) => task.status !== "open")) throw new Error("The initial draft cannot claim checklist work was completed or superseded.");
  const evidence = [...catalog.evidence];
  const allocate = allocateIdentifiers([...catalog.evidence, ...catalog.resources, ...request.brief.requirements, ...draft.estimates, ...draft.activities, ...draft.tasks, ...draft.risks].map((row) => row.id));
  const costs = catalog.costs.length ? catalog.costs : draft.estimates.map((row, index) => {
    const evidenceId = allocate("allocation-source", index + 1);
    evidence.push({ id: evidenceId, kind: "estimate", source: "Workhorse planning allocation", detail: row.rationale });
    const optionId = allocate("allocation-option", index + 1);
    return {
      id: row.id, label: row.label, commitment: "uncommitted" as const, paid: 0, optional: row.optional,
      changeBy: null, selection: optionId,
      options: [{ id: optionId, label: "Planning allocation", evidenceId, quantity: row.quantity, allInUnitPrice: row.allInUnitPrice, additionalFees: null, guestsCovered: row.guestsCovered, timing: [], followup: null }],
    };
  });
  const content = contentSchema.parse({
    ...catalog, evidence, costs, brief: request.brief,
    assumptions: draft.assumptions, activities: draft.activities, tasks: draft.tasks, risks: draft.risks,
  });
  return useEnteredFollowups ? applyEnteredFollowups(content) : content;
}

function publicError(error: unknown) {
  if (error instanceof ModelOutputError) return error.message;
  if (error instanceof z.ZodError) return "A role returned data outside its output contract.";
  const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
  if (status === 429) return "The inference endpoint is rate limited.";
  if (status === 401 || status === 403) return "The inference endpoint rejected its server credentials.";
  if (status === 400 || status === 404 || status === 422) return "The endpoint rejected this model or structured-output request.";
  return "The inference call did not complete.";
}

function artifact<K extends Stage>(stage: K, output: Output<K>): OutputArtifact {
  if (stage === "mastermind") return { contract: "WorkOrder", value: output as Output<"mastermind"> };
  if (stage === "scope-objective") return { contract: "WorkOrderObjective", value: output as Output<"scope-objective"> };
  if (stage === "draft") return { contract: "PlanDraft", value: output as Output<"draft"> };
  if (stage === "repair") return { contract: "PlanPatch", value: output as Output<"repair"> };
  return { contract: "Audit", value: output as Output<"devil"> };
}

function referencedRevision(payload: unknown) {
  if (typeof payload !== "object" || payload === null) return null;
  const requested = "baseRevision" in payload ? payload.baseRevision : "revision" in payload ? payload.revision : null;
  return z.uuid().safeParse(requested).data ?? null;
}

function concise<K extends Stage>(stage: K, output: Output<K>) {
  if (stage === "mastermind") return (output as Output<"mastermind">).objective;
  if (stage === "scope-objective") return (output as Output<"scope-objective">).objective;
  if (stage === "devil") {
    const result = output as Output<"devil">;
    return `${result.verdict.toUpperCase()} · ${result.issues[0]?.observed ?? "No additional concrete issue identified."}`.slice(0, 400);
  }
  if (stage === "draft") {
    const result = output as Output<"draft">;
    return `Produced ${result.activities.length} activities, ${result.estimates.length} allocation estimates and ${result.tasks.length} checklist items.`;
  }
  return `Returned ${(output as Output<"repair">).operations.length} targeted operations.`;
}

const objectiveIssue = "Replace the generic or placeholder objective with one sentence specific to this event.";

export function workOrderIssues(work: WorkOrder) {
  const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const placeholder = (value: string) => /^(?:placeholder|todo|tbd|to do|to be determined|lorem ipsum.*|do work|(?:eventiq|plancoda) work ?order|insert .+ here)$/.test(normalize(value)) ||
    /\[\s*(?:tbd|todo|placeholder|insert [^\]]+)\s*\]/i.test(value);
  const generic = (value: string) => placeholder(value) || normalize(value).split(" ").length < 2;
  const assignments = work.packages.map((item) => item.assignment);
  const problems: string[] = [];
  if (generic(work.objective)) problems.push(objectiveIssue);
  if (new Set(work.packages.map((row) => row.area)).size !== 3) problems.push("Separate the schedule, budget and checklist assignments.");
  if ([...assignments, ...work.acceptanceChecks].some(generic) ||
      new Set(assignments.map(normalize)).size !== 3 || new Set(work.acceptanceChecks.map(normalize)).size !== work.acceptanceChecks.length ||
      [...work.priorities, ...work.immutableConstraints].some((value) => !normalize(value) || placeholder(value))) {
    problems.push("Replace repeated assignments and placeholder constraints or checks with concrete details from the brief.");
  }
  return problems;
}

function auditEntityIds(plan: EventPlan, work?: WorkOrder) {
  const ids = new Set([
    ...plan.evidence, ...plan.resources, ...plan.costs, ...plan.activities, ...plan.tasks, ...plan.risks,
    ...plan.costs.flatMap((cost) => cost.options), ...plan.brief.requirements,
  ].map((row) => row.id));
  for (const id of plan.validation.flatMap((issue) => issue.entityIds)) ids.add(id);
  for (const id of work?.affectedIds ?? []) ids.add(id);
  return ids;
}

export async function orchestrate(options: {
  request: RunRequest;
  client: AgentClient;
  signal: AbortSignal;
  deadlineMs?: number;
  attemptLimit?: number;
  sharedDeadline?: boolean;
  capture?: (entry: { runId: string; stage: Stage; revision: string | null; attempt: Attempt; evidence?: ModelEvidence }) => Promise<void>;
  beforeAttempt?: (stage: Stage, label: string) => number | undefined;
  now?: () => string;
  emit?: (event: RunEvent) => void;
}): Promise<RunResult> {
  const { request, client, emit = () => {} } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const deadlineMs = options.deadlineMs ?? DEFAULT_PLAN_DEADLINE_MS;
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = AbortSignal.any([options.signal, deadline]);
  const started = performance.now();
  const attempts: Attempt[] = [];
  const actions: string[] = [];
  const entries: TraceEntry[] = [];
  const computations = new Map<string, Extract<TraceEntry, { type: "tools" }>["result"]>();
  const mode = request.mode;
  const startedAt = now();
  const runId = crypto.randomUUID();
  let search: SearchResult | null = null;
  let checks: Issue[] = [];
  let audit: Audit | null = null;
  const allowed = options.attemptLimit ?? 5;
  if (!Number.isInteger(allowed) || allowed < 1 || allowed > 5) throw new Error("An operation supports one to five model attempts.");
  const remaining = () => allowed - attempts.length;
  const sharedDeadline = options.sharedDeadline === true;
  const parent = mode === "create" ? null : request.plan;
  const name = request.mode === "create" ? request.brief.type : request.plan.brief.type;

  function transition(stage: Extract<TraceEntry, { type: "transition" }>["stage"], detail: string,
    from: string | null = null, to: string | null = null) {
    entries.push({ type: "transition", stage, from, to, detail: detail.slice(0, 400) });
  }

  function result(status: RunResult["status"], message: string, plan: EventPlan | null = null): RunResult {
    const run: Run = {
      id: runId, mode, startedAt, status, latencyMs: Math.round(performance.now() - started), attempts, actions,
    };
    if (plan) plan.runs = [...plan.runs, run].slice(-20);
    if (!plan) transition("stopped", message);
    const trace: RunTrace = {
      runId, eventName: name, currency: request.mode === "create" ? request.brief.currency : request.plan.brief.currency, source: client.source ?? "inference",
      baseRevision: parent?.revision ?? null, candidateRevision: plan?.revision ?? null, entries, protocol: client.protocol,
    };
    return { status, message, plan, search, run, checks, audit, trace };
  }

  async function call<K extends Stage>(stage: K, label: string, payload: unknown, correction?: FieldCorrection, correctionWindow?: number): Promise<Output<K>> {
    signal.throwIfAborted();
    if (!remaining()) throw new Error("The operation attempt limit has been reached.");
    const stageWindow = options.beforeAttempt?.(stage, label);
    const timeLimit = correctionWindow === undefined ? stageWindow : Math.min(correctionWindow, stageWindow ?? Infinity);
    const attemptDeadline = timeLimit === undefined ? undefined : AbortSignal.timeout(timeLimit);
    const attemptSignal = attemptDeadline ? AbortSignal.any([signal, attemptDeadline]) : signal;
    const role = roles[stage === "mastermind" || stage === "scope-objective" ? 0 : stage === "devil" ? 2 : 1];
    const attempt = attempts.length + 1;
    const begin = performance.now();
    emit({ type: "stage", stage: label, role, attempt });
    let status: Attempt["status"] = "success";
    let finding = "";
    let stream: StreamMetrics | undefined;
    let evidence: ModelEvidence | undefined;
    let usage: Usage = { model: client.model, responseId: null, inputTokens: null, outputTokens: null, thinkingTokens: null };
    try {
      const reply = await client.invoke(stage, payload, attemptSignal, correction, (metrics) => {
        stream = metrics;
        emit({ type: "provider-progress", attempt, metrics });
      });
      stream = reply.stream ?? stream;
      usage = reply.usage;
      evidence = reply.evidence;
      attemptSignal.throwIfAborted();
      const output = parseOutput(stage, reply.output);
      finding = concise(stage, output);
      entries.push({ type: "artifact", attempt, revision: referencedRevision(payload), output: artifact(stage, output) });
      return output;
    } catch (error) {
      status = "error";
      entries.push({ type: "attempt-error", attempt });
      if (error instanceof ModelOutputError) { usage = error.usage; stream = error.stream ?? stream; evidence = error.evidence; }
      finding = deadline.aborted ? "Operation deadline reached." : options.signal.aborted ? "Operation cancelled."
        : attemptDeadline?.aborted ? "The call reached its time limit with time reserved for independent review." : publicError(error);
      throw new Error(finding, { cause: error });
    } finally {
      const record: Attempt = { stage: label, role, attempt, status, latencyMs: Math.round(performance.now() - begin), finding, requestedEffort: client.effortFor?.(stage),
        requestedThinkingTokens: client.thinkingBudgetFor?.(stage), requestedCompletionTokens: client.completionLimitFor?.(stage), stream, ...usage };
      attempts.push(record);
      await options.capture?.({ runId, stage, revision: referencedRevision(payload), attempt: record, evidence });
      emit({ type: "attempt", record });
    }
  }

  async function callRepairable<K extends Stage>(stage: K, label: string, payload: unknown, reserve: number) {
    try {
      return await call(stage, label, payload);
    } catch (error) {
      const cause = error instanceof Error ? error.cause : null;
      if (!client.protocol || !(cause instanceof ModelOutputError) || !cause.correction || signal.aborted || remaining() < reserve + 1) throw error;
      let window: number | undefined;
      if (!sharedDeadline) {
        const stages = qualificationTiming.stages;
        let downstreamSeconds = qualificationTiming.localVerificationSeconds;
        if (reserve) downstreamSeconds += stages.devil.seconds;
        if (stage === "mastermind" && mode === "create") downstreamSeconds += stages.draft.seconds;
        if (mode === "recover" && reserve >= 2) downstreamSeconds += stages.repair.seconds;
        if (mode === "recover" && reserve >= 3) downstreamSeconds += stages.devil.seconds;
        window = Math.floor(deadlineMs - (performance.now() - started) - downstreamSeconds * 1000);
        const estimatedTokens = (cause.correction.estimatedTokens ?? 2048) + (client.thinkingBudgetFor?.(stage) ?? 0);
        if (window < 8_000 + Math.ceil(estimatedTokens * 1000 / 100)) {
          transition("correction", "The grouped correction could not fit while reserving time for required downstream stages.", referencedRevision(payload));
          throw error;
        }
      }
      const fields = cause.correction.issues.map(({ path }) => path.join(".")).join(", ");
      transition("correction", `Requested replacements for ${fields}. Other decisions are preserved.`, referencedRevision(payload));
      return call(stage, `${label} · repair fields`, payload, cause.correction, window);
    }
  }

  async function scopePlan(label: string, context: Record<string, unknown>, reserve: number) {
    let work = await callRepairable("mastermind", label, context, reserve);
    let problems = workOrderIssues(work);
    if (!client.protocol && problems.length && remaining() >= reserve + 1) {
      transition("correction", problems.join(" "), referencedRevision(context));
      if (problems.length === 1 && problems[0] === objectiveIssue) {
        const brief = context.brief ?? (context.event as Content | undefined)?.brief;
        const { objective } = await call("scope-objective", "Correct the work order objective", {
          mode, revision: referencedRevision(context), brief, priorities: work.priorities, immutableConstraints: work.immutableConstraints,
        });
        work = { ...work, objective };
      } else {
        work = await call("mastermind", "Replace unusable work order", { ...context, feedback: problems });
      }
      problems = workOrderIssues(work);
    }
    if (problems.length) throw new Error(problems.join(" "));
    return work;
  }

  function computeTools(plan: EventPlan, targets: string[], queries: NonNullable<WorkOrder["toolQueries"]> = []) {
    const started = performance.now();
    const instant = now();
    const schedule = analyseSchedule(plan, instant);
    const existing = new Set([...plan.costs, ...plan.resources, ...plan.activities, ...plan.tasks, ...plan.risks, ...plan.evidence,
      ...plan.brief.requirements, ...plan.costs.flatMap((cost) => cost.options)].map((row) => row.id));
    const roots = [...new Set([...targets, ...prioritizedChecks(checks).filter((issue) => issue.severity === "blocker").flatMap((issue) => issue.entityIds)])]
      .filter((id) => existing.has(id)).slice(0, 16);
    const steps = impactWalk(plan, roots, schedule.status === "ready" ? schedule.resourceOrder : []);
    const result = { schedule: schedule.status === "ready" ? {
      status: schedule.status, criticalPath: schedule.criticalPath, earliestFinish: schedule.earliestFinish, slots: schedule.slots,
      moves: schedule.moves, ordersExamined: schedule.ordersExamined,
    } : schedule, impact: { total: steps.length, steps: steps.slice(0, 40) },
      simulations: queries.map((query) => simulateDisruption(plan, query, instant)),
      referenceHints: explainReferenceFailures(plan, checks),
    };
    computations.set(plan.revision, result);
    entries.push({ type: "tools", revision: plan.revision, latencyMs: Math.round(performance.now() - started), result });
  }
  function checkpoint(plan: EventPlan, targets: string[] = [], queries?: WorkOrder["toolQueries"]) {
    audit = null;
    checks = plan.validation;
    entries.push({ type: "validation", revision: plan.revision, checks });
    emit({ type: "check", blockers: checks.filter((row) => row.severity === "blocker").length, warnings: checks.filter((row) => row.severity === "warning").length });
    computeTools(plan, targets, queries);
  }

  function improveDraftTiming(plan: EventPlan, work: WorkOrder) {
    const timing = computations.get(plan.revision)?.schedule;
    if (!client.protocol || timing?.status !== "ready" || !timing.moves.length) return plan;
    const scheduled = revision(moveActivities(plan, timing.moves), null, "live");
    const key = (issue: Issue) => `${issue.ruleId}:${[...issue.entityIds].sort().join(",")}`;
    const before = plan.validation.filter((issue) => issue.severity === "blocker");
    const after = scheduled.validation.filter((issue) => issue.severity === "blocker");
    const original = new Set(before.map(key));
    if (after.length >= before.length || after.some((issue) => !original.has(key(issue)))) return plan;
    transition("draft", `Resource and dependency scheduling moved ${timing.moves.length} activities before independent review.`, plan.revision, scheduled.revision);
    checkpoint(scheduled, work.affectedIds, work.toolQueries);
    return scheduled;
  }
  const hasBlockers = () => checks.some((issue) => issue.severity === "blocker") || Boolean(audit?.issues.some((issue) => issue.severity === "blocker"));

  function modelTools(revisionId: string) {
    const tools = computations.get(revisionId);
    if (!tools) return undefined;
    return {
      ...tools, impact: { ...tools.impact, steps: tools.impact.steps.slice(0, 12) },
      simulations: tools.simulations?.map((item) => ({
        ...item, affectedIds: item.affectedIds.slice(0, 12), moves: item.moves.slice(0, 10),
      })),
    };
  }

  function packet(plan: EventPlan) {
    const accessMinutes = Math.max(0, plan.brief.accessEnd - plan.brief.accessStart);
    return {
      revision: plan.revision, event: contentSchema.parse(plan), budgetFacts: budgetFacts(plan),
      checks: prioritizedChecks(plan.validation), planningTools: modelTools(plan.revision),
      authoritativeFacts: { budget: budgetValues(plan), resourceTimeUse: plan.resources.filter(({ exclusive }) => exclusive).map(({ id }) => {
        const activities = plan.activities.filter((row) => row.active && row.resourceIds.includes(id));
        return { resourceId: id, accessMinutes, allocatedActivityMinutes: activities.reduce((total, row) => total + Math.max(0, row.end - row.start), 0),
          activities: activities.map(({ id, start, end, required }) => ({ id, durationMinutes: end - start, required })) };
      }), activityPreparation: plan.activities.filter((row) => row.active).map(({ id }) => ({
        activity: id, tasks: preparationTasks(plan, id).map(({ id, due }) => ({ id, due })),
      })), guestCoverageWork: plan.brief.requirements.flatMap((rule) => {
        if (rule.kind !== "guest-coverage") return [];
        const cost = plan.costs.find(({ id }) => id === rule.targetId);
        return [{ requirement: rule.id, cost: rule.targetId, option: cost ? selectedOption(cost)?.id ?? null : null,
          activities: plan.activities.filter((row) => row.active && row.costId === rule.targetId).map(({ id }) => id) }];
      }) },
    };
  }

  function evaluateOptions(plan: EventPlan, recovery: Parameters<typeof searchOptions>[2] = {}) {
    signal.throwIfAborted();
    const begin = performance.now();
    const evaluated = searchOptions(plan, now(), recovery);
    const alternatives = evaluated.status === "candidate" ? evaluated.candidates.map(
      ({ strategies, headroom, changedCosts, cancelledActivities, movedActivities, changedTasks }) => ({
        strategies, headroom, changedCosts, cancelledActivities, movedActivities, changedTasks,
      })) : [];
    const { explored, validated, combinations, allowance, floor, status } = evaluated;
    entries.push({
      type: "recovery-search", revision: plan.revision, latencyMs: Math.round(performance.now() - begin),
      explored, validated, combinations, allowance, floor, status, alternatives,
      reason: evaluated.status === "candidate" ? null : evaluated.reason,
      selected: evaluated.status === "candidate" ? evaluated.strategy : null,
    });
    search = evaluated;
    return { evaluated, alternatives };
  }

  function choicesFor(plan: Content, supported: Extract<SearchResult, { status: "candidate" }>) {
    return plan.costs.flatMap((row) => row.selection === supported.choices[row.id] ? [] :
      [{ id: row.id, optionId: supported.choices[row.id] }]);
  }

  async function critique(label: string, plan: EventPlan, context: { work?: WorkOrder } & Record<string, unknown> = {}) {
    const ids = auditEntityIds(plan, context.work);
    const verdict = await callRepairable("devil", label, { ...packet(plan), ...context, allowedEntityIds: [...ids] }, context.disrupted === true ? 2 : 0);
    if (verdict.issues.some((issue) => issue.entityIds.some((id) => !ids.has(id)))) {
      throw new Error("The critic referenced unknown entities. The plan needs attention.");
    }
    return verdict;
  }

  async function repairPlan(label: string, payload: { checks: Issue[]; audit?: Audit } & Record<string, unknown>, requireCitations = false, window?: number) {
    const allowed = new Set([...payload.checks, ...(payload.audit?.issues ?? [])].map((issue) => issue.id));
    const request = { ...payload, planningAt: now(), allowedIssueIds: [...allowed] };
    const patch = window === undefined ? await callRepairable("repair", label, request, 1) : await call("repair", label, request, undefined, window);
    const cited = patch.addressedIssueIds;
    if (cited.length !== new Set(cited).size || cited.some((id) => !allowed.has(id)) ||
        (requireCitations && allowed.size > 0 && !cited.length)) {
      throw new Error("The correction did not cite distinct issues from the supplied review.");
    }
    return patch;
  }

  async function finish(plan: EventPlan) {
    signal.throwIfAborted();
    if (!audit || audit.verdict !== "pass" || hasBlockers()) return result("needs-attention", "Issues remain after review. Your accepted plan is safe.");
    plan.audit = { revision: plan.revision, hash: await candidateHash(plan), result: audit };
    signal.throwIfAborted();
    transition("candidate", "Final audit bound to the exact candidate. Ready for organizer review.", plan.parentRevision, plan.revision);
    return result("review", "The verified candidate is ready for review.", plan);
  }

  async function verifyCorrection(plan: EventPlan, label: string, work: WorkOrder, addressedIssues?: string[]) {
    if (client.protocol && checks.some((issue) => issue.severity === "blocker")) {
      return result("needs-attention", "The integrated correction failed deterministic verification.");
    }
    audit = await critique(label, plan, { work, addressedIssues });
    return await finish(plan);
  }

  try {
    if (request.mode === "create") {
      const creation = request;
      const conflicts = inputConflicts(creation.brief);
      if (conflicts.length) {
        transition("input", conflicts.join(" "));
        return result("blocked", conflicts.join(" "));
      }
      const context = creationInputs(creation);
      const { catalog } = context;
      if (client.protocol) {
        const fixedCosts = catalog.costs.filter((cost) => protectedCost(cost, now()));
        const fixed = totals({ brief: creation.brief, costs: fixedCosts });
        if (fixed.headroom < 0) {
          const message = `Protected costs already exceed the spending allowance by ${-fixed.headroom} ${creation.brief.currency} minor units.`;
          checks = [{ id: "protected-budget-floor", ruleId: "budget-headroom", kind: "budget", severity: "blocker",
            entityIds: fixedCosts.map(({ id }) => id).slice(0, 12), observed: message, required: "Enough budget for protected costs and reserve.",
            repair: "Adjust the organizer’s budget or obtain verified changes to commitments." }];
          transition("input", message);
          return result("blocked", message);
        }
      }
      const work = await scopePlan("Scope the plan", { mode, ...context }, 2);
      let timing: Draft["timing"];
      function scheduledRevision(content: Content, stage: "draft" | "correction", from: string) {
        if (!timing) return revision(content, null, "live");
        signal.throwIfAborted();
        const computed = scheduleDraft(content, timing, now());
        const candidate = revision(applyEnteredFollowups(computed.content), null, "live");
        if (computed.failure) candidate.validation.push({
          id: "draft-schedule-inconclusive", ruleId: "draft-schedule-inconclusive", kind: "schedule", severity: "blocker",
          entityIds: computed.failure.affectedIds.slice(0, 12), observed: computed.failure.reason,
          required: "A feasible schedule for the proposed work.",
          repair: "Revise the affected durations, dependencies or permitted resources while retaining the organizer’s requirements.",
        });
        const detail = computed.failure ? computed.failure.reason :
          `Computed activity timing and resource allocation across ${computed.assignments} assignment(s). Set ${computed.deadlines} deadlines relative to the scheduled work.`;
        transition(stage, detail, from, candidate.revision);
        return candidate;
      }
      function correctDraft(plan: EventPlan, patch: Patch, evaluated?: Extract<SearchResult, { status: "candidate" }>, provisionalTiming = false) {
        const changed = applyPatch(plan, plan.revision, patch, now(), evaluated, { provisionalTiming });
        if (timing) {
          const explicitDue = new Set(patch.operations.flatMap((op) => op.op === "put-task" &&
            plan.tasks.find((row) => row.id === op.task.id)?.due !== op.task.due ? [op.task.id] : []));
          const explicitResources = new Set(patch.operations.flatMap((op) => op.op === "put-activity" &&
            JSON.stringify(plan.activities.find((row) => row.id === op.activity.id)?.resourceIds) !== JSON.stringify(op.activity.resourceIds) ?
              [op.activity.id] : []));
          const resourceHints = patch.timing?.resources ?? [];
          const relativeDeadlines = patch.timing?.deadlines ?? [];
          const durationHints = patch.timing?.durations ?? [];
          const changedDurations = new Set(patch.operations.flatMap((op) => {
            if (op.op !== "put-activity") return [];
            const before = plan.activities.find(({ id }) => id === op.activity.id);
            return before && before.end - before.start !== op.activity.end - op.activity.start ? [before.id] : [];
          }));
          timing = {
            resources: [...timing.resources.filter(({ id }) => !explicitResources.has(id) && !resourceHints.some((row) => row.id === id)), ...resourceHints],
            deadlines: [...timing.deadlines.filter(({ id }) => !explicitDue.has(id) && !relativeDeadlines.some((row) => row.id === id)), ...relativeDeadlines],
            durations: [...(timing.durations ?? []).filter(({ id }) => !changedDurations.has(id) && !durationHints.some((row) => row.id === id)), ...durationHints],
          };
        }
        return scheduledRevision(changed, "correction", plan.revision);
      }
      async function build(label: string, feedback?: { issue: string; cited: Issue[]; planningTools?: ReturnType<typeof modelTools> }) {
        const draftRevision = crypto.randomUUID();
        const draft = await callRepairable("draft", label, { baseRevision: draftRevision, ...context, work, feedback }, 1);
        if (draft.baseRevision !== draftRevision) throw new Error("The draft did not match its assigned revision.");
        timing = client.protocol ? draft.timing : undefined;
        const content = materialize(creation, draft, Boolean(client.protocol) && !timing);
        const materialized = scheduledRevision(content, feedback ? "correction" : "draft", draftRevision);
        if (!timing) transition(feedback ? "correction" : "draft", "Draft materialized with the original brief and scoped catalog.", draftRevision, materialized.revision);
        checkpoint(materialized, work.affectedIds, work.toolQueries);
        return timing ? materialized : improveDraftTiming(materialized, work);
      }
      let plan;
      try {
        plan = await build("Build the integrated plan");
      } catch (error) {
        if (signal.aborted || remaining() < 2 || !(error instanceof Error) ||
            error.message !== "The draft introduced estimates into a supplied catalog.") throw error;
        transition("correction", error.message);
        plan = await build("Regenerate the catalog-backed draft", { issue: error.message, cited: [] });
      }

      const scheduleFailure = timing && checks.find(({ ruleId }) => ruleId === "draft-schedule-inconclusive");
      if (timing && scheduleFailure) {
        const { stages, localVerificationSeconds } = qualificationTiming;
        const reserveMs = sharedDeadline ? 0 : (stages.devil.seconds + localVerificationSeconds) * 1000;
        const window = Math.floor(deadlineMs - (performance.now() - started) - reserveMs);
        if (remaining() < 2 || window < (sharedDeadline ? 1 : stages.repair.seconds * 1000)) {
          return result("needs-attention", "The proposed schedule is infeasible and there is insufficient time or attempts for a correction and independent audit.");
        }
        const editable = new Set(provisionalTimingActivityIds(plan));
        if (!editable.size) return result("needs-attention", "The proposed schedule could not fit, and all activities have supplied booking times.");
        const facts = draftFeasibility(plan, timing, editable);
        const draft = packet(plan);
        transition("correction", "Requested one timing correction using the calculated resource and dependency constraints.", plan.revision);
        const patch = await repairPlan("Correct draft feasibility", {
          baseRevision: plan.revision, ...draft, checks: [scheduleFailure, ...draft.checks.filter(({ id }) => id !== scheduleFailure.id)].slice(0, 20),
          work, constructiveTiming: true, draftFeasibility: facts,
        }, true, window);
        if (!patch.operations.length || !patch.addressedIssueIds.includes(scheduleFailure.id)) {
          return result("needs-attention", "The proposed correction did not address the recorded scheduling failure.");
        }
        assertDraftFlexibility(plan, timing, patch);
        const corrected = correctDraft(plan, patch, undefined, true);
        actions.push(...patch.operations.map((op) => op.reason));
        checkpoint(corrected, work.affectedIds, work.toolQueries);
        return await verifyCorrection(corrected, "Audit the corrected plan", work, patch.addressedIssueIds);
      }

      audit = await critique("Audit the draft", plan, { work });
      if (audit.verdict === "pass" && !hasBlockers()) return await finish(plan);
      if (remaining() >= 2 && !catalog.costs.length && checks.some((issue) => issue.ruleId === "budget-headroom")) {
        if (client.protocol) {
          const patch = await repairPlan("Correct provisional allocations and cited issues", {
            baseRevision: plan.revision, work, ...packet(plan), audit, allowAllocationChanges: true, constructiveTiming: Boolean(timing),
          }, true);
          if (!patch.operations.length) return result("needs-attention", "The correction did not address the cited issues.");
          const previous = plan.revision;
          plan = correctDraft(plan, patch);
          transition("correction", "Applied targeted estimate and plan corrections. A fresh audit follows.", previous, plan.revision);
          actions.push(...patch.operations.map((row) => row.reason));
          checkpoint(plan, work.affectedIds, work.toolQueries);
          return await verifyCorrection(plan, "Audit the corrected plan", work, patch.addressedIssueIds);
        }
        const issues = prioritizedChecks([...checks.filter((issue) => issue.severity === "blocker"), ...audit.issues]);
        const briefWide = "Regenerate provisional allocations within the exact supplied allowance. Keep the original brief, discard no mandatory program, and correct the cited schedule and checklist errors.";
        transition("correction", briefWide, plan.revision);
        plan = await build("Correct the provisional plan", { issue: briefWide, cited: issues, planningTools: modelTools(plan.revision) });
        return await verifyCorrection(plan, "Audit the corrected plan", work);
      }
      if (remaining() >= 2 && catalog.costs.length > 0 && checks.some((issue) => issue.ruleId === "budget-headroom")) {
        const { evaluated, alternatives } = evaluateOptions(plan);
        if (evaluated.status === "candidate") {
          const requiredSelections = choicesFor(plan, evaluated);
          const patch = await repairPlan("Use verified catalog alternatives", {
            baseRevision: plan.revision, work, ...packet(plan), audit, requiredSelections, affectedIds: evaluated.affectedIds,
            tradeoffs: alternatives, scheduleMoves: evaluated.scheduleMoves,
          });
          const corrected = correctDraft(plan, patch, evaluated);
          transition("correction", "Applied verified uncommitted catalog changes to the initial draft. A fresh audit follows.", plan.revision, corrected.revision);
          actions.push(...patch.operations.map((op) => op.reason));
          checkpoint(corrected, evaluated.changedCosts, work.toolQueries);
          return await verifyCorrection(corrected, "Audit the corrected catalog plan", work, patch.addressedIssueIds);
        }
      }
      if (audit.verdict === "blocked" || remaining() < 2) return result("needs-attention", "The draft has unresolved requirements. Review the checks before generating again.");
      const patch = await repairPlan("Correct cited issues", { baseRevision: plan.revision, work, ...packet(plan), audit, constructiveTiming: Boolean(timing) }, true);
      if (!patch.operations.length) {
        return result("needs-attention", "The correction did not address the cited issues.");
      }
      const flawedRevision = plan.revision;
      plan = correctDraft(plan, patch);
      transition("correction", "Targeted correction applied to a new draft; validation and re-audit follow.", flawedRevision, plan.revision);
      actions.push(...patch.operations.map((op) => op.reason));
      checkpoint(plan, work.affectedIds, work.toolQueries);
      return await verifyCorrection(plan, "Audit the corrected plan", work, patch.addressedIssueIds);
    }

    if (mode === "audit") {
      const plan = revision(request.plan, request.plan, "live");
      transition("draft", "Saved plan copied into a new audit candidate.", request.plan.revision, plan.revision);
      checkpoint(plan);
      audit = await critique("Audit this revision", plan);
      return await finish(plan);
    }

    const guests = request.guests ?? request.plan.brief.guests;
    const guestsChanged = guests !== request.plan.brief.guests;
    const disrupted = revision(changeEventInputs(request.plan, request.budget, guests), parent, "live");
    const guestTargets = guestsChanged ? disrupted.activities.filter((row) => row.active && row.coversGuests).map((row) => row.id) : [];
    transition("disruption", guestsChanged
      ? `Accepted revision copied for ${request.plan.brief.guests} → ${guests} guests and the requested budget. Known inclusive occupancy retains the original staff count.`
      : "Accepted revision copied with the requested budget.", parent?.revision ?? null, disrupted.revision);
    const { evaluated: supported, alternatives: tradeoffs } = evaluateOptions(disrupted, {
      strategy: request.strategy, previousGuests: request.plan.brief.guests,
    });
    checkpoint(disrupted, [...guestTargets, ...(supported.status === "candidate" ? supported.changedCosts : supported.affectedIds ?? [])]);
    if (supported.status !== "candidate") return result(supported.status === "unknown" ? "needs-attention" : "blocked", supported.reason);
    if (request.expectedOptionSet !== undefined && request.expectedOptionSet !== supported.optionSet) {
      return result("needs-attention", "The selected option set changed after comparison. Reopen recovery and compare the current alternatives.");
    }
    const requiredSelections = choicesFor(disrupted, supported);
    const scope = {
      affectedIds: supported.affectedIds, requiredSelections, spend: supported.spend,
      combinations: supported.combinations, recoveryStrategy: supported.strategy, guestsBefore: request.plan.brief.guests, guestsAfter: guests,
      tradeoffs, scheduleMoves: supported.scheduleMoves,
      projectedBudget: { knownSpend: supported.spend, headroomAtKnownSpend: supported.headroom },
    };
    const work = await scopePlan(guestsChanged ? "Scope the guest-count change" : "Scope the budget change", {
      mode, originalBudget: request.plan.brief.budget, ...packet(disrupted), scope,
    }, 3);
    if (work.toolQueries?.length) computeTools(disrupted, [...guestTargets, ...supported.changedCosts], work.toolQueries);
    audit = await critique("Audit the disruption", disrupted, { work, scope, disrupted: true });
    if (remaining() < 2) return result("needs-attention", "There is no capacity for both a repair and its final audit.");
    const repairPayload = { correctionFeedback: "", rejectedPatchChecks: [] as Issue[], baseRevision: disrupted.revision, ...packet(disrupted), work, audit, ...scope };
    let patch;
    let plan;
    for (let round = 0; round < 2; round += 1) {
      try {
        patch = await repairPlan("Create the scoped recovery", repairPayload);
        const revised = revision(applyPatch(disrupted, disrupted.revision, patch, now(), supported), parent, "live");
        const blockers = revised.validation.filter((issue) => issue.severity === "blocker");
        if (blockers.length) {
          transition("correction", "Deterministic checks rejected the proposed recovery.", disrupted.revision, revised.revision);
          entries.push({ type: "validation", revision: revised.revision, checks: revised.validation });
          emit({ type: "check", blockers: blockers.length, warnings: revised.validation.length - blockers.length });
          repairPayload.rejectedPatchChecks = prioritizedChecks(blockers);
          if (round > 0 || remaining() < 2) {
            checks = revised.validation;
            return result("needs-attention", "The repair failed the deterministic checks.");
          }
          throw new Error("Resolve the recorded blockers in rejectedPatchChecks while preserving the same verified selections.");
        }
        plan = revised;
        break;
      } catch (error) {
        if (round || remaining() < 2 || signal.aborted) throw error;
        repairPayload.correctionFeedback = error instanceof Error ? error.message.slice(0, 300) : "Return only the verified required selections.";
        actions.push("Retried the scoped repair within the five-attempt cap.");
        transition("correction", `Previous repair rejected. ${repairPayload.correctionFeedback}`, disrupted.revision);
      }
    }
    if (!patch || !plan) return result("needs-attention", "No valid targeted patch was returned.");
    transition("correction", "Verified option effects applied to a new candidate; validation and re-audit follow.", disrupted.revision, plan.revision);
    actions.push(...patch.operations.map((op) => op.reason));
    checkpoint(plan, [...guestTargets, ...supported.changedCosts], work.toolQueries);
    audit = await critique("Verify the repaired revision", plan, { work, scope, addressedIssues: patch.addressedIssueIds });
    return await finish(plan);
  } catch (error) {
    if (options.signal.aborted) return result("cancelled", "Run cancelled. Your saved revision is safe.");
    if (deadline.aborted) return result("needs-attention", "The operation deadline was reached. Your saved revision is safe.");
    const message = error instanceof Error && !(error instanceof z.ZodError) ? error.message : "The plan failed its output contract.";
    return result("needs-attention", message.slice(0, 400));
  }
}
