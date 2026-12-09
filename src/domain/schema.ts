import { z } from "zod";

export const MAX_MONEY = 1_000_000_000_000;
export const MAX_TASKS = 100;
export const id = z.string().min(1).max(48).regex(/^[a-z][a-z0-9-]{0,47}$/);
export const text = z.string().trim().min(1).max(400);
export const title = text.max(110);
export const scopeDecisionText = z.string().trim().min(1);
export const minute = z.number().int().min(0).max(1440);
export const due = z.number().int().min(-525_600).max(1440);
export const activityDuration = minute.min(1);
export const activityDurationRange = z.strictObject({ min: activityDuration, max: activityDuration });
export const preparationLead = z.number().int().min(0).max(525_600);
export const deadlineKindSchema = z.enum(["prepare", "execute", "complete"]);
export const amount = z.number().int().min(0).max(MAX_MONEY);
const guests = z.number().int().min(1).max(100_000);
const isoDate = z.iso.date();
const isoTime = z.iso.datetime();
export const roles = ["Mastermind", "Workhorse", "Devil’s Advocate"] as const;
export const recoveryStrategies = ["preserve-program", "preserve-commitments", "maximize-headroom"] as const;

export const requirement = z.discriminatedUnion("kind", [
  z.object({ id, kind: z.literal("keep-cost"), targetId: id }),
  z.object({ id, kind: z.literal("keep-activity"), targetId: id }),
  z.object({ id, kind: z.literal("start-by"), targetId: id, minute }),
  z.object({ id, kind: z.literal("start-after"), targetId: id, minute }),
  z.object({ id, kind: z.literal("guest-coverage"), targetId: id }),
]);

export const briefSchema = z.object({
  type: title, date: isoDate, budget: amount, guests,
  currency: z.enum(["USD", "INR", "EUR", "GBP", "CAD", "AUD"]),
  timezone: z.string().min(1).max(80).refine((value) => {
    try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return true; }
    catch { return false; }
  }, "Enter an IANA timezone, such as America/New_York"),
  reserveBps: z.number().int().min(0).max(9999),
  accessStart: minute, accessEnd: minute,
  notes: z.string().trim().max(1250),
  requirements: z.array(requirement).max(24),
});

export const evidenceSchema = z.object({
  id,
  kind: z.enum(["estimate", "entered", "quote", "contract", "sample"]),
  source: title,
  detail: text,
});
export const resourceSchema = z.object({
  id, label: title, exclusive: z.boolean(),
  capacity: z.object({ count: guests, scope: z.enum(["guests-only", "all-persons"]), evidenceId: id }).nullable(),
});
export const optionSchema = z.object({
  id, label: title, evidenceId: id,
  quantity: z.number().int().min(1).max(100_000),
  allInUnitPrice: amount,
  additionalFees: amount.nullable(),
  guestsCovered: guests.nullable(),
  timing: z.array(z.object({ activityId: id, start: minute, end: minute })).max(8),
  followup: z.object({ owner: title, due, criterion: text }).nullable(),
});
export const costSchema = z.object({
  id, label: title,
  commitment: z.enum(["uncommitted", "confirmed", "locked"]),
  paid: amount,
  optional: z.boolean(),
  changeBy: isoTime.nullable(),
  selection: id.nullable(),
  options: z.array(optionSchema).min(1).max(6),
});
export const activitySchema = z.object({
  id, label: title, start: minute, end: minute,
  kind: z.enum(["setup", "program", "teardown"]),
  resourceIds: z.array(id).min(1).max(8),
  after: z.array(z.object({ id, buffer: minute })).max(10),
  costId: id.nullable(),
  coversGuests: z.boolean(),
  people: guests.nullable(),
  required: z.boolean(),
  active: z.boolean(),
});
export const taskSchema = z.object({
  id, label: title, owner: title, due, criterion: text,
  linkedIds: z.array(id).max(8),
  referenceIds: z.array(id).min(1).max(8).optional(),
  deadlineKind: deadlineKindSchema.optional(),
  status: z.enum(["open", "done", "superseded"]),
});
export const riskSchema = z.object({ id, label: title, response: text, owner: title, linkedIds: z.array(id).max(8), referenceIds: z.array(id).min(1).max(8).optional() });

export const catalogSchema = z.object({
  evidence: z.array(evidenceSchema).max(100),
  resources: z.array(resourceSchema).max(16),
  costs: z.array(costSchema).max(24),
});
export const contentSchema = catalogSchema.extend({
  brief: briefSchema,
  assumptions: z.array(text).max(12),
  activities: z.array(activitySchema).max(32),
  tasks: z.array(taskSchema).max(MAX_TASKS),
  risks: z.array(riskSchema).max(16),
});
export const issueSchema = z.object({
  id,
  kind: z.enum(["input", "budget", "schedule", "checklist", "evidence", "constraint", "practical"]),
  severity: z.enum(["blocker", "warning"]),
  entityIds: z.array(id).max(12),
  ruleId: id,
  observed: text,
  required: text,
  repair: text,
});
export const auditSchema = z.object({
  verdict: z.enum(["pass", "revise", "blocked"]),
  issues: z.array(issueSchema).max(14),
  unresolvedAssumptions: z.array(text).max(10),
});
export const disruptionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("budget"), budget: amount }),
  z.object({ kind: z.literal("guest-count"), guests }),
  z.object({ kind: z.literal("activity-delay"), activityId: id, minutes: z.number().int().min(1).max(720) }),
  z.object({ kind: z.literal("resource-unavailable"), resourceId: id }),
]);
export const workOrderSchema = z.object({
  objective: text,
  priorities: z.array(scopeDecisionText).min(1).max(6),
  immutableConstraints: z.array(text).min(1).max(12),
  affectedIds: z.array(id).max(42),
  packages: z.array(z.object({ area: z.enum(["schedule", "budget", "checklist"]), assignment: scopeDecisionText })).length(3),
  acceptanceChecks: z.array(scopeDecisionText).min(3).max(9),
  toolQueries: z.array(disruptionSchema).max(2).optional(),
});
export const workOrderObjectiveSchema = z.strictObject({ objective: z.string().min(1).max(160) });
export const resourceChoicesSchema = z.array(activitySchema.shape.resourceIds).min(1).max(4);
const planningTimingSchema = z.object({
  resources: z.array(z.object({ id, choices: resourceChoicesSchema })).max(32),
  deadlines: z.array(z.object({ id, leadMinutes: preparationLead })).max(32),
  durations: z.array(activityDurationRange.extend({ id }).refine(({ min, max }) => min <= max, "The minimum duration cannot exceed the maximum.")).max(32).optional(),
});
export const draftSchema = z.object({
  baseRevision: z.string().min(1).max(80),
  assumptions: contentSchema.shape.assumptions,
  estimates: z.array(z.object({
    id, label: title, optional: z.boolean(), quantity: optionSchema.shape.quantity,
    allInUnitPrice: amount, guestsCovered: guests.nullable(), rationale: text,
  })).max(12),
  activities: contentSchema.shape.activities,
  tasks: contentSchema.shape.tasks.max(32),
  risks: contentSchema.shape.risks,
  timing: planningTimingSchema.optional(),
});
export const operationSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("select"), id, optionId: id.nullable(), reason: text }),
  z.strictObject({ op: z.literal("put-activity"), activity: activitySchema, reason: text }),
  z.strictObject({ op: z.literal("put-task"), task: taskSchema, reason: text }),
  z.strictObject({ op: z.literal("supersede-task"), id, reason: text }),
  z.strictObject({ op: z.literal("set-allocation"), id, amount, reason: text }),
  z.strictObject({ op: z.literal("put-risk"), risk: riskSchema, reason: text }),
]);
export const patchSchema = z.strictObject({
  baseRevision: z.string().min(1).max(80),
  addressedIssueIds: z.array(id).max(30),
  operations: z.array(operationSchema).max(35),
  timing: planningTimingSchema.optional(),
});
export const outputArtifactSchema = z.discriminatedUnion("contract", [
  z.object({ contract: z.literal("WorkOrder"), value: workOrderSchema }),
  z.object({ contract: z.literal("WorkOrderObjective"), value: workOrderObjectiveSchema }),
  z.object({ contract: z.literal("PlanDraft"), value: draftSchema }),
  z.object({ contract: z.literal("PlanPatch"), value: patchSchema }),
  z.object({ contract: z.literal("Audit"), value: auditSchema }),
]);
export const planToolsSchema = z.object({
  schedule: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("ready"), criticalPath: z.array(id).max(32), earliestFinish: minute, ordersExamined: z.number().int().nonnegative(),
      slots: z.array(z.object({ id, earliest: minute, latest: minute, slack: minute })).max(32),
      moves: z.array(z.object({ id, start: minute, end: minute })).max(32),
    }),
    z.object({ status: z.literal("inconclusive"), reason: text, affectedIds: z.array(id).max(32), ordersExamined: z.number().int().nonnegative() }),
  ]),
  impact: z.object({
    total: z.number().int().nonnegative(),
    steps: z.array(z.object({
      id, from: id.nullable(), distance: z.number().int().nonnegative(),
      cause: z.enum(["cost", "price source", "catalog option", "option timing", "capacity source", "resource",
        "predecessor", "resource sequence", "preparation", "execution", "completion", "mitigation", "requirement"]).nullable(),
    })).max(40),
  }),
  simulations: z.array(z.object({
    scenario: disruptionSchema,
    status: z.enum(["feasible", "blocked", "unknown"]),
    detail: text,
    affectedIds: z.array(id).max(64),
    moves: z.array(z.object({ id, start: minute, end: minute })).max(32),
    alternatives: z.array(z.object({
      strategies: z.array(z.enum(recoveryStrategies)).max(3), spend: amount, headroom: amount,
      cancelledActivities: z.array(id).max(32),
    })).max(3),
    blockerIds: z.array(id).max(32),
  })).max(2).optional(),
  referenceHints: z.array(z.object({ issueId: id, from: id, target: id, replacements: z.array(id).max(10), detail: text })).max(12).optional(),
});
export const traceEntrySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("artifact"), attempt: z.number().int().min(1).max(5), revision: z.uuid().nullable(), output: outputArtifactSchema }),
  z.object({ type: z.literal("attempt-error"), attempt: z.number().int().min(1).max(5) }),
  z.object({ type: z.literal("validation"), revision: z.uuid(), checks: z.array(issueSchema).max(350) }),
  z.object({ type: z.literal("tools"), revision: z.uuid(), latencyMs: z.number().int().nonnegative(), result: planToolsSchema }),
  z.object({
    type: z.literal("recovery-search"), revision: z.uuid(), latencyMs: z.number().int().nonnegative(),
    status: z.enum(["candidate", "known-floor", "no-solution", "unknown"]),
    explored: z.number().int().nonnegative(), validated: z.number().int().nonnegative(), combinations: z.number().int().nonnegative(),
    allowance: amount, floor: z.number().int().nonnegative(), reason: text.nullable(), selected: z.enum(recoveryStrategies).nullable(),
    alternatives: z.array(z.object({
      strategies: z.array(z.enum(recoveryStrategies)).min(1).max(3),
      headroom: amount, changedCosts: z.array(id).max(24), cancelledActivities: z.array(id).max(32),
      movedActivities: z.array(id).max(32), changedTasks: z.array(id).max(MAX_TASKS),
    })).max(3),
  }),
  z.object({
    type: z.literal("transition"),
    stage: z.enum(["input", "option-search", "draft", "disruption", "correction", "candidate", "stopped"]),
    from: z.uuid().nullable(), to: z.uuid().nullable(), detail: text,
  }),
]);

export const streamMetricsSchema = z.object({
  chunks: z.number().int().nonnegative(), firstVisibleMs: z.number().int().nonnegative().nullable(),
  outputBytes: z.number().int().nonnegative(), nonWhitespaceChars: z.number().int().nonnegative(), longestWhitespaceRun: z.number().int().nonnegative(),
  firstTokenMs: z.number().int().nonnegative().nullable().optional(),
  firstReasoningMs: z.number().int().nonnegative().nullable().optional(),
  lastTokenMs: z.number().int().nonnegative().nullable().optional(),
  reasoningChars: z.number().int().nonnegative().optional(),
  visibleBytesPerSecond: z.number().int().nonnegative().nullable().optional(),
  observedTokensPerSecond: z.number().int().nonnegative().nullable().optional(),
});
export type StreamMetrics = z.infer<typeof streamMetricsSchema>;

export const attemptSchema = z.object({
  stage: title, role: z.enum(roles), attempt: z.number().int().min(1).max(5),
  status: z.enum(["success", "error"]), latencyMs: z.number().int().min(0),
  model: title, responseId: z.string().max(140).nullable(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  thinkingTokens: z.number().int().nonnegative().nullable(),
  finding: text,
  requestedEffort: z.enum(["none", "low", "medium", "high", "xhigh"]).optional(),
  requestedThinkingTokens: z.number().int().min(0).max(32768).optional(),
  requestedCompletionTokens: z.number().int().min(1).max(32768).optional(),
  stream: streamMetricsSchema.optional(),
});
export const runSchema = z.object({
  id: z.uuid(), mode: z.enum(["create", "recover", "audit"]), startedAt: isoTime,
  status: z.enum(["review", "needs-attention", "blocked", "cancelled"]),
  latencyMs: z.number().int().min(0), attempts: z.array(attemptSchema).max(5),
  actions: z.array(text).max(40),
});
export const runTraceSchema = z.object({
  runId: z.uuid(), eventName: title, currency: briefSchema.shape.currency.optional(), source: z.enum(["inference", "fixture"]),
  baseRevision: z.uuid().nullable(), candidateRevision: z.uuid().nullable(), imported: z.literal(true).optional(),
  protocol: z.literal("decisions-v2").optional(),
  entries: z.array(traceEntrySchema).max(32),
});
export const planSchema = contentSchema.extend({
  schemaVersion: z.literal(1),
  revision: z.uuid(),
  parentRevision: z.uuid().nullable(),
  createdAt: isoTime,
  source: z.enum(["sample", "replay", "live", "edited"]),
  origin: z.enum(["sample", "custom"]),
  validation: z.array(issueSchema).max(350),
  audit: z.object({ revision: z.uuid(), hash: z.string().length(64), result: auditSchema }).nullable(),
  runs: z.array(runSchema).max(20),
});
export const runRequestSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("create"), brief: briefSchema, catalog: catalogSchema }),
  z.object({
    mode: z.literal("recover"), plan: planSchema, budget: amount, guests: guests.optional(),
    strategy: z.enum(recoveryStrategies).optional(), expectedOptionSet: z.string().max(5000).optional(),
  }),
  z.object({ mode: z.literal("audit"), plan: planSchema }),
]);

export type Brief = z.infer<typeof briefSchema>;
export type Catalog = z.infer<typeof catalogSchema>;
export type Content = z.infer<typeof contentSchema>;
export type EventPlan = z.infer<typeof planSchema>;
export type Activity = z.infer<typeof activitySchema>;
export type Task = z.infer<typeof taskSchema>;
export type Cost = z.infer<typeof costSchema>;
export type Option = z.infer<typeof optionSchema>;
export type Issue = z.infer<typeof issueSchema>;
export type Audit = z.infer<typeof auditSchema>;
export type WorkOrder = z.infer<typeof workOrderSchema>;
export type Draft = z.infer<typeof draftSchema>;
export type Patch = z.infer<typeof patchSchema>;
export type Operation = z.infer<typeof operationSchema>;
export type Attempt = z.infer<typeof attemptSchema>;
export type Run = z.infer<typeof runSchema>;
export type RunTrace = z.infer<typeof runTraceSchema>;
export type TraceEntry = z.infer<typeof traceEntrySchema>;
export type OutputArtifact = z.infer<typeof outputArtifactSchema>;
export type RunRequest = z.infer<typeof runRequestSchema>;
export type RecoveryStrategy = typeof recoveryStrategies[number];
export type Disruption = z.infer<typeof disruptionSchema>;
export type Simulation = NonNullable<z.infer<typeof planToolsSchema>["simulations"]>[number];
