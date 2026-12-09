import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import {
  activityDuration, activityDurationRange, activitySchema, amount, auditSchema, briefSchema, catalogSchema, contentSchema, deadlineKindSchema, disruptionSchema,
  draftSchema, id, issueSchema, minute, preparationLead, resourceChoicesSchema, riskSchema, scopeDecisionText, taskSchema, text, title,
  workOrderObjectiveSchema, type Catalog, type Content,
} from "../domain/schema";
import { protectedCost, selectedOption, totals } from "../domain/money";
import { budgetClaimConflicts, budgetMetrics, budgetValues } from "../domain/plan-facts";
import { preparationTasks, requiredStartWindows } from "../domain/validate";
import { provisionalTimingActivityIds } from "../domain/recovery";

const slot = z.number().int().min(1).max(32);
const concrete = (value: string) => !/^(placeholder|tbd|todo|work\s*order|do work|lorem ipsum)[.!]?$/i.test(value) &&
  !/\[\s*(?:tbd|todo|placeholder|insert [^\]]+)\s*\]/i.test(value);
const note = text.refine(concrete, "Supply a concrete planning decision.");
const scopeDecision = scopeDecisionText.refine(value =>
  /[\p{L}\p{N}]/u.test(value) && concrete(value),
  "Name a concrete event decision in words.",
);
const displayLabel = z.string().trim().min(1).max(260);
function compactLabel(label: string) {
  if (label.length <= 110) return label;
  let end = "";
  for (const char of label) {
    if (end.length + char.length > 109) break;
    end += char;
  }
  const separator = end.lastIndexOf(" ");
  return `${separator > 85 ? end.slice(0, separator) : end}…`;
}
const scope = z.strictObject({
  schedule: scopeDecision, budget: scopeDecision, checklist: scopeDecision,
  priorities: z.array(scopeDecision).min(1).max(6),
  reviewChecks: z.array(scopeDecision).min(3).max(9),
  toolQueries: z.array(disruptionSchema).max(2).optional(),
});
const scopedDecision = z.strictObject({ decision: scopeDecision, check: scopeDecision });
const maximumScope = z.strictObject({
  schedule: scopedDecision,
  budget: scopedDecision,
  checklist: scopedDecision,
  tradeoff: scopeDecision,
  toolQueries: scope.shape.toolQueries,
});
const link = z.string().min(1).max(64);
const proposal = z.strictObject({
  assumptions: z.array(note).max(12),
  activities: z.array(z.strictObject({
    target: id.optional(), label: displayLabel, kind: activitySchema.shape.kind, start: minute.optional(), end: minute.optional(),
    duration: activityDuration.optional(), durationRange: activityDurationRange.optional(), preferredStart: minute.optional(),
    resources: activitySchema.shape.resourceIds.optional(), resourceChoices: resourceChoicesSchema.optional(),
    after: z.array(z.strictObject({ slot, buffer: minute })).max(10).optional(),
    cost: link.optional(), coversGuests: z.boolean(), optional: z.boolean().optional(),
  })).min(1).max(32),
  tasks: z.array(z.strictObject({ label: displayLabel, owner: title, due: taskSchema.shape.due.optional(), leadMinutes: preparationLead.optional(),
    deadlineKind: deadlineKindSchema, criterion: note,
    links: z.array(link).max(8), references: z.array(link).max(8).optional() })).max(32),
  risks: z.array(z.strictObject({ label: displayLabel, owner: title, response: note,
    links: z.array(link).max(8), references: z.array(link).max(8).optional() })).max(16),
  allocations: z.array(z.strictObject({
    target: id.optional(), label: displayLabel, amount, rationale: note, optional: z.boolean().optional(),
    guestsCovered: draftSchema.shape.estimates.element.shape.guestsCovered.optional(),
  })).min(1).max(12),
});
const factualBasis = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("preparation-missing"), activity: id }),
  z.strictObject({ kind: z.literal("outside-access"), activity: id }),
  z.strictObject({ kind: z.literal("exclusive-overlap"), resource: id, first: id, second: id }),
  z.strictObject({ kind: z.literal("cost-unscheduled"), cost: id }),
  z.strictObject({ kind: z.literal("budget-value"), metric: z.enum(budgetMetrics), amount: z.number().int().min(-24_000_000_000_000).max(24_000_000_000_000) }),
]);
const critic = z.strictObject({
  verdict: auditSchema.shape.verdict,
  findings: z.array(z.strictObject({
    kind: issueSchema.shape.kind, severity: issueSchema.shape.severity, entities: issueSchema.shape.entityIds,
    observed: note, required: note, repair: note, basis: factualBasis.optional(),
  })).max(14),
  uncertainties: z.array(note).max(10).optional(),
});
const localReference = z.string().regex(/^local:[a-z][a-z0-9-]{0,47}$/);
const existingId = (ids: string[]) => z.enum([...new Set(ids)]);
const entityReference = (ids: string[]) => ids.length ? z.union([existingId(ids), localReference]) : localReference;
export type PlanningStage = "mastermind" | "scope-objective" | "draft" | "repair" | "devil";
export type FieldIssue = { path: (string | number)[]; code: string; message: string; repairFields?: string[] };
export type FieldCorrection = { partial: Record<string, unknown>; issues: FieldIssue[]; estimatedTokens?: number };
export const planProtocol = "decisions-v2";

export function draftBindings(brief: Content["brief"], catalog: Catalog) {
  const activities = [...new Set([
    ...brief.requirements.filter((rule) => rule.kind === "keep-activity" || rule.kind === "start-by" || rule.kind === "start-after").map((rule) => rule.targetId),
    ...catalog.costs.flatMap((cost) => cost.options.flatMap((option) => option.timing.map((timing) => timing.activityId))),
  ])];
  const costs = [...new Set(brief.requirements.filter((rule) => rule.kind === "keep-cost" || rule.kind === "guest-coverage").map((rule) => rule.targetId))];
  return { activities, costs };
}

function asObject(payload: unknown): Record<string, unknown> {
  return payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
}

function draftReferenceSets(brief: Content["brief"], catalog: Catalog) {
  const slots = (kind: string, count: number) => Array.from({ length: count }, (_, index) => `${kind}:${index + 1}`);
  const resources = catalog.resources.map(({ id }) => id);
  const costs = catalog.costs.length ? catalog.costs.filter((cost) => selectedOption(cost)).map(({ id }) => `cost:${id}`) : slots("allocation", 12);
  const taskLinks = [...slots("activity", 32), ...costs, ...resources.map((id) => `resource:${id}`)];
  const riskLinks = [...taskLinks, ...slots("task", 32)];
  const supporting = [...catalog.evidence.map(({ id }) => `evidence:${id}`), ...brief.requirements.map(({ id }) => `requirement:${id}`),
    ...catalog.costs.flatMap((cost) => cost.options.map(({ id }) => `option:${id}`))];
  return { resources, costs, taskLinks, riskLinks, supporting, pins: draftBindings(brief, catalog) };
}

function referenceList(values: string[]) {
  return values.length ? z.array(existingId(values)).min(1).max(8).optional() : z.array(link).max(0).optional();
}

function deadlineVariants<T extends z.ZodRawShape>(fields: T, update = false) {
  const prepare = z.strictObject({ deadlineKind: z.literal("prepare"), leadMinutes: preparationLead.optional(), ...fields });
  const execute = z.strictObject({ deadlineKind: z.literal("execute"), ...fields });
  const complete = z.strictObject({ deadlineKind: z.literal("complete"), ...fields });
  return update ? z.union([prepare, execute, complete, z.strictObject(fields)]) : z.union([prepare, execute, complete]);
}

function checkDeadline(issues: FieldIssue[], path: FieldIssue["path"], kind: string | undefined, leadMinutes: number | undefined) {
  if (leadMinutes === undefined || kind === "prepare") return;
  issues.push({ path, code: "deadline-shape", message: "Choose the deadline type and lead time together. Use prepare for work due before the activity. Omit leadMinutes for execute or complete.",
    repairFields: ["deadlineKind", "leadMinutes"] });
}

function checkDuration(issues: FieldIssue[], path: FieldIssue["path"], preferred: number | undefined,
  range: z.infer<typeof activityDurationRange> | undefined, fixed: boolean) {
  if (!range) return;
  if (fixed || range.min > range.max || (preferred !== undefined && (preferred < range.min || preferred > range.max))) {
    issues.push({ path, code: "duration-shape", message: fixed ? "This activity has sourced timing. Omit its duration range." :
      "Supply an ordered duration range that contains the preferred duration.",
    repairFields: ["duration", "durationRange"] });
  }
}

// Constrain what the model can emit. The decoder separately normalizes historical and misfiled references.
export function decisionWireSchema(stage: PlanningStage, payload: Record<string, unknown>, maximumQuality = false): z.ZodType {
  if (maximumQuality && stage === "mastermind") return maximumScope;
  if (stage === "repair") {
    const scope = correctionScope(payload);
    return repairSchema({ ...scope, allocations: payload.allowAllocationChanges === true ? scope.allocations : [] }, true);
  }
  if (stage === "devil" && Array.isArray(payload.allowedEntityIds)) {
    const allowed = id.array().parse(payload.allowedEntityIds);
    const entities = allowed.length ? z.array(existingId(allowed)).max(12) : z.array(id).max(0);
    const event = contentSchema.safeParse(payload.event).data;
    if (!event) return critic.extend({ findings: z.array(critic.shape.findings.element.extend({ entities })).max(14) });
    const activityIds = event.activities.filter((row) => row.active).map(({ id }) => id);
    const resourceIds = event.resources.map(({ id }) => id);
    const costIds = event.costs.filter((row) => selectedOption(row)).map(({ id }) => id);
    const [preparation, access, overlap, unscheduled, money] = factualBasis.options;
    const basis = z.discriminatedUnion("kind", [
      money,
      ...(activityIds.length ? [preparation.extend({ activity: existingId(activityIds) }),
        access.extend({ activity: existingId(activityIds) })] : []),
      ...(activityIds.length > 1 && resourceIds.length ? [overlap.extend({
        resource: existingId(resourceIds), first: existingId(activityIds), second: existingId(activityIds) })] : []),
      ...(costIds.length ? [unscheduled.extend({ cost: existingId(costIds) })] : []),
    ]).optional();
    return critic.extend({ findings: z.array(critic.shape.findings.element.extend({ entities, basis })).max(14) });
  }
  if (stage !== "draft") return decisionSchema(stage, payload);
  const catalog = catalogSchema.parse(payload.catalog);
  const refs = draftReferenceSets(briefSchema.parse(payload.brief), catalog);
  const resourceSet = refs.resources.length ? z.array(existingId(refs.resources)).min(1).max(8) : z.array(id).max(0);
  const activity = proposal.shape.activities.element.omit({ target: true, cost: true, start: true, end: true }).extend({
    ...(refs.pins.activities.length ? { target: existingId(refs.pins.activities).optional() } : {}),
    ...(refs.costs.length ? { cost: existingId(refs.costs).optional() } : {}),
    resources: resourceSet.optional(), resourceChoices: z.array(resourceSet).min(1).max(4).optional(),
  });
  const allocation = proposal.shape.allocations.element.omit({ target: true }).extend({
    ...(refs.pins.costs.length ? { target: existingId(refs.pins.costs).optional() } : {}),
  });
  const task = proposal.shape.tasks.element.omit({ due: true, deadlineKind: true, leadMinutes: true }).extend({
    links: z.array(existingId(refs.taskLinks)).max(8), references: referenceList(refs.supporting),
  });
  const draft = proposal.extend({ activities: z.array(activity).min(1).max(32), allocations: z.array(allocation).min(1).max(12),
    tasks: z.array(deadlineVariants(task.shape)).max(32),
    risks: z.array(proposal.shape.risks.element.extend({ links: z.array(existingId(refs.riskLinks)).max(8), references: referenceList(refs.supporting) })).max(16),
  });
  return catalog.costs.length ? draft.omit({ allocations: true }) : draft;
}

function correctionScope(payload: Record<string, unknown>) {
  const event = contentSchema.parse(payload.event);
  const recovery = Array.isArray(payload.requiredSelections);
  const affected = new Set(Array.isArray(payload.affectedIds) ? payload.affectedIds : []);
  const withinScope = (ids: string[]) => !recovery || ids.every((id) => affected.has(id));
  const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
  const planningAt = typeof payload.planningAt === "string" ? payload.planningAt : new Date().toISOString();
  const options = event.costs.flatMap((cost) => cost.options);
  const supporting = ids([...event.evidence, ...event.brief.requirements, ...options]);
  const existing = [...event.activities, ...event.resources, ...event.costs, ...event.evidence];
  const currentTaskLinks = [...event.activities.filter((row) => row.active), ...event.resources,
    ...event.costs.filter((row) => row.selection !== null), ...event.evidence];
  const protectedIds = new Set(event.costs.filter((cost) => protectedCost(cost, planningAt)).map((cost) => cost.id));
  const preAudit = !recovery && payload.draftFeasibility !== undefined;
  return {
    event, recovery, preAudit, supporting, constructive: !recovery && payload.constructiveTiming === true,
    resources: ids(event.resources), costs: ids(event.costs.filter((cost) => cost.selection !== null)),
    activities: preAudit ? provisionalTimingActivityIds(event) : ids(event.activities.filter((activity) => !activity.costId || !protectedIds.has(activity.costId))),
    tasks: ids(event.tasks.filter((task) => task.status === "open" && withinScope(task.linkedIds))),
    risks: ids(event.risks.filter((risk) => withinScope(risk.linkedIds))),
    bindings: draftBindings(event.brief, event).activities.filter((id) => !event.activities.some((row) => row.id === id)),
    activityLinks: ids(event.activities.filter((activity) => activity.active)),
    taskLinks: ids(currentTaskLinks).filter((id) => withinScope([id])),
    riskLinks: ids([...existing, ...event.tasks, ...event.brief.requirements, ...options]).filter((id) => withinScope([id])),
    allocations: ids(event.costs.filter((cost) => {
      const option = selectedOption(cost);
      const source = event.evidence.find((row) => row.id === option?.evidenceId);
      return !protectedIds.has(cost.id) && option?.quantity === 1 && option.additionalFees === null &&
        source?.kind === "estimate" && source.source === "Workhorse planning allocation";
    })),
  };
}

function repairSchema(scope: ReturnType<typeof correctionScope>, separateReferences = false) {
  const linkedIds = (values: string[]) => z.array(entityReference(separateReferences ? values.filter((id) => !scope.supporting.includes(id)) : values)).max(8);
  const referenceIds = referenceList(scope.supporting);
  const resources = z.array(scope.resources.length ? existingId(scope.resources) : id).min(1).max(8);
  const activity = activitySchema.omit({ id: true, active: true, people: true, start: true, end: true }).extend({
    after: z.array(z.strictObject({ id: entityReference(scope.activityLinks), buffer: minute })).max(10).optional(),
    resourceIds: resources,
    costId: (scope.costs.length ? existingId(scope.costs).nullable() : z.null()).optional(),
    coversGuests: z.boolean().optional(), required: z.boolean().optional(),
    start: minute.optional(), end: minute.optional(),
    duration: activityDuration.optional(), durationRange: activityDurationRange.optional(), preferredStart: minute.optional(),
    resourceChoices: z.array(resources).min(1).max(4).optional(),
  }).strict();
  const task = taskSchema.omit({ id: true, status: true, due: true }).extend({
    deadlineKind: deadlineKindSchema, linkedIds: linkedIds(scope.taskLinks), referenceIds,
    due: taskSchema.shape.due.optional(), leadMinutes: preparationLead.optional(),
  }).strict();
  const modelActivity = scope.constructive ? activity.omit({ start: true, end: true }).extend({ resourceIds: resources.optional() }) :
    activity.omit({ duration: true, durationRange: true, preferredStart: true, resourceChoices: true }).extend({ start: minute, end: minute });
  const modelTask = scope.constructive ? task.omit({ due: true }) : task.omit({ leadMinutes: true }).extend({ due: taskSchema.shape.due });
  const editableActivity = separateReferences || !scope.constructive ? modelActivity : activity.extend({ resourceIds: resources.optional() });
  const editableTask = separateReferences || !scope.constructive ? modelTask : task;
  const taskFields = task.omit({ due: true, deadlineKind: true, leadMinutes: true });
  const risk = riskSchema.omit({ id: true }).extend({ linkedIds: linkedIds(scope.riskLinks), referenceIds }).strict();
  const createActivity = z.strictObject({ op: z.literal("create-activity"), key: id,
    ...(scope.bindings.length ? { binding: existingId(scope.bindings).optional() } : {}), change: editableActivity, reason: note });
  const updateActivity = z.strictObject({ op: z.literal("update-activity"), target: existingId(scope.activities),
    change: scope.preAudit ? activity.pick({ after: true, resourceIds: true, duration: true, durationRange: true,
      preferredStart: true, resourceChoices: true }).partial() : editableActivity.partial(), reason: note });
  const createTask = z.strictObject({ op: z.literal("create-task"), key: id,
    change: scope.constructive && separateReferences ? deadlineVariants(taskFields.shape) : editableTask, reason: note });
  const updateTask = z.strictObject({ op: z.literal("update-task"), target: existingId(scope.tasks),
    change: scope.constructive && separateReferences ? deadlineVariants(taskFields.partial().shape, true) : editableTask.partial(), reason: note });
  const createRisk = z.strictObject({ op: z.literal("create-risk"), key: id, change: risk, reason: note });
  const updateRisk = z.strictObject({ op: z.literal("update-risk"), target: existingId(scope.risks), change: risk.partial(), reason: note });
  const supersede = z.strictObject({ op: z.literal("supersede-task"), target: existingId(scope.tasks), reason: note });
  const allocation = z.strictObject({ op: z.literal("set-allocation"), target: existingId(scope.allocations), amount, reason: note });
  const changes = scope.preAudit ? updateActivity : z.discriminatedUnion("op", [createTask, createRisk,
    ...(!scope.recovery ? [createActivity] : []),
    ...(!scope.recovery && scope.activities.length ? [updateActivity] : []),
    ...(scope.tasks.length ? [updateTask] : []), ...(scope.risks.length ? [updateRisk] : []),
    ...(!scope.recovery && scope.tasks.length ? [supersede] : []),
    ...(!scope.recovery && scope.allocations.length ? [allocation] : []),
  ]);
  return z.strictObject({ addresses: z.array(z.number().int().positive()).max(30), changes: z.array(changes).max(24) });
}

export function decisionSchema(stage: PlanningStage, payload: Record<string, unknown>): z.ZodType {
  if (stage === "mastermind") return scope;
  if (stage === "scope-objective") return workOrderObjectiveSchema;
  if (stage === "devil") return critic;
  if (stage === "repair") {
    const scope = correctionScope(payload);
    return repairSchema({ ...scope, allocations: payload.allowAllocationChanges === true ? scope.allocations : [] });
  }
  const catalog = catalogSchema.parse(payload.catalog);
  return catalog.costs.length ? proposal.omit({ allocations: true }) : proposal;
}

function addIssue(issues: FieldIssue[], path: (string | number)[], message: string) {
  issues.push({ path, code: "reference", message });
}

export function fieldIssues(error: z.ZodError): FieldIssue[] {
  return error.issues.map(({ code, path, message }) => ({ path: path.map((part) => typeof part === "symbol" ? part.toString() : part), code, message }));
}

export function allocateIdentifiers(reserved: Iterable<string>) {
  const ids = new Set(reserved);
  return (prefix: string, ordinal: number) => {
    let id = `${prefix}-${ordinal}`;
    while (ids.has(id)) id = `${prefix}-${++ordinal}`;
    ids.add(id);
    return id;
  };
}

function canonicalScope(output: z.infer<typeof scope>, payload: Record<string, unknown>, issues: FieldIssue[]) {
  const event = asObject(payload.event);
  const brief = briefSchema.parse(payload.brief ?? event.brief);
  const catalog = catalogSchema.parse(payload.catalog ?? event);
  const { allowance, reserve } = totals({ brief, costs: catalog.costs });
  const minutes = (n: number) => `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;
  const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  for (const key of ["schedule", "budget", "checklist"] as const) {
    if (normalize(output[key]).split(" ").length < 2) addIssue(issues, [key], "Explain an event-specific planning decision.");
  }
  if (normalize(output.budget) === normalize(output.schedule)) addIssue(issues, ["budget"], "Provide a distinct budget decision.");
  if ([output.schedule, output.budget].some((value) => normalize(value) === normalize(output.checklist))) addIssue(issues, ["checklist"], "Provide a distinct checklist decision.");
  const seen = new Set<string>();
  output.reviewChecks.forEach((check, index) => {
    const value = normalize(check);
    if (value.split(" ").length < 2 || seen.has(value)) addIssue(issues, ["reviewChecks", index], "Provide a distinct, actionable review check.");
    seen.add(value);
  });
  const scope = asObject(payload.scope);
  const affected = Array.isArray(scope.affectedIds) ? scope.affectedIds.filter((item): item is string => id.safeParse(item).success) : [];
  return {
    objective: `Plan ${brief.type} for ${brief.guests} attendees on ${brief.date} within the organizer’s requirements.`,
    immutableConstraints: [
      `${brief.date} in ${brief.timezone}, with venue access ${minutes(brief.accessStart)}–${minutes(brief.accessEnd)}.`,
      `Keep ${brief.guests} guests and ${brief.requirements.length} typed requirements from the brief. Preserve paid and protected commitments.`,
      `${brief.currency} minor units: total ${brief.budget}, reserve ${reserve}, spending allowance ${allowance}.`,
    ],
    priorities: output.priorities,
    packages: (["schedule", "budget", "checklist"] as const).map((area) => ({ area, assignment: output[area] })),
    acceptanceChecks: output.reviewChecks,
    affectedIds: [...new Set([...brief.requirements.map((rule) => rule.targetId), ...affected])].slice(0, 42),
    toolQueries: output.toolQueries?.filter((query) => query.kind !== "budget" || query.budget !== brief.budget)
      .filter((query) => query.kind !== "guest-count" || query.guests !== brief.guests),
  };
}

function materializeProposal(raw: Omit<z.infer<typeof proposal>, "allocations"> & { allocations?: z.infer<typeof proposal>["allocations"] }, payload: Record<string, unknown>, issues: FieldIssue[], separateSerialExecution: boolean) {
  const brief = briefSchema.parse(payload.brief);
  const catalog = catalogSchema.parse(payload.catalog);
  const pins = draftBindings(brief, catalog);
  const allocate = allocateIdentifiers([...pins.activities, ...pins.costs, ...brief.requirements.map((rule) => rule.id), ...catalog.resources.map((row) => row.id), ...catalog.evidence.map((row) => row.id),
    ...catalog.costs.flatMap((row) => [row.id, ...row.options.map((option) => option.id)])]);
  const used = new Set<string>();
  function assign(target: string | undefined, allowed: string[], fallback: string, path: (string | number)[]) {
    if (target === undefined) return fallback;
    if (!allowed.includes(target) || used.has(target)) {
      addIssue(issues, path, "Use an unassigned required target supplied in the brief or catalog.");
      return fallback;
    }
    used.add(target);
    return target;
  }
  const activities = raw.activities.map((row, index) => assign(row.target, pins.activities, allocate("activity", index + 1), ["activities", index, "target"]));
  const tasks = raw.tasks.map((_, index) => allocate("task", index + 1));
  const estimates = (raw.allocations ?? []).map((row, index) => ({
    id: assign(row.target, pins.costs, allocate("estimate", index + 1), ["allocations", index, "target"]),
    label: compactLabel(row.label), optional: row.optional ?? false, quantity: 1, allInUnitPrice: row.amount, guestsCovered: row.guestsCovered ?? null, rationale: row.rationale,
  }));
  const references = new Map<string, string>([
    ...activities.map((id, i) => [`activity:${i + 1}`, id] as const), ...tasks.map((id, i) => [`task:${i + 1}`, id] as const),
    ...estimates.map((row, i) => [`allocation:${i + 1}`, row.id] as const),
    ...catalog.costs.filter((row) => selectedOption(row)).map((row) => [`cost:${row.id}`, row.id] as const),
    ...catalog.resources.map((row) => [`resource:${row.id}`, row.id] as const),
    ...catalog.evidence.map((row) => [`evidence:${row.id}`, row.id] as const),
    ...catalog.costs.flatMap((cost) => cost.options.map((option) => [`option:${option.id}`, option.id] as const)),
    ...brief.requirements.map((rule) => [`requirement:${rule.id}`, rule.id] as const),
  ]);
  const supporting = new Set(draftReferenceSets(brief, catalog).supporting);
  const namedActivities = new Map<string, string>();
  raw.activities.forEach(({ target }, index) => {
    if (target && target === activities[index]) namedActivities.set(`activity:${target}`, `activity:${index + 1}`);
  });
  const bare = new Map<string, string[]>();
  for (const [key, entity] of [...references, ...namedActivities]) {
    const value = key.slice(key.indexOf(":") + 1);
    if (value !== entity && !namedActivities.has(key)) continue;
    bare.set(value, [...(bare.get(value) ?? []), key]);
  }
  function canonical(value: string) {
    const candidate = bare.get(value);
    return namedActivities.get(value) ?? (candidate?.length === 1 ? namedActivities.get(candidate[0]) ?? candidate[0] : value);
  }
  function reference(value: string, path: (string | number)[], kinds: string[]) {
    value = canonical(value);
    const target = references.get(value);
    if (!target || !kinds.includes(value.split(":")[0])) {
      addIssue(issues, path, "Use an existing reference of the expected type. Activity and task ordinals start at 1. Options are not cost lines.");
      return "unresolved-link";
    }
    return target;
  }
  const taskKinds = ["activity", "cost", "allocation", "resource"];
  const supportKinds = ["requirement", "option", "evidence"];
  function relationships(links: string[], citations: string[] | undefined, kinds: string[], path: FieldIssue["path"]) {
    const linkedIds: string[] = [];
    const referenceIds = new Set<string>();
    links.forEach((value, index) => {
      const ref = canonical(value);
      if (supporting.has(ref)) referenceIds.add(references.get(ref)!);
      else linkedIds.push(reference(ref, [...path, "links", index], kinds));
    });
    citations?.forEach((value, index) => referenceIds.add(reference(value, [...path, "references", index], supportKinds)));
    if (!linkedIds.length && !referenceIds.size) addIssue(issues, [...path, "links"], "Supply an operational link or a supporting reference.");
    if (referenceIds.size > 8) addIssue(issues, [...path, "references"], "Use at most eight distinct supporting references.");
    return { linkedIds, ...(referenceIds.size ? { referenceIds: [...referenceIds] } : {}) };
  }
  const mandatory = new Set(brief.requirements.filter((rule) => ["keep-activity", "start-by", "start-after"].includes(rule.kind)).map((rule) => rule.targetId));
  const suppliedTimes = new Map(catalog.costs.flatMap((cost) => selectedOption(cost)?.timing.map((timing) => [timing.activityId, { ...timing, costId: cost.id }] as const) ?? []));
  const windows = new Map(requiredStartWindows(brief).map((row) => [row.id, row]));
  const constructive = raw.activities.some((row, index) => row.duration !== undefined || row.durationRange || row.preferredStart !== undefined ||
    row.resourceChoices || (row.start === undefined && row.end === undefined && !suppliedTimes.has(activities[index]))) ||
    raw.tasks.some((row) => row.due === undefined);
  const timing = { resources: [] as { id: string; choices: string[][] }[], deadlines: [] as { id: string; leadMinutes: number }[],
    durations: [] as { id: string; min: number; max: number }[] };
  const exclusive = new Set(catalog.resources.filter(({ exclusive }) => exclusive).map(({ id }) => id));
  const activityIndex = new Map(activities.map((id, index) => [id, index]));
  function requiredExclusiveResources(index: number) {
    const row = raw.activities[index];
    const choices = row.resourceChoices ?? [row.resources ?? catalog.resources.slice(0, 1).map(({ id }) => id)];
    return (choices[0] ?? []).filter((id) => exclusive.has(id) && choices.every((choice) => choice.includes(id)));
  }
  let cursor = brief.accessStart;
  return {
    baseRevision: payload.baseRevision,
    estimates, assumptions: raw.assumptions,
    activities: raw.activities.map((row, index) => {
      const id = activities[index];
      if (row.resources && row.resourceChoices) addIssue(issues, ["activities", index, "resources"], "Specify a required resource set or alternative sets.");
      const defaultVenue = catalog.resources[0];
      const resources = row.resources ?? row.resourceChoices?.[0] ??
        (defaultVenue && (constructive || catalog.resources.length === 1) ? [defaultVenue.id] : []);
      if (!resources.length) addIssue(issues, ["activities", index, "resources"], "Assign an entered resource to this activity.");
      const choices = row.resourceChoices ?? [resources];
      choices.forEach((set, choice) => set.forEach((resource, j) =>
        reference(`resource:${resource}`, ["activities", index, ...(row.resourceChoices ? ["resourceChoices", choice, j] : ["resources", j])], ["resource"])));
      if (row.resourceChoices) timing.resources.push({ id, choices });
      const supplied = suppliedTimes.get(activities[index]);
      const cost = row.cost === undefined ? supplied?.costId ?? null : reference(row.cost, ["activities", index, "cost"], ["cost", "allocation"]);
      if (supplied && cost !== supplied.costId) addIssue(issues, ["activities", index, "cost"], "Link the supplied timing to its catalog cost line.");
      checkDuration(issues, ["activities", index], row.duration, row.durationRange, Boolean(supplied));
      if (row.durationRange && !supplied) timing.durations.push({ id, ...row.durationRange });
      const duration = row.duration ?? row.durationRange?.max;
      if (!supplied && duration === undefined && (row.start === undefined || row.end === undefined)) {
        addIssue(issues, ["activities", index, "duration"], "Supply a positive duration for work without entered timing.");
      }
      const window = windows.get(id);
      const preferred = row.preferredStart ?? cursor;
      const seeded = Math.max(window?.earliest ?? brief.accessStart, Math.min(window?.latest ?? brief.accessEnd, preferred));
      const start = supplied?.start ?? (duration === undefined ? row.start : Math.min(1440 - duration, seeded));
      const end = supplied?.end ?? (duration === undefined ? row.end : start! + duration);
      cursor = Math.max(cursor, end ?? cursor);
      if (row.after?.some((edge) => edge.slot === index + 1)) {
        issues.push({ path: ["activities", index, "after"], code: "self-dependency",
          message: `Activity ${index + 1} cannot depend on itself. Replace the dependency list with valid predecessor slots and keep the other dependencies.` });
      }
      return {
        id, label: compactLabel(row.label), kind: row.kind, start, end,
        resourceIds: resources, active: true, people: null, required: mandatory.has(activities[index]) || !row.optional,
        costId: cost, coversGuests: row.coversGuests,
        after: (row.after ?? []).map((edge, j) => ({ id: reference(`activity:${edge.slot}`, ["activities", index, "after", j, "slot"], ["activity"]), buffer: edge.buffer })),
      };
    }),
    tasks: raw.tasks.flatMap(({ links, references, leadMinutes, ...task }, index) => {
      checkDeadline(issues, ["tasks", index], task.deadlineKind, leadMinutes);
      if (task.due === undefined) timing.deadlines.push({ id: tasks[index], leadMinutes: leadMinutes ?? 0 });
      const row = { ...task, due: task.due ?? brief.accessStart, label: compactLabel(task.label), id: tasks[index], status: "open" as const,
        ...relationships(links, references, taskKinds, ["tasks", index]) };
      if (!separateSerialExecution || task.deadlineKind !== "execute" || task.due !== undefined) return [row];
      const anchors = [...new Set(row.linkedIds)].filter((id) => activityIndex.has(id));
      const requiredResources = anchors.flatMap((id) => requiredExclusiveResources(activityIndex.get(id)!));
      if (new Set(requiredResources).size === requiredResources.length) return [row];
      // One deadline cannot fall inside two serial activities in the same exclusive space.
      const otherLinks = row.linkedIds.filter((id) => !activityIndex.has(id));
      return anchors.map((anchor, part) => {
        const id = part === 0 ? row.id : allocate("task", raw.tasks.length + 1);
        if (part !== 0) timing.deadlines.push({ id, leadMinutes: 0 });
        return { ...row, id, linkedIds: [anchor, ...otherLinks], label: compactLabel(`${raw.activities[activityIndex.get(anchor)!].label} · ${task.label}`) };
      });
    }),
    risks: raw.risks.map(({ links, references, ...risk }, index) => ({
      ...risk, label: compactLabel(risk.label), id: allocate("risk", index + 1), ...relationships(links, references, [...taskKinds, "task"], ["risks", index]),
    })),
    ...(constructive ? { timing } : {}),
  };
}

function materializeCritic(raw: z.infer<typeof critic>, payload: Record<string, unknown>, issues: FieldIssue[]) {
  const allowed = new Set(Array.isArray(payload.allowedEntityIds) ? payload.allowedEntityIds : []);
  const event = contentSchema.safeParse(payload.event).data;
  const budget = event && budgetValues(event);
  const counts = raw.findings.filter((finding) => finding.severity === "blocker").length;
  let contradictedBlockers = 0;
  if ((raw.verdict === "pass") !== (counts === 0)) addIssue(issues, ["verdict"], "A pass requires zero blocking findings. Revise or blocked must cite a blocking finding.");
  const findings = raw.findings.map(({ entities, basis, ...finding }, index) => {
      const unknownAt = entities.flatMap((entity, j) => allowed.has(entity) ? [] : [j + 1]);
      if (unknownAt.length) addIssue(issues, ["findings", index, "entities"],
        `Unknown entity references at positions ${unknownAt.join(", ")}. Use supplied IDs or an empty list for a brief-wide finding.`);
      if (event && budget) {
        const conflict = basis && factualConflict(event, basis, budget);
        const absent = /\b([a-z][a-z0-9-]{0,47})(?:\s*\([^)]{1,80}\))?,?\s+has no (?:current )?preparation task\b/i.exec(finding.observed)?.[1];
        const owned = absent && event.activities.some((row) => row.id === absent) ? preparationTasks(event, absent) : [];
        const badAmount = budgetClaimConflicts(finding.observed, budget)[0];
        const observedConflict = owned.length ? `${absent} has preparation tasks ${owned.map((row) => row.id).join(", ")}. Check their role and due times.` :
          badAmount ? `The current ${badAmount.metric} is ${badAmount.expected} minor units. Describe an alternate scenario explicitly.` : null;
        const facts = [conflict, observedConflict].filter(Boolean);
        if (facts.length) {
          issues.push({ path: ["findings", index], code: "contradicts-plan", message: `${[...new Set(facts)].join(" ")} Reassess the finding and its severity.` });
          if (finding.severity === "blocker") contradictedBlockers += 1;
        }
      }
      return { ...finding, entityIds: entities, id: `audit-${index + 1}`, ruleId: `audit-${finding.kind}` };
  });
  if (counts > 0 && contradictedBlockers === counts && raw.verdict !== "pass") {
    addIssue(issues, ["verdict"], "Reassess the verdict after correcting its blocking findings. A pass still requires no blocker.");
  }
  return { verdict: raw.verdict, unresolvedAssumptions: raw.uncertainties ?? [], issues: findings };
}

function factualConflict(event: Content, basis: z.infer<typeof factualBasis>, budget: ReturnType<typeof budgetValues>) {
  if (basis.kind === "budget-value") return basis.amount === budget[basis.metric] ? null :
    `The current ${basis.metric} is ${budget[basis.metric]} minor units.`;
  if (basis.kind === "cost-unscheduled") {
    const cost = event.costs.find((row) => row.id === basis.cost && selectedOption(row));
    return cost && !event.activities.some((row) => row.active && row.costId === cost.id) ? null :
      "The claim requires a selected cost with no active linked activity.";
  }
  if (basis.kind === "exclusive-overlap") {
    const resource = event.resources.find((row) => row.id === basis.resource && row.exclusive);
    const findUse = (id: string) => event.activities.find((row) => row.id === id && row.active && row.resourceIds.includes(basis.resource));
    const first = findUse(basis.first), second = findUse(basis.second);
    return resource && first && second && first.id !== second.id && first.start < second.end && second.start < first.end ? null :
      "No overlap exists between those two active uses of the exclusive resource.";
  }
  const activity = event.activities.find((row) => row.id === basis.activity && row.active);
  if (!activity) return "The claim must cite an active activity on this revision.";
  if (basis.kind === "outside-access") return activity.start < event.brief.accessStart || activity.end > event.brief.accessEnd ? null :
    `The activity ${activity.start}–${activity.end} is inside access ${event.brief.accessStart}–${event.brief.accessEnd}.`;
  const owners = preparationTasks(event, activity.id);
  return owners.length ? `Preparation exists on ${owners.map((task) => task.id).join(", ")}. Report a specific problem with the existing tasks if present.` : null;
}

function materializeCorrection(raw: z.infer<ReturnType<typeof repairSchema>>, payload: Record<string, unknown>, issues: FieldIssue[]) {
  const scope = correctionScope(payload);
  const { event } = scope;
  const allocate = allocateIdentifiers([...event.activities, ...event.tasks, ...event.risks, ...event.resources, ...event.costs, ...event.evidence,
    ...event.brief.requirements, ...event.costs.flatMap((row) => row.options)].map((row) => row.id).concat(scope.bindings));
  const allowed = (Array.isArray(payload.allowedIssueIds) ? payload.allowedIssueIds : []) as string[];
  const addresses = raw.addresses.map((number, index) => {
    if (!allowed[number - 1] || raw.addresses.indexOf(number) !== index) addIssue(issues, ["addresses", index], "Supply a distinct issue number from the supplied review.");
    return allowed[number - 1];
  });
  const choices = (Array.isArray(payload.requiredSelections) ? payload.requiredSelections : []) as { id: string; optionId: string | null }[];
  const operations: unknown[] = choices.map(({ id, optionId }) => ({ op: "select", id, optionId, reason: "Apply the solver-verified catalog selection." }));
  const timing = { resources: [] as NonNullable<z.infer<typeof draftSchema>["timing"]>["resources"],
    deadlines: [] as NonNullable<z.infer<typeof draftSchema>["timing"]>["deadlines"],
    durations: [] as { id: string; min: number; max: number }[] };
  const local = new Map<string, { id: string; kind: "activity" | "task" | "risk" }>();
  const edited = new Map<string, { row?: Record<string, unknown> }>();
  const redundant: { target: string; index: number; fields: Record<string, unknown> }[] = [];
  function record(target: string, index: number, operation: unknown, row?: Record<string, unknown>) {
    if (edited.has(target)) {
      addIssue(issues, ["changes", index], "Edit each entity only once per transaction.");
      return;
    }
    edited.set(target, { row });
    operations.push(operation);
  }
  const targets = raw.changes.map((edit, index) => {
    if (!("key" in edit)) return edit.target;
    const kind = edit.op === "create-activity" ? "activity" : edit.op === "create-task" ? "task" : "risk";
    const alias = `local:${edit.key}`;
    if (local.has(alias)) addIssue(issues, ["changes", index, "key"], "Create a distinct transaction key for each new entity.");
    const binding = edit.op === "create-activity" && typeof edit.binding === "string" ? edit.binding : undefined;
    const target = binding ?? allocate(kind, index + 1);
    local.set(alias, { id: target, kind });
    return target;
  });
  function resolve(value: string, path: FieldIssue["path"], kinds: ("activity" | "task")[]) {
    if (!value.startsWith("local:")) return value;
    const entity = local.get(value);
    if (entity && entity.kind !== "risk" && kinds.includes(entity.kind)) return entity.id;
    addIssue(issues, path, "Reference a declared transaction key of the permitted entity type.");
    return "unresolved-link";
  }
  function append(schema: z.ZodType, data: unknown, kind: string, reason: string, index: number,
    previous: object | undefined, change: object, timingChange = false) {
    const parsed = schema.safeParse(data);
    if (!parsed.success) {
      for (const issue of fieldIssues(parsed.error)) issues.push({ ...issue, path: ["changes", index, "change", ...issue.path] });
      return;
    }
    const relationships = parsed.data as { linkedIds?: string[]; referenceIds?: string[] };
    if ((kind === "risk" || kind === "task") && !relationships.linkedIds?.length && !relationships.referenceIds?.length) {
      addIssue(issues, ["changes", index, "change", "linkedIds"], "Supply an operational link or a supporting reference.");
      return;
    }
    const row = parsed.data as Record<string, unknown>;
    if (previous && !timingChange && isDeepStrictEqual(row, previous)) {
      redundant.push({ target: targets[index], index, fields: Object.fromEntries(Object.keys(change).map((key) => [key, row[key]])) });
      return;
    }
    record(targets[index], index, { op: `put-${kind}`, [kind]: row, reason }, row);
  }
  const supporting = new Set(scope.supporting);
  function patchRelationships(change: { linkedIds?: string[]; referenceIds?: string[] }, previous: { referenceIds?: string[] } | undefined,
    path: FieldIssue["path"], kinds: ("activity" | "task")[]) {
    if (!change.linkedIds) return {};
    const linkedIds: string[] = [];
    const refs = new Set(change.referenceIds ?? previous?.referenceIds ?? []);
    change.linkedIds.forEach((link, j) => {
      if (supporting.has(link)) refs.add(link);
      else linkedIds.push(resolve(link, [...path, "linkedIds", j], kinds));
    });
    if (refs.size > 8) addIssue(issues, [...path, "referenceIds"], "Use at most eight distinct supporting references.");
    return { linkedIds, ...(refs.size ? { referenceIds: [...refs] } : {}) };
  }
  raw.changes.forEach((edit, index) => {
    const target = targets[index];
    const path = ["changes", index, "change"];
    switch (edit.op) {
      case "supersede-task":
        record(target, index, { op: "supersede-task", id: target, reason: edit.reason });
        break;
      case "set-allocation":
        record(target, index, { op: "set-allocation", id: target, amount: edit.amount, reason: edit.reason });
        break;
      case "create-activity":
      case "update-activity": {
        const previous = event.activities.find((row) => row.id === target);
        const { duration, durationRange: range, preferredStart, resourceChoices, ...change } = edit.change as typeof edit.change & {
          duration?: number; durationRange?: z.infer<typeof activityDurationRange>; preferredStart?: number; resourceChoices?: string[][]; start?: number; end?: number;
          costId?: string | null; kind?: Content["activities"][number]["kind"];
        };
        const after = change.after?.map((edge, j) => ({ ...edge, id: resolve(edge.id, [...path, "after", j, "id"], ["activity"]) }));
        if (after?.some((edge) => edge.id === target)) {
          issues.push({ path: [...path, "after"], code: "self-dependency",
            message: "The activity cannot depend on itself. Replace this list with valid predecessors and keep the other dependencies." });
        }
        const supplied = scope.constructive ? event.costs.flatMap((cost) =>
          selectedOption(cost)?.timing.map((slot) => ({ ...slot, costId: cost.id })) ?? []).find((slot) => slot.activityId === target) : undefined;
        if (supplied && change.costId !== undefined && change.costId !== supplied.costId) {
          addIssue(issues, [...path, "costId"], "The entered timing belongs to its authoritative cost line.");
        }
        if (resourceChoices && change.resourceIds) addIssue(issues, [...path, "resourceIds"], "Specify required resources or alternative sets.");
        if ((duration !== undefined || range || preferredStart !== undefined) && (change.start !== undefined || change.end !== undefined)) {
          addIssue(issues, [...path, "duration"], "Express timing as duration and preferred start.");
        }
        if (!previous && !supplied && scope.constructive && duration === undefined && !range && (change.start === undefined || change.end === undefined)) {
          addIssue(issues, [...path, "duration"], "Supply a positive duration for the new work.");
        }
        if (resourceChoices) timing.resources.push({ id: target, choices: resourceChoices });
        checkDuration(issues, path, duration, range, Boolean(supplied));
        if (range) timing.durations.push({ id: target, ...range });
        else if (duration !== undefined) timing.durations.push({ id: target, min: duration, max: duration });
        const length = duration ?? range?.max ?? (previous ? previous.end - previous.start : undefined);
        const seed = length !== undefined && (duration !== undefined || range || preferredStart !== undefined) ?
          Math.min(1440 - length, preferredStart ?? previous?.start ?? (change.kind === "teardown" ? event.brief.accessEnd - length : event.brief.accessStart)) :
          undefined;
        const time = supplied ? { start: supplied.start, end: supplied.end, costId: supplied.costId } :
          seed !== undefined ? { start: Math.max(0, seed), end: Math.max(0, seed) + length! } : {};
        const resourceIds = resourceChoices?.[0] ?? change.resourceIds ?? previous?.resourceIds ?? scope.resources.slice(0, 1);
        append(activitySchema, { after: [], costId: null, required: true, coversGuests: false, people: null, ...previous, ...change,
          ...time, resourceIds, ...(after ? { after } : {}), id: target, active: previous?.active ?? true }, "activity", edit.reason, index, previous,
          { ...change, ...time }, Boolean(resourceChoices || range || duration !== undefined));
        break;
      }
      case "create-task":
      case "update-task": {
        const previous = event.tasks.find((row) => row.id === target);
        const { leadMinutes, ...change } = edit.change as typeof edit.change & {
          leadMinutes?: number; due?: number; deadlineKind?: z.infer<typeof deadlineKindSchema>;
        };
        const phaseChanged = change.deadlineKind !== undefined && change.deadlineKind !== (previous?.deadlineKind ?? "prepare");
        const relative = scope.constructive && change.due === undefined && (!previous || leadMinutes !== undefined || phaseChanged);
        checkDeadline(issues, path, change.deadlineKind, leadMinutes);
        if (relative) timing.deadlines.push({ id: target, leadMinutes: leadMinutes ?? 0 });
        const normalized = { ...change, ...patchRelationships(change, previous, path, ["activity"]) };
        append(taskSchema, { due: event.brief.accessStart, ...previous, ...normalized, id: target, status: "open" },
          "task", edit.reason, index, previous, normalized, relative);
        break;
      }
      case "create-risk":
      case "update-risk": {
        const previous = event.risks.find((row) => row.id === target);
        const normalized = { ...edit.change, ...patchRelationships(edit.change, previous, path, ["activity", "task"]) };
        append(riskSchema, { ...previous, ...normalized, id: target }, "risk", edit.reason, index, previous, normalized);
        break;
      }
    }
  });
  for (const { target, index, fields } of redundant) {
    const other = edited.get(target);
    if (other && Object.entries(fields).some(([key, value]) => !other.row || !isDeepStrictEqual(other.row[key], value))) {
      addIssue(issues, ["changes", index], "The redundant edit conflicts with another update to the same entity.");
    }
  }
  return { baseRevision: payload.baseRevision, addressedIssueIds: addresses, operations,
    ...(timing.deadlines.length || timing.resources.length || timing.durations.length ? { timing } : {}) };
}

export function decodeDecisions(stage: PlanningStage, payload: Record<string, unknown>, candidate: unknown, maximumQuality = false, separateSerialExecution = false) {
  const compactScope = maximumQuality && stage === "mastermind";
  const parsed = (compactScope ? maximumScope : decisionSchema(stage, payload)).safeParse(candidate);
  if (!parsed.success) return { issues: fieldIssues(parsed.error).map((issue) => {
    const base = issue.path[0] === "tasks" && stage === "draft" ? 2 :
      stage === "repair" && issue.path[0] === "changes" && issue.path[2] === "change" && payload.constructiveTiming === true ? 3 : 0;
    if (!base || !["deadlineKind", "leadMinutes"].includes(String(issue.path[base]))) return issue;
    return { ...issue, path: issue.path.slice(0, base), repairFields: ["deadlineKind", "leadMinutes"] };
  }) };
  const issues: FieldIssue[] = [];
  let output: unknown;
  if (compactScope) {
    const { schedule, budget, checklist, tradeoff, toolQueries } = parsed.data as z.infer<typeof maximumScope>;
    output = canonicalScope({
      schedule: schedule.decision, budget: budget.decision, checklist: checklist.decision,
      priorities: [tradeoff], reviewChecks: [schedule.check, budget.check, checklist.check], toolQueries,
    }, payload, issues);
    const areas = ["schedule", "budget", "checklist"];
    for (const issue of issues) {
      const [field, index] = issue.path;
      if (field === "reviewChecks" && typeof index === "number") issue.path = [areas[index], "check"];
      else if (typeof field === "string" && areas.includes(field)) issue.path = [field, "decision"];
    }
  } else if (stage === "mastermind") output = canonicalScope(parsed.data as z.infer<typeof scope>, payload, issues);
  if (stage === "draft") output = materializeProposal(parsed.data as z.infer<typeof proposal>, payload, issues, separateSerialExecution);
  if (stage === "devil") output = materializeCritic(parsed.data as z.infer<typeof critic>, payload, issues);
  if (stage === "repair") output = materializeCorrection(parsed.data as z.infer<ReturnType<typeof repairSchema>>, payload, issues);
  if (stage === "scope-objective") output = parsed.data;
  return issues.length ? { issues } : { output };
}

export function decisionInput(stage: PlanningStage, input: Record<string, unknown>) {
  const { baseRevision: _base, allowedIssueIds, ...packet } = input;
  if (stage === "draft") {
    const catalog = catalogSchema.parse(input.catalog);
    return { ...packet, bindingTargets: draftBindings(briefSchema.parse(input.brief), catalog) };
  }
  if (stage === "repair") return { ...packet, issueNumbers: (Array.isArray(allowedIssueIds) ? allowedIssueIds : []).map((id, i) => ({ number: i + 1, id })) };
  return packet;
}
