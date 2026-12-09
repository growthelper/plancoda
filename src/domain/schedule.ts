import { protectedCost, selectedOption } from "./money";
import type { Activity, Content, Draft } from "./schema";
import { validate } from "./validate";

type TimingLink = { from: string; to: string; buffer: number; resourceId: string | null };
type Bounds = { earliest: number; latest: number };
type StartConstraint = { from: string; to: string; lag: number };
type DurationRange = { min: number; max: number };
type FlexibleTiming = { durations: ReadonlyMap<string, DurationRange>; ends: ReadonlyMap<string, Bounds> };
type ScheduleMove = { id: string; start: number; end: number };
type Slot = Bounds & { id: string; slack: number };
type Solved = { criticalPath: string[]; earliestFinish: number; slots: Slot[]; moves: ScheduleMove[]; resourceOrder: TimingLink[] };
export type ScheduleAnalysis =
  | (Solved & { status: "ready"; ordersExamined: number })
  | { status: "inconclusive"; reason: string; affectedIds: string[]; ordersExamined: number };

const MAX_ORDER_SEARCH_NODES = 768;
const MAX_DRAFT_RESOURCE_ASSIGNMENTS = 32;
const duration = (row: Activity) => row.end - row.start;

// A relative execution task shared by multiple activities needs a common minute.
// Its start constraints may point backwards in the resource order, so close the
// difference constraints rather than pretending they are precedence edges.
function synchroniseBounds(bounds: Map<string, Bounds>, constraints: StartConstraint[]) {
  for (let pass = 0; pass < bounds.size; pass += 1) {
    let changed = false;
    for (const { from, to, lag } of constraints) {
      const a = bounds.get(from)!;
      const b = bounds.get(to)!;
      const earliest = Math.max(b.earliest, a.earliest + lag);
      const latest = Math.min(a.latest, b.latest - lag);
      if (earliest !== b.earliest || latest !== a.latest) changed = true;
      b.earliest = earliest;
      a.latest = latest;
      if (a.earliest > a.latest || b.earliest > b.latest) return false;
    }
    if (!changed) return true;
  }
  return false; // A positive cycle or incompatible timing bounds.
}

function projectTimes(bounds: ReadonlyMap<string, Bounds>, constraints: StartConstraint[], preferences: [string, number][]) {
  const times = new Map(preferences.map(([id, value]) => {
    const { earliest, latest } = bounds.get(id)!;
    return [id, Math.max(earliest, Math.min(latest, value))];
  }));
  for (let pass = 0; pass < bounds.size; pass += 1) {
    let changed = false;
    for (const { from, to, lag } of constraints) {
      const next = times.get(from)! + lag;
      if (next <= times.get(to)!) continue;
      times.set(to, next);
      changed = true;
    }
    if (!changed) break;
  }
  return constraints.every(({ from, to, lag }) => times.get(to)! >= times.get(from)! + lag) &&
    [...bounds].every(([id, { latest }]) => times.get(id)! <= latest) ? times : null;
}

function solveFlexibleOrder(order: Activity[], inbound: ReadonlyMap<string, ReadonlyMap<string, TimingLink>>,
  limits: ReadonlyMap<string, Bounds>, resourceOrder: TimingLink[], sharedExecution: string[][], timing: FlexibleTiming):
  { solution: Solved } | { conflicts: string[] } {
  // Separate start and end variables allow duration bounds and resource dependencies to hold together.
  const endKey = (id: string) => `end:${id}`;
  const bounds = new Map<string, Bounds>();
  const preferences: [string, number][] = [];
  const constraints: StartConstraint[] = [];
  const conflicts = order.map(({ id }) => id);
  for (const row of order) {
    const end = endKey(row.id);
    const { min, max } = timing.durations.get(row.id) ?? { min: duration(row), max: duration(row) };
    bounds.set(row.id, { ...limits.get(row.id)! });
    bounds.set(end, { ...timing.ends.get(row.id)! });
    preferences.push([row.id, row.start], [end, row.end]);
    constraints.push({ from: row.id, to: end, lag: min }, { from: end, to: row.id, lag: -max });
    for (const edge of inbound.get(row.id)!.values()) {
      constraints.push({ from: endKey(edge.from), to: row.id, lag: edge.buffer });
    }
  }
  // An execution task has a common minute when every linked start is at or before every linked end.
  for (const ids of sharedExecution) for (const from of ids) for (const to of ids) {
    if (from !== to) constraints.push({ from, to: endKey(to), lag: 0 });
  }
  if (!synchroniseBounds(bounds, constraints)) return { conflicts };
  const times = projectTimes(bounds, constraints, preferences);
  if (!times) return { conflicts };

  const moves = order.flatMap((row) => {
    const start = times.get(row.id)!;
    const end = times.get(endKey(row.id))!;
    return start === row.start && end === row.end ? [] : [{ id: row.id, start, end }];
  });
  const earliestFinish = Math.max(...order.map(({ id }) => bounds.get(endKey(id))!.earliest));
  const criticalPath = [order.find(({ id }) => bounds.get(endKey(id))!.earliest === earliestFinish)!.id];
  for (;;) {
    const next = criticalPath[0];
    const predecessor = [...inbound.get(next)!.values()].find(({ from, buffer }) =>
      bounds.get(endKey(from))!.earliest + buffer === bounds.get(next)!.earliest);
    if (!predecessor) break;
    criticalPath.unshift(predecessor.from);
  }
  return { solution: { criticalPath, earliestFinish, moves, resourceOrder,
    slots: order.map(({ id }) => {
      const { earliest, latest } = bounds.get(id)!;
      return { id, earliest, latest, slack: latest - earliest };
    }),
  } };
}

function solveOrder(
  order: Activity[], dependencies: ReadonlyMap<string, TimingLink[]>, limits: ReadonlyMap<string, Bounds>, exclusive: ReadonlySet<string>, sharedExecution: string[][],
  flexibleTiming?: FlexibleTiming,
): { solution: Solved } | { conflicts: string[] } {
  const resourceOrder: TimingLink[] = [];
  const previousUse = new Map<string, string>();
  const inbound = new Map(order.map(({ id }) => [id, new Map(dependencies.get(id)!.map((edge) => [edge.from, edge]))]));
  for (const row of order) {
    for (const resourceId of row.resourceIds) {
      if (!exclusive.has(resourceId)) continue;
      const from = previousUse.get(resourceId);
      if (from && from !== row.id) {
        const edge = { from, to: row.id, buffer: 0, resourceId };
        resourceOrder.push(edge);
        if (!inbound.get(row.id)!.has(from)) inbound.get(row.id)!.set(from, edge);
      }
      previousUse.set(resourceId, row.id);
    }
  }
  if (flexibleTiming) return solveFlexibleOrder(order, inbound, limits, resourceOrder, sharedExecution, flexibleTiming);
  const bounds = new Map(order.map(({ id }) => [id, { ...limits.get(id)! }]));
  const lengths = new Map(order.map((row) => [row.id, duration(row)]));
  const driving = new Map<string, string>();
  for (const { id } of order) {
    const bound = bounds.get(id)!;
    for (const edge of inbound.get(id)!.values()) {
      const available = bounds.get(edge.from)!.earliest + lengths.get(edge.from)! + edge.buffer;
      if (available > bound.earliest || (available === bound.earliest && !driving.has(id))) {
        bound.earliest = available;
        driving.set(id, edge.from);
      }
    }
  }
  for (const { id } of [...order].reverse()) {
    const bound = bounds.get(id)!;
    for (const edge of inbound.get(id)!.values()) {
      const predecessor = bounds.get(edge.from)!;
      predecessor.latest = Math.min(predecessor.latest, bound.latest - lengths.get(edge.from)! - edge.buffer);
    }
  }
  const conflicts = order.filter(({ id }) => bounds.get(id)!.earliest > bounds.get(id)!.latest).map(({ id }) => id);
  if (conflicts.length) return { conflicts };

  const constraints: StartConstraint[] = [];
  if (sharedExecution.length) {
    for (const edges of inbound.values()) for (const edge of edges.values()) {
      constraints.push({ from: edge.from, to: edge.to, lag: lengths.get(edge.from)! + edge.buffer });
    }
    // Pairwise intersection is sufficient for a common point in closed intervals.
    for (const ids of sharedExecution) for (const from of ids) for (const to of ids) {
      if (from !== to) constraints.push({ from, to, lag: -lengths.get(to)! });
    }
    if (!synchroniseBounds(bounds, constraints)) return { conflicts: [...new Set(sharedExecution.flat())] };
    // Keep the displayed driving chain acyclic: only precedence/resource edges.
    driving.clear();
    for (const { id } of order) for (const edge of inbound.get(id)!.values()) {
      if (!driving.has(id) && bounds.get(edge.from)!.earliest + lengths.get(edge.from)! + edge.buffer === bounds.get(id)!.earliest) {
        driving.set(id, edge.from);
      }
    }
  }

  // All latest bounds form a feasible vector, so projecting clamped preferences cannot exceed it.
  const starts = constraints.length ? projectTimes(bounds, constraints, order.map(({ id, start }) => [id, start])) : new Map<string, number>();
  if (!starts) return { conflicts: [...new Set(sharedExecution.flat())] };
  const moves: ScheduleMove[] = [];
  let earliestFinish = 0;
  let endpoint = order[0].id;
  for (const row of order) {
    const { earliest, latest } = bounds.get(row.id)!;
    let start = starts.get(row.id) ?? Math.max(earliest, Math.min(latest, row.start));
    for (const edge of inbound.get(row.id)!.values()) {
      start = Math.max(start, starts.get(edge.from)! + lengths.get(edge.from)! + edge.buffer);
    }
    starts.set(row.id, start);
    if (start !== row.start) moves.push({ id: row.id, start, end: start + duration(row) });
    if (earliest + duration(row) > earliestFinish) {
      earliestFinish = earliest + duration(row);
      endpoint = row.id;
    }
  }
  const criticalPath = [endpoint];
  while (driving.has(criticalPath[0])) criticalPath.unshift(driving.get(criticalPath[0])!);
  return { solution: {
    criticalPath, earliestFinish, moves, resourceOrder,
    slots: order.map(({ id }) => {
      const { earliest, latest } = bounds.get(id)!;
      return { id, earliest, latest, slack: latest - earliest };
    }),
  } };
}

/** Pin sourced times and commitments, find resource orders, then solve difference constraints for each order. */
export function analyseSchedule(plan: Content, now: string, frozen: ReadonlySet<string> = new Set(),
  { provisional = false, relativeExecution = [], durationRanges = [] }: {
    provisional?: boolean;
    relativeExecution?: string[][];
    durationRanges?: NonNullable<NonNullable<Draft["timing"]>["durations"]>;
  } = {}): ScheduleAnalysis {
  const rows = plan.activities.filter((row) => row.active)
    .sort((left, right) => left.start - right.start || left.end - right.end || left.id.localeCompare(right.id));
  const activities = new Map(rows.map((row) => [row.id, row]));
  const resources = new Set(plan.resources.map((row) => row.id));
  const sharedExecution = relativeExecution.map((ids) => [...new Set(ids.filter((id) => activities.has(id)))])
    .filter((ids) => ids.length > 1);
  let ordersExamined = 0;
  const failed = (reason: string, affectedIds: string[]): ScheduleAnalysis => ({ status: "inconclusive", reason, affectedIds, ordersExamined });
  if (!rows.length) return failed("There are no active activities to schedule.", []);
  if (rows.length !== activities.size) return failed("Active activity identifiers must be unique.", []);
  const invalid = rows.filter((row) => duration(row) <= 0 || row.after.some((dependency) => !activities.has(dependency.id)) ||
    row.resourceIds.some((resource) => !resources.has(resource)));
  if (invalid.length) return failed("Resolve missing active links and nonpositive durations before solving timing.", invalid.map((row) => row.id));
  const costs = new Map(plan.costs.map((row) => [row.id, row]));
  const ranges = new Map<string, DurationRange>();
  for (const { id, min, max } of durationRanges) {
    const row = activities.get(id);
    if (!row) continue;
    const preferred = duration(row);
    if (ranges.has(id) || !Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max > 1440 || preferred < min || preferred > max) {
      return failed("A proposed duration range must contain its preferred duration and appear only once per activity.", [id]);
    }
    const cost = row.costId ? costs.get(row.costId) : undefined;
    const sourced = cost && selectedOption(cost)?.timing.some((timing) => timing.activityId === id);
    if (sourced || frozen.has(id) || (cost && !provisional && protectedCost(cost, now))) continue;
    ranges.set(id, { min, max });
  }
  const minDuration = (row: Activity) => ranges.get(row.id)?.min ?? duration(row);
  const exclusive = new Set(plan.resources.filter((row) => row.exclusive).map((row) => row.id));
  const accessMinutes = plan.brief.accessEnd - plan.brief.accessStart;
  for (const id of exclusive) {
    const uses = rows.filter((row) => row.resourceIds.includes(id));
    const needed = uses.reduce((sum, row) => sum + minDuration(row), 0);
    if (needed > accessMinutes) return failed(
      `Exclusive resource ${id} needs ${needed} minutes in a ${accessMinutes}-minute access window.`, uses.map((row) => row.id),
    );
  }

  const inbound = new Map(rows.map((row) => [row.id, new Map<string, TimingLink>()]));
  function link(from: string, to: string, buffer: number) {
    const existing = inbound.get(to)!.get(from);
    if (!existing || existing.buffer < buffer) inbound.get(to)!.set(from, { from, to, buffer, resourceId: null });
  }
  for (const row of rows) for (const edge of row.after) link(edge.id, row.id, edge.buffer);
  const venue = plan.resources[0]?.id;
  const programs = rows.filter((row) => row.kind === "program");
  const programIds = new Set(programs.map((row) => row.id));
  function ancestors(ids: string[]) {
    const visited = new Set(ids);
    for (const id of visited) for (const before of inbound.get(id)!.keys()) visited.add(before);
    return visited;
  }
  const programAncestors = ancestors([...programIds]);
  const setup = rows.filter((row) => row.kind === "setup" && row.resourceIds.includes(venue))
    .sort((left, right) => Number(provisional && right.required) - Number(provisional && left.required) || left.end - right.end)
    .find((row) => ![...ancestors([row.id])].some((id) => programIds.has(id)));
  const teardown = rows.findLast((row) => row.kind === "teardown" && row.resourceIds.includes(venue) && !programAncestors.has(row.id));
  for (const row of programs) {
    if (setup) link(setup.id, row.id, 0);
    if (teardown) link(row.id, teardown.id, 0);
  }
  const dependencies = new Map([...inbound].map(([id, links]) => [id, [...links.values()]]));
  const preferred: Activity[] = [];
  const scheduled = new Set<string>();
  function ready(row: Activity) {
    return !scheduled.has(row.id) && dependencies.get(row.id)!.every((edge) => scheduled.has(edge.from));
  }
  for (;;) {
    const next = rows.find(ready);
    if (!next) break;
    preferred.push(next);
    scheduled.add(next.id);
  }
  if (preferred.length !== rows.length) {
    return failed("Predecessors or venue setup and clearance requirements form a cycle.", rows.filter(({ id }) => !scheduled.has(id)).map(({ id }) => id));
  }

  const limits = new Map(rows.map((row) => [row.id, { earliest: plan.brief.accessStart, latest: plan.brief.accessEnd - minDuration(row) }]));
  const flexibleTiming = [...ranges.values()].some(({ min, max }) => min !== max) ? {
    durations: ranges,
    ends: new Map(rows.map((row) => [row.id, { earliest: plan.brief.accessStart + minDuration(row), latest: plan.brief.accessEnd }])),
  } : undefined;
  function constrain(id: string, earliest: number, latest: number) {
    const bound = limits.get(id);
    if (bound) {
      bound.earliest = Math.max(bound.earliest, earliest);
      bound.latest = Math.min(bound.latest, latest);
    }
  }
  for (const row of rows) {
    if (frozen.has(row.id)) constrain(row.id, row.start, row.start);
    const cost = row.costId ? costs.get(row.costId) : undefined;
    if (!cost) continue;
    if (!provisional && protectedCost(cost, now)) constrain(row.id, row.start, row.start);
    const timing = selectedOption(cost)?.timing.find((entry) => entry.activityId === row.id);
    if (timing) {
      if (timing.end - timing.start !== duration(row)) return failed("A selected option specifies a different activity duration.", [row.id]);
      constrain(row.id, timing.start, timing.start);
    }
  }
  for (const task of plan.tasks.filter((row) => row.status !== "superseded")) {
    for (const id of task.linkedIds) {
      const activity = activities.get(id);
      if (!activity) continue;
      const kind = task.deadlineKind ?? "prepare";
      if (kind === "prepare") constrain(id, task.due, Infinity);
      if (kind === "execute") {
        constrain(id, task.due - (ranges.get(id)?.max ?? duration(activity)), task.due);
        const bound = flexibleTiming?.ends.get(id);
        if (bound) bound.earliest = Math.max(bound.earliest, task.due);
      }
      if (kind === "complete") {
        constrain(id, -Infinity, task.due - minDuration(activity));
        const bound = flexibleTiming?.ends.get(id);
        if (bound) bound.latest = Math.min(bound.latest, task.due);
      }
    }
  }
  for (const rule of plan.brief.requirements) {
    if (rule.kind === "start-after") constrain(rule.targetId, rule.minute, Infinity);
    if (rule.kind === "start-by") constrain(rule.targetId, -Infinity, rule.minute);
  }
  const impossible = rows.filter(({ id }) => limits.get(id)!.earliest > limits.get(id)!.latest);
  if (impossible.length) return failed("A fixed start, task deadline, or duration conflicts with the venue window.", impossible.map(({ id }) => id));

  const usedResources = new Map(rows.map(({ id, resourceIds }) => [id, [...new Set(resourceIds.filter((resourceId) => exclusive.has(resourceId)))]]));
  const tried = new Set<string>();
  const best: { solution: Solved | null } = { solution: null };
  let rank = [Infinity, Infinity, Infinity];
  let conflicts: string[] = [];
  function evaluate(order: Activity[]) {
    const signature = [...exclusive].map((resourceId) =>
      order.filter((row) => usedResources.get(row.id)!.includes(resourceId)).map((row) => row.id).join(",")).join("|");
    if (tried.has(signature)) return;
    tried.add(signature);
    ordersExamined += 1;
    const result = solveOrder(order, dependencies, limits, exclusive, sharedExecution, flexibleTiming);
    if ("conflicts" in result) {
      if (!conflicts.length) conflicts = result.conflicts;
      return;
    }
    const next = result.solution;
    const displacement = next.moves.reduce((sum, move) => {
      const original = activities.get(move.id)!;
      return sum + Math.abs(move.start - original.start) + Math.abs(move.end - move.start - duration(original));
    }, 0);
    const values = [next.moves.length, displacement, next.earliestFinish];
    const first = values.findIndex((value, index) => value !== rank[index]);
    if (first >= 0 && values[first] < rank[first]) {
      best.solution = next;
      rank = values;
    }
  }
  evaluate(preferred);

  if (rank[0] !== 0 && exclusive.size) {
    // Earliest starts are lower bounds for any completion of a partial order.
    scheduled.clear();
    const order: Activity[] = [];
    const resourceFinish = new Map<string, number>();
    const finish = new Map<string, number>();
    let nodes = 0;
    const byDeadline = [...rows].sort((left, right) => limits.get(left.id)!.latest - limits.get(right.id)!.latest);
    function visit() {
      if (nodes >= MAX_ORDER_SEARCH_NODES || rank[0] === 0) return;
      nodes += 1;
      if (order.length === rows.length) { evaluate(order); return; }
      for (const row of byDeadline.filter(ready)) {
        const bound = limits.get(row.id)!;
        let earliest = bound.earliest;
        for (const edge of dependencies.get(row.id)!) earliest = Math.max(earliest, finish.get(edge.from)! + edge.buffer);
        const used = usedResources.get(row.id)!;
        for (const resourceId of used) earliest = Math.max(earliest, resourceFinish.get(resourceId) ?? 0);
        if (earliest > bound.latest) continue;
        const prior = used.map((resourceId) => resourceFinish.get(resourceId));
        const end = earliest + minDuration(row);
        for (const resourceId of used) resourceFinish.set(resourceId, end);
        finish.set(row.id, end);
        scheduled.add(row.id);
        order.push(row);
        visit();
        order.pop();
        scheduled.delete(row.id);
        finish.delete(row.id);
        used.forEach((resourceId, index) => {
          const previous = prior[index];
          if (previous === undefined) resourceFinish.delete(resourceId);
          else resourceFinish.set(resourceId, previous);
        });
        if (nodes >= MAX_ORDER_SEARCH_NODES || rank[0] === 0) break;
      }
    }
    visit();
  }
  return best.solution
    ? { ...best.solution, status: "ready", ordersExamined }
    : failed(sharedExecution.length ? "No tested resource order fits access, fixed starts, shared execution windows, and other timing bounds." :
      "No tested resource order fits the access, fixed starts, and other timing bounds.", conflicts);
}

/** Assign proposed work within authoritative windows before it is presented for review. */
export function scheduleDraft(plan: Content, timing: NonNullable<Draft["timing"]>, now: string) {
  const deadlines = new Map(timing.deadlines.map((row) => [row.id, row.leadMinutes]));
  const relative = plan.tasks.filter((row) => row.status === "open" && deadlines.has(row.id));
  const choices = timing.resources.filter(({ id }) => plan.activities.some((row) => row.id === id && row.active));
  const fixedTasks = plan.tasks.filter((row) => !relative.includes(row));
  const relativeExecution = relative.filter((row) => row.deadlineKind === "execute").map((row) => row.linkedIds);
  const assigned = new Map<string, string[]>();
  let assignments = 0;
  let failure: Extract<ScheduleAnalysis, { status: "inconclusive" }> | undefined;
  let best: { content: Content; blockers: number } | undefined;

  function withDeadlines(content: Content, moves: ScheduleMove[] = []) {
    const relocated = new Map(moves.map(({ id, start, end }) => [id, { start, end }]));
    const activities = content.activities.map((row) => ({ ...row, ...relocated.get(row.id) }));
    const active = new Map(activities.filter((row) => row.active).map((row) => [row.id, row]));
    const tasks = plan.tasks.map((row) => {
      const lead = deadlines.get(row.id);
      if (lead === undefined || row.status !== "open") return row;
      const work = row.linkedIds.flatMap((id) => active.get(id) ?? []);
      const due = row.deadlineKind === "complete" ?
        (work.length ? Math.max(...work.map(({ end }) => end)) : plan.brief.accessEnd) :
        row.deadlineKind === "execute" ?
          (work.length ? Math.max(...work.map(({ start }) => start)) : plan.brief.accessStart) :
          (work.length ? Math.min(...work.map(({ start }) => start)) : plan.brief.accessStart) - lead;
      return { ...row, due };
    });
    return { ...content, activities, tasks };
  }

  function visit(index: number) {
    if (assignments >= MAX_DRAFT_RESOURCE_ASSIGNMENTS || best?.blockers === 0) return;
    const choice = choices[index];
    if (choice) {
      for (const resources of choice.choices) {
        assigned.set(choice.id, resources);
        visit(index + 1);
      }
      assigned.delete(choice.id);
      return;
    }
    assignments += 1;
    const assignedPlan = { ...plan, tasks: fixedTasks, activities: plan.activities.map((row) => {
      const resources = assigned.get(row.id);
      return resources ? { ...row, resourceIds: resources } : row;
    }) };
    const solved = analyseSchedule(assignedPlan, now, new Set(), { provisional: true, relativeExecution, durationRanges: timing.durations });
    if (solved.status !== "ready") {
      failure ??= solved;
      return;
    }
    const content = withDeadlines(assignedPlan, solved.moves);
    const blockers = validate(content).filter((issue) => issue.severity === "blocker").length;
    if (!best || blockers < best.blockers) best = { content, blockers };
  }
  visit(0);
  return {
    content: best?.content ?? withDeadlines(plan), assignments, deadlines: relative.length,
    // An unfinished bounded search does not establish that the event is impossible.
    failure: best || !failure ? undefined : choices.length ?
      { ...failure, reason: `No feasible schedule in ${assignments} tested resource assignments. First conflict: ${failure.reason}` } : failure,
  };
}
