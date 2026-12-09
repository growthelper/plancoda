import { impact, scheduledResourceLinks } from "./graph";
import { lineTotal, minimumBudget, protectedCost, selectedOption, totals } from "./money";
import { analyseSchedule } from "./schedule";
import { contentSchema, MAX_TASKS, recoveryStrategies, type Content, type Issue, type Operation, type Patch, type RecoveryStrategy } from "./schema";
import { validate } from "./validate";

export const MAX_COMBINATIONS = 16_384;
type Choices = Record<string, string | null>;
type TimingChange = { id: string; start: number; end: number };
export const strategyLabels: Record<RecoveryStrategy, string> = {
  "preserve-program": "Preserve the program",
  "preserve-commitments": "Fewest supplier changes",
  "maximize-headroom": "Most budget headroom",
};
export type RecoveryCandidate = {
  strategies: RecoveryStrategy[];
  optionSet: string;
  choices: Choices;
  spend: number;
  headroom: number;
  affectedIds: string[];
  changedCosts: string[];
  cancelledCosts: string[];
  cancelledActivities: string[];
  movedActivities: string[];
  changedTasks: string[];
  scheduleMoves: TimingChange[];
};
type SearchStats = { explored: number; combinations: number; validated: number; floor: number; minimumBudget: number | null; gap: number; allowance: number };
export type SearchResult =
  | (SearchStats & RecoveryCandidate & { status: "candidate"; strategy: RecoveryStrategy; candidates: RecoveryCandidate[] })
  | (SearchStats & { status: "known-floor" | "no-solution" | "unknown"; reason: string; affectedIds?: string[] });

export { protectedCost } from "./money";

type CandidateScore = [cancelledActivities: number, cancelledCosts: number, movedActivities: number, changedCosts: number, spend: number];
const scoreOrder: Record<RecoveryStrategy, number[]> = {
  "preserve-program": [0, 1, 2, 3, 4],
  "preserve-commitments": [3, 0, 1, 2, 4],
  "maximize-headroom": [4, 0, 1, 2, 3],
};

function beats(strategy: RecoveryStrategy, score: CandidateScore, current: CandidateScore) {
  const first = scoreOrder[strategy].find((index) => score[index] !== current[index]);
  return first !== undefined && score[first] < current[first];
}

function availableTaskId(plan: Content, prefix: string, index: number) {
  const used = new Set([
    ...plan.tasks, ...plan.activities, ...plan.evidence, ...plan.costs, ...plan.resources, ...plan.risks, ...plan.brief.requirements,
    ...plan.costs.flatMap((row) => row.options),
  ].map((row) => row.id));
  let suffix = index + 1;
  while (used.has(`${prefix}-${suffix}`)) suffix += 1;
  return `${prefix}-${suffix}`;
}

function applyOptionFollowup(plan: Content, cost: Content["costs"][number], index: number, replaceExisting = true) {
  const followup = selectedOption(cost)?.followup;
  if (!followup) return;
  if (plan.tasks.some((row) => row.status === "open" && row.linkedIds.includes(cost.id) &&
      row.owner === followup.owner && row.due === followup.due && row.criterion === followup.criterion)) return;
  const task = replaceExisting ? plan.tasks.find((row) => row.status === "open" && row.linkedIds.length === 1 && row.linkedIds[0] === cost.id) : undefined;
  if (task) Object.assign(task, followup);
  else if (plan.tasks.length < MAX_TASKS) plan.tasks.push({ id: availableTaskId(plan, "option-followup", index),
    label: `Confirm ${cost.label}`.slice(0, 110), status: "open", linkedIds: [cost.id], ...followup });
}

export function applyEnteredFollowups(plan: Content) {
  const result = structuredClone(plan);
  result.costs.forEach((cost, index) => applyOptionFollowup(result, cost, index, false));
  return result;
}

export function selectOptions(base: Content, choices: Choices, now: string): Content {
  const plan = structuredClone(base);
  for (const id of Object.keys(choices)) if (!plan.costs.some((row) => row.id === id)) throw new Error(`Unknown cost line ${id}.`);
  for (const [index, cost] of plan.costs.entries()) {
    if (!Object.hasOwn(choices, cost.id) || cost.selection === choices[cost.id]) continue;
    const choice = choices[cost.id];
    if (protectedCost(cost, now)) throw new Error(`Protected commitment: ${cost.label}.`);
    if (choice === null && !cost.optional) throw new Error(`Required cost: ${cost.label}.`);
    if (choice !== null && !cost.options.some((option) => option.id === choice)) throw new Error(`Unsupported option for ${cost.label}.`);
    cost.selection = choice;
    if (choice === null) {
      for (const row of plan.activities) if (row.costId === cost.id) row.active = false;
      continue;
    }
    const option = selectedOption(cost);
    for (const timing of option?.timing ?? []) {
      const activity = plan.activities.find((row) => row.id === timing.activityId && row.costId === cost.id);
      if (!activity) throw new Error(`Invalid timing link for ${cost.label}.`);
      activity.start = timing.start;
      activity.end = timing.end;
    }
    applyOptionFollowup(plan, cost, index);
  }
  const changed = new Set(base.activities.filter((row) => row.active && !plan.activities.find((item) => item.id === row.id)?.active).map((row) => row.id));
  if (changed.size) {
    let size = -1;
    while (size !== changed.size) {
      size = changed.size;
      for (const row of plan.activities) {
        if (row.active && !row.required && !(row.costId && plan.costs.some((cost) => cost.id === row.costId && protectedCost(cost, now))) && row.after.some((edge) => changed.has(edge.id))) {
          row.active = false;
          changed.add(row.id);
        }
      }
    }
  }
  const inactive = new Set([...changed, ...plan.costs.filter((row) => row.selection === null && base.costs.find((old) => old.id === row.id)?.selection !== null).map((row) => row.id)]);
  for (const task of plan.tasks) if (task.linkedIds.some((target) => inactive.has(target))) task.status = "superseded";
  return plan;
}

export function changeEventInputs(plan: Content, budget: number, guests = plan.brief.guests): Content {
  const delta = guests - plan.brief.guests;
  const brief = { ...plan.brief, budget, guests };
  if (delta === 0) return { ...plan, brief };
  const activities = plan.activities.map((row) => row.active && row.coversGuests && row.people !== null
    ? { ...row, people: row.people >= plan.brief.guests && row.people + delta <= 100_000 ? row.people + delta : null }
    : row);
  const fullGuestActivity = activities.find((row) => row.active && row.required && row.coversGuests);
  if (!fullGuestActivity || plan.tasks.length >= MAX_TASKS) return { ...plan, brief, activities };
  const owner = plan.tasks.find((row) => row.status !== "superseded" && row.linkedIds.includes(fullGuestActivity.id))?.owner ?? "Event coordinator";
  const tasks: Content["tasks"] = [...plan.tasks, {
    id: availableTaskId(plan, "attendee-recheck", 0), label: `Confirm revised count of ${guests} guests`,
    owner, status: "open", due: plan.brief.accessStart, linkedIds: [fullGuestActivity.id],
    criterion: "Reconcile the attendee list and check supplier coverage. Confirm actual staffing wherever the venue limits total occupancy.",
  }];
  return { ...plan, brief, activities, tasks };
}

const timingRuleIds = new Set(["resource-overlap", "dependency-buffer", "outside-access", "start-by", "start-after", "setup-window", "teardown-window",
  "task-deadline", "task-execution-window", "task-completion-deadline"]);
const MAX_TIMING_SOLVES = 96;

function timingScope(base: Content, plan: Content, issues: Issue[]) {
  const changed = plan.activities.filter((row, index) => row.active && base.activities[index].active &&
    (base.activities[index].start !== row.start || base.activities[index].end !== row.end)).map((row) => row.id);
  if (!changed.length || !issues.length || issues.some((issue) => !timingRuleIds.has(issue.ruleId))) return null;
  const order = scheduledResourceLinks(plan);
  const influenced = new Set(impact(plan, changed, order));
  const overlapping = issues.filter((issue) => issue.ruleId === "resource-overlap" && issue.entityIds.some((id) => influenced.has(id)));
  const affected = new Set(impact(plan, [...changed, ...overlapping.flatMap((issue) => issue.entityIds.slice(1))], order));
  return new Set(plan.activities.filter((row) => !affected.has(row.id)).map((row) => row.id));
}

export function moveActivities(plan: Content, moves: TimingChange[]) {
  const byId = new Map(moves.map((move) => [move.id, move]));
  return { ...plan, activities: plan.activities.map((row) => {
    const timing = byId.get(row.id);
    return timing ? { ...row, start: timing.start, end: timing.end } : row;
  }) };
}

export function applyRecoverySelections(base: Content, candidate: RecoveryCandidate, now: string): Content {
  const selected = selectOptions(base, candidate.choices, now);
  if (!candidate.scheduleMoves.length) return selected;
  const frozen = timingScope(base, selected, validate(selected).filter((issue) => issue.severity === "blocker"));
  const solved = frozen && analyseSchedule(selected, now, frozen);
  if (!solved || solved.status !== "ready" || JSON.stringify(solved.moves) !== JSON.stringify(candidate.scheduleMoves)) {
    throw new Error("The verified downstream times changed. Compare the recovery options again.");
  }
  return moveActivities(selected, solved.moves);
}

function recoveryCandidate(
  baseline: Content, plan: Content, choices: Choices, spend: number, allowance: number, scheduleMoves: TimingChange[],
): RecoveryCandidate {
  const changedCosts = plan.costs.filter((row, index) => row.selection !== baseline.costs[index].selection);
  const cancelledActivities: string[] = [];
  const movedActivities: string[] = [];
  for (const [index, row] of plan.activities.entries()) {
    const before = baseline.activities[index];
    if (before.active && !row.active) cancelledActivities.push(row.id);
    if (before.active && row.active && (before.start !== row.start || before.end !== row.end)) movedActivities.push(row.id);
  }
  const changedTasks = plan.tasks.filter((row, index) => {
    const before = baseline.tasks[index];
    return !before || row.status !== before.status || row.owner !== before.owner || row.due !== before.due || row.criterion !== before.criterion || row.deadlineKind !== before.deadlineKind;
  }).map((row) => row.id);
  return {
    strategies: [], optionSet: JSON.stringify([
      Object.entries(choices).sort(([left], [right]) => left.localeCompare(right)),
      scheduleMoves.map(({ id, start, end }) => [id, start, end]),
    ]),
    choices: { ...choices }, spend, headroom: allowance - spend,
    changedCosts: changedCosts.map((row) => row.id), cancelledCosts: changedCosts.filter((row) => row.selection === null).map((row) => row.id),
    affectedIds: [], cancelledActivities, movedActivities, changedTasks, scheduleMoves,
  };
}

export function searchOptions(plan: Content, now: string, options: {
  strategy?: RecoveryStrategy;
  previousGuests?: number;
} = {}): SearchResult {
  const limit = totals(plan).allowance;
  const keepIds = new Set(plan.brief.requirements.filter((row) => row.kind === "keep-cost" || row.kind === "guest-coverage").map((row) => row.targetId));
  for (const row of plan.activities) {
    if (row.active && row.costId && (row.required || plan.brief.requirements.some((rule) => rule.targetId === row.id && ["keep-activity", "start-by", "start-after"].includes(rule.kind)))) keepIds.add(row.costId);
  }
  const guestIds = new Set(plan.brief.requirements.filter((row) => row.kind === "guest-coverage").map((row) => row.targetId));
  const guestsChanged = options.previousGuests !== undefined && options.previousGuests !== plan.brief.guests;
  const guestActivities = plan.activities.filter((row) => row.active && row.coversGuests);
  for (const cost of plan.costs) {
    if (selectedOption(cost)?.guestsCovered != null ||
        guestActivities.some((row) => row.costId === cost.id) && cost.options.some((option) => option.guestsCovered !== null)) {
      guestIds.add(cost.id);
      if (guestsChanged) keepIds.add(cost.id);
    }
  }
  const groups = plan.costs.map((cost) => {
    const eligible = protectedCost(cost, now)
      ? cost.options.filter((option) => option.id === cost.selection)
      : cost.options;
    const choices = eligible.flatMap((option) => {
      const known = lineTotal(option);
      if (known === null || (guestIds.has(cost.id) && (option.guestsCovered ?? 0) < plan.brief.guests)) return [];
      return [{ id: option.id as string | null, spend: known, unknown: option.additionalFees === null }];
    });
    if (cost.optional && !keepIds.has(cost.id) && (!protectedCost(cost, now) || cost.selection === null)) choices.push({ id: null, spend: 0, unknown: false });
    return { cost, choices, linkedActivities: plan.activities.filter((row) => row.active && row.costId === cost.id).length };
  });
  const combinations = groups.reduce((count, entry) => Math.min(Number.MAX_SAFE_INTEGER, count * entry.choices.length), 1);
  const floor = groups.reduce((sum, group) => sum + (group.choices.length ? Math.min(...group.choices.map((option) => option.spend)) : 0), 0);
  const stats: SearchStats = { explored: 0, combinations, validated: 0, floor, minimumBudget: minimumBudget(floor, plan.brief.reserveBps), gap: Math.max(0, floor - limit), allowance: limit };
  if (!combinations) return {
    ...stats, floor: 0, gap: 0, minimumBudget: null, status: "no-solution",
    reason: "At least one required cost has no eligible supplied option.",
    affectedIds: groups.filter((group) => !group.choices.length).map((group) => group.cost.id),
  };
  if (floor > limit) return { ...stats, status: "known-floor", reason: "Even the lowest eligible entered prices exceed the spending allowance." };
  const suffix = [{ minimum: 0, maximum: 0, combinations: 1 }];
  for (const group of [...groups].reverse()) {
    const prices = group.choices.map((choice) => choice.spend);
    suffix.unshift({
      minimum: suffix[0].minimum + Math.min(...prices),
      maximum: suffix[0].maximum + Math.max(...prices),
      combinations: Math.min(Number.MAX_SAFE_INTEGER, suffix[0].combinations * group.choices.length),
    });
  }
  if (combinations > MAX_COMBINATIONS) {
    let nodes = 0;
    function countAffordable(index: number, spend: number): number {
      if (++nodes > 8 * MAX_COMBINATIONS) return MAX_COMBINATIONS + 1;
      if (spend + suffix[index].minimum > limit) return 0;
      if (spend + suffix[index].maximum <= limit) return suffix[index].combinations;
      let count = 0;
      for (const choice of groups[index].choices) {
        count += countAffordable(index + 1, spend + choice.spend);
        if (count > MAX_COMBINATIONS) break;
      }
      return count;
    }
    if (countAffordable(0, 0) > MAX_COMBINATIONS) {
      return { ...stats, status: "unknown", reason: "Too many alternatives remain within the spending allowance for the bounded search. Narrow the catalog and retry." };
    }
  }

  const choices: Choices = Object.create(null);
  const best = new Map<RecoveryStrategy, { candidate: RecoveryCandidate; score: CandidateScore }>();
  let unknown = false;
  let timingSolves = 0;
  let timingUnknown = false;
  const uncertainCapacity = new Set<string>();
  const guestTargets = guestsChanged ? [...guestIds, ...guestActivities.map((row) => row.id)] : [];
  function visit(index: number, spend: number, uncertain: boolean, dropped: number, cancelled: number, changed: number) {
    const lowestSpend = spend + suffix[index].minimum;
    const bestPossible: CandidateScore = [dropped, cancelled, 0, changed, lowestSpend];
    if (lowestSpend > limit || best.size === recoveryStrategies.length &&
        recoveryStrategies.every((policy) => !beats(policy, bestPossible, best.get(policy)!.score))) {
      stats.explored = Math.min(Number.MAX_SAFE_INTEGER, stats.explored + suffix[index].combinations);
      return;
    }
    if (index === groups.length) {
      stats.explored = Math.min(Number.MAX_SAFE_INTEGER, stats.explored + 1);
      stats.validated += 1;
      try {
        let candidate = selectOptions(plan, choices, now);
        let issues = validate(candidate);
        let scheduleMoves: TimingChange[] = [];
        const frozen = timingScope(plan, candidate, issues.filter((issue) => issue.severity === "blocker"));
        if (frozen) {
          if (timingSolves >= MAX_TIMING_SOLVES) { timingUnknown = true; return; }
          timingSolves += 1;
          const schedule = analyseSchedule(candidate, now, frozen);
          if (schedule.status !== "ready") { timingUnknown = true; return; }
          scheduleMoves = schedule.moves;
          candidate = moveActivities(candidate, scheduleMoves);
          issues = validate(candidate);
        }
        if (issues.some((issue) => issue.severity === "blocker")) return;
        if (options.previousGuests !== undefined && plan.brief.guests > options.previousGuests) {
          const allGuestProgram = candidate.activities.filter((row) => row.active && row.coversGuests);
          const relevantActivities = new Set(allGuestProgram.map((row) => row.id));
          const relevantResources = new Set(allGuestProgram.flatMap((row) => row.resourceIds));
          const unverified = issues.filter((issue) =>
            (issue.ruleId === "unverified-capacity" && issue.entityIds.some((id) => relevantResources.has(id))) ||
            (issue.ruleId === "unverified-occupancy" && issue.entityIds.some((id) => relevantActivities.has(id))));
          if (unverified.length) {
            unverified.flatMap((issue) => issue.entityIds).forEach((id) => uncertainCapacity.add(id));
            return;
          }
        }
        if (uncertain) { unknown = true; return; }
        const next = recoveryCandidate(plan, candidate, choices, spend, limit, scheduleMoves);
        const score: CandidateScore = [next.cancelledActivities.length, next.cancelledCosts.length,
          next.movedActivities.length, next.changedCosts.length, next.spend];
        for (const strategy of recoveryStrategies) {
          const current = best.get(strategy);
          if (!current || beats(strategy, score, current.score)) best.set(strategy, { candidate: next, score });
        }
      } catch {
        // The supplied option has inconsistent linked effects.
      }
      return;
    }
    const group = groups[index];
    for (const choice of group.choices) {
      choices[group.cost.id] = choice.id;
      const switched = group.cost.selection !== choice.id;
      const cancel = switched && choice.id === null;
      visit(index + 1, spend + choice.spend, uncertain || choice.unknown,
        dropped + (cancel ? group.linkedActivities : 0), cancelled + Number(cancel), changed + Number(switched));
    }
  }
  visit(0, 0, false, 0, 0, 0);
  const strategy = options.strategy ?? "preserve-program";
  const selected = best.get(strategy)?.candidate;
  if (selected) {
    const byChoices = new Map<string, RecoveryCandidate>();
    for (const policy of recoveryStrategies) {
      const next = best.get(policy)!.candidate;
      const previous = byChoices.get(next.optionSet);
      if (previous) previous.strategies.push(policy);
      else byChoices.set(next.optionSet, {
        ...next, strategies: [policy],
        affectedIds: impact(selectOptions(plan, next.choices, now), [...next.changedCosts, ...next.movedActivities, ...guestTargets]),
      });
    }
    const candidates = [...byChoices.values()];
    return { ...stats, ...byChoices.get(selected.optionSet)!, strategy, candidates, status: "candidate" };
  }
  if (uncertainCapacity.size) return {
    ...stats, status: "unknown", reason: "A guest increase needs verified capacity and, where required, total occupancy for the affected activities.",
    affectedIds: [...uncertainCapacity],
  };
  if (timingUnknown) return { ...stats, status: "unknown", reason: "No verified schedule was found within the bounded resource-order search. Review the affected timing or provide another option." };
  if (unknown) return { ...stats, status: "unknown", reason: "A potentially viable combination has unknown fees. Confirm them before applying a recovery." };
  return { ...stats, status: "no-solution", reason: "The examined combinations cannot satisfy the active schedule, checklist, and budget constraints together." };
}

export function provisionalTimingActivityIds(plan: Content) {
  const sourced = new Set(plan.costs.flatMap((cost) => selectedOption(cost)?.timing.map(({ activityId }) => activityId) ?? []));
  return plan.activities.filter(({ id, active }) => active && !sourced.has(id)).map(({ id }) => id);
}

export function applyPatch(base: Content, revision: string, patch: Patch, now: string, supported?: Extract<SearchResult, { status: "candidate" }>,
  { provisionalTiming = false }: { provisionalTiming?: boolean } = {}) {
  if (patch.baseRevision !== revision) throw new Error("Workhorse returned a stale revision.");
  const choices = Object.create(null) as Choices;
  const remaining: Exclude<Operation, { op: "select" }>[] = [];
  const touched = new Set<string>();
  const provisionalIds = provisionalTiming ? new Set(provisionalTimingActivityIds(base)) : undefined;
  for (const operation of patch.operations) {
    const id = "id" in operation ? operation.id :
      operation.op === "put-activity" ? operation.activity.id :
        operation.op === "put-task" ? operation.task.id : operation.risk.id;
    if (touched.has(id)) throw new Error(`Multiple operations target ${id}.`);
    touched.add(id);
    if (provisionalIds && (operation.op !== "put-activity" || !provisionalIds.has(id))) {
      throw new Error("Pre-audit correction may only change timing for existing active work without supplied booking times.");
    }
    if (operation.op === "select") choices[id] = operation.optionId;
    else remaining.push(operation);
  }
  if (supported) {
    const expected = base.costs.filter((row) => row.selection !== supported.choices[row.id]);
    if (Object.keys(choices).length !== expected.length || expected.some((cost) => choices[cost.id] !== supported.choices[cost.id])) {
      throw new Error("Workhorse did not use the verified selection changes.");
    }
  } else if (Object.keys(choices).length) {
    throw new Error("An initial correction cannot change supplied or proposed prices and selections.");
  }
  const plan = supported ? applyRecoverySelections(base, supported, now) : selectOptions(base, choices, now);
  const affected = new Set(supported?.affectedIds);
  const scopedRiskLinks = new Set(affected);
  for (const operation of remaining) {
    if (operation.op === "put-task" && !plan.tasks.some((row) => row.id === operation.task.id) && operation.task.linkedIds.every((id) => affected.has(id))) {
      scopedRiskLinks.add(operation.task.id);
    }
  }
  for (const operation of remaining) {
    if (operation.op === "set-allocation") {
      const cost = plan.costs.find((row) => row.id === operation.id);
      const option = cost && selectedOption(cost);
      const source = option && plan.evidence.find((row) => row.id === option.evidenceId);
      if (supported || !cost || protectedCost(cost, now) || !option || option.quantity !== 1 || option.additionalFees !== null ||
          source?.kind !== "estimate" || source.source !== "Workhorse planning allocation") {
        throw new Error("Only uncommitted provisional allocations from this planner can be revised.");
      }
      option.allInUnitPrice = operation.amount;
    } else if (operation.op === "put-activity") {
      const row = operation.activity;
      const old = base.activities.find((entry) => entry.id === row.id);
      if (supported) throw new Error("Recovery schedule changes must come from supplied option effects.");
      const linkedCost = old?.costId && base.costs.find((entry) => entry.id === old.costId);
      if (!provisionalTiming && linkedCost && protectedCost(linkedCost, now)) throw new Error(`The activity ${old.label} belongs to a protected commitment.`);
      if (provisionalTiming && old && (old.label !== row.label || old.kind !== row.kind || old.active !== row.active || old.people !== row.people)) {
        throw new Error("Pre-audit correction must preserve the identity, purpose and coverage of every activity.");
      }
      if (old && (old.required !== row.required || old.coversGuests !== row.coversGuests || old.costId !== row.costId || (!old.active && row.active))) {
        throw new Error(`The activity ${old.label} has protected scope.`);
      }
      const index = plan.activities.findIndex((entry) => entry.id === row.id);
      if (index === -1) plan.activities.push(row);
      else plan.activities[index] = row;
    } else if (operation.op === "put-task") {
      const row = operation.task;
      const index = plan.tasks.findIndex((entry) => entry.id === row.id);
      const existing = plan.tasks[index];
      if (row.status !== "open" || (existing && existing.status !== "open")) throw new Error("Workhorse may only create and edit open tasks.");
      if (supported) {
        const allowed = row.linkedIds.every((id) => affected.has(id)) && (!existing || existing.linkedIds.every((id) => affected.has(id)));
        if (!allowed || (existing && JSON.stringify(existing.linkedIds) !== JSON.stringify(row.linkedIds))) {
          throw new Error("Recovery task changes must stay within the affected work.");
        }
        const catalogFollowup = plan.costs.some((cost) => row.linkedIds.includes(cost.id) && selectedOption(cost)?.followup);
        if (catalogFollowup && existing && (existing.owner !== row.owner || existing.due !== row.due || existing.criterion !== row.criterion || existing.deadlineKind !== row.deadlineKind)) {
          throw new Error("Catalog-defined follow-up details are protected.");
        }
      }
      if (index === -1) plan.tasks.push(row);
      else plan.tasks[index] = row;
    } else if (operation.op === "supersede-task") {
      const task = plan.tasks.find((entry) => entry.id === operation.id);
      if (!task || task.status === "done" || supported) throw new Error("Task supersession is unsupported for this operation.");
      task.status = "superseded";
    } else {
      const row = operation.risk;
      const index = plan.risks.findIndex((entry) => entry.id === row.id);
      const existing = plan.risks[index];
      if (supported && [...row.linkedIds, ...(existing?.linkedIds ?? [])].some((id) => !scopedRiskLinks.has(id))) {
        throw new Error("Recovery risks and their existing links must stay within the affected work.");
      }
      if (index === -1) plan.risks.push(row);
      else plan.risks[index] = row;
    }
  }
  return contentSchema.parse(plan);
}
