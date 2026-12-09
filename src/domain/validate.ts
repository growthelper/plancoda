import { findCycle } from "./graph";
import { lineTotal, selectedOption, totals } from "./money";
import { contentSchema, type Content, type Issue } from "./schema";

export function preparationTasks(plan: Pick<Content, "tasks">, activityId: string) {
  return plan.tasks.filter((row) => row.status !== "superseded" && (row.deadlineKind ?? "prepare") === "prepare" && row.linkedIds.includes(activityId));
}

export function validate(plan: Content) {
  const issues: Issue[] = [];
  const add = (ruleId: string, kind: Issue["kind"], entityIds: string[], observed: string, required: string, repair: string, severity: Issue["severity"] = "blocker") => {
    issues.push({ id: `check-${issues.length + 1}`, ruleId, kind, severity, entityIds: [...new Set(entityIds)].slice(0, 12), observed, required, repair });
  };
  const parsed = contentSchema.safeParse(plan);
  if (!parsed.success) {
    parsed.error.issues.slice(0, 20).forEach((issue) =>
      add("schema", "input", [], `${issue.path.join(".")}: ${issue.message}`, "A valid bounded plan", "Correct the indicated plan field."));
    return issues;
  }
  const ids = new Set<string>();
  const evidence = new Map(plan.evidence.map((row) => [row.id, row]));
  const resources = new Map(plan.resources.map((row) => [row.id, row]));
  const costs = new Map(plan.costs.map((row) => [row.id, row]));
  const activities = new Map(plan.activities.map((row) => [row.id, row]));
  const linked = new Map<string, boolean>([
    ...plan.resources.map((item) => [item.id, true] as const),
    ...plan.costs.map((item) => [item.id, item.selection !== null] as const),
    ...plan.activities.map((item) => [item.id, item.active] as const),
    ...plan.evidence.map((item) => [item.id, true] as const),
  ]);
  const active = plan.activities.filter((row) => row.active);
  const entities = [...plan.evidence, ...plan.resources, ...plan.costs, ...plan.costs.flatMap((row) => row.options), ...plan.activities, ...plan.tasks, ...plan.risks, ...plan.brief.requirements];
  for (const row of entities) {
    if (ids.has(row.id)) add("duplicate-id", "input", [row.id], `Duplicate identifier ${row.id}`, "Unique IDs across the entire plan", "Rename the duplicate and update its references.");
    ids.add(row.id);
  }

  if (plan.brief.accessStart >= plan.brief.accessEnd) {
    add("access-window", "constraint", [], "Venue access closes at or before opening", "Opening before closing", "Correct the venue access window.");
  }
  if (!plan.resources.length) add("venue-required", "schedule", [], "No venue resource", "One primary venue resource", "Supply the venue resource.");
  for (const cost of plan.costs) {
    const option = selectedOption(cost);
    const followup = option?.followup;
    if (followup && !plan.tasks.some((task) => task.status !== "superseded" && task.linkedIds.includes(cost.id) && task.owner === followup.owner && task.due === followup.due && task.criterion === followup.criterion)) {
      add("catalog-followup", "checklist", [cost.id], "The selected option’s follow-up is missing or differs from the catalog", "A task with the supplied owner, deadline and completion criterion", "Copy the option’s follow-up to an active task linked to this line.");
    }
    if ((cost.selection !== null && !option) || (cost.selection === null && (!cost.optional || cost.commitment !== "uncommitted" || cost.paid > 0))) {
      add("invalid-selection", "budget", [cost.id], "A required selection is missing or absent from the catalog", "One supplied option for each required or protected line", "Restore a supplied selection.");
    }
    if (option && lineTotal(option) !== null && cost.paid > Number(lineTotal(option))) {
      add("paid-exceeds-total", "budget", [cost.id], "Paid amount exceeds the known expense", "Paid amount within the all-in expense", "Confirm the paid amount and all fees.");
    }
    for (const candidate of cost.options) {
      if (!evidence.has(candidate.evidenceId)) add("price-source", "evidence", [cost.id, candidate.id], "No evidence for the option", "An existing evidence record", "Attach the price source.");
      if (lineTotal(candidate) === null) add("unsafe-line-total", "budget", [cost.id, candidate.id], "Quantity × price plus fees exceeds the supported amount", "Safe line total in minor units", "Enter supported quantities and amounts.");
      const seen = new Set<string>();
      for (const timing of candidate.timing) {
        const activity = activities.get(timing.activityId);
        if (activity?.costId !== cost.id || seen.has(timing.activityId) || timing.start >= timing.end) {
          add("option-timing", "schedule", [cost.id, timing.activityId], "Invalid or duplicate option-specific timing", "One valid range per activity owned by the line", "Correct the catalog timing link.");
        } else if (option?.id === candidate.id && activity.active && (activity.start !== timing.start || activity.end !== timing.end)) {
          add("selected-timing", "schedule", [cost.id, activity.id], "Activity timing differs from the selected option", "Exact supplied option timing", "Apply the selected option’s timing.");
        }
        seen.add(timing.activityId);
      }
    }
  }
  const money = totals(plan);
  if (money.headroom < 0) add("budget-headroom", "budget", [], `Over allowance by ${-money.headroom} minor units`, "Spend plus reserve within budget", "Select eligible supplied options or increase the budget.");
  if (money.unknown) add("unknown-fees", "evidence", money.lines.filter((row) => row.option.additionalFees === null).map((row) => row.cost.id), "Some active fees are unknown", "Known all-in costs for a verified budget", "Confirm the additional fees. Display known spend as a lower bound.", "warning");

  for (const row of plan.resources) {
    const source = row.capacity && evidence.get(row.capacity.evidenceId);
    if (row.capacity && !source) {
      add("capacity-source", "evidence", [row.id], "Capacity has no source", "An evidence record for the capacity and counting scope", "Supply the capacity source.");
    } else if ((!row.capacity || source?.kind === "estimate") && active.some((item) => item.coversGuests && item.resourceIds.includes(row.id))) {
      add("unverified-capacity", "evidence", [row.id], "Guest capacity has not been supplied with evidence", "Capacity verified externally with an explicit counting scope", "Confirm the venue limit with the venue.", "warning");
    }
  }
  for (const row of plan.activities) {
    if (row.end <= row.start) add("duration", "schedule", [row.id], "Activity has no positive duration", "End after start", "Set an end after the start.");
    if (row.required && !row.active) add("required-inactive", "constraint", [row.id], "Required activity is inactive", "Required activity remains scheduled", "Restore the activity.");
    if (row.costId && (!costs.has(row.costId) || (row.active && costs.get(row.costId)?.selection === null))) {
      add("activity-cost", "schedule", [row.id, row.costId], "Activity cost is missing or inactive", "Active cost for active linked work", "Restore the cost or cancel optional work.");
    }
    if (row.active && (row.start < plan.brief.accessStart || row.end > plan.brief.accessEnd)) {
      add("outside-access", "schedule", [row.id], "Scheduled outside the venue access window", "Activity and teardown inside venue access", "Move the activity inside the venue window.");
    }
    if (row.coversGuests && row.people !== null && row.people < plan.brief.guests) {
      add("guest-count", "constraint", [row.id], "Supplied occupancy is less than the guest count", "Preserve every guest for all-guest activities", "Correct the occupancy or classify the activity accurately.");
    }
    if (new Set(row.resourceIds).size !== row.resourceIds.length || new Set(row.after.map((edge) => edge.id)).size !== row.after.length) {
      add("duplicate-activity-link", "schedule", [row.id], "Duplicate resource or predecessor link", "One link to each referenced entity", "Remove repeated links.");
    }
    for (const resourceId of row.resourceIds) {
      const resource = resources.get(resourceId);
      if (!resource) {
        add("missing-resource", "schedule", [row.id, resourceId], "Referenced resource does not exist", "Allocated resources from the plan", "Assign a valid resource.");
        continue;
      }
      const capacity = resource.capacity;
      if (!row.active || !capacity || evidence.get(capacity.evidenceId)?.kind === "estimate") continue;
      const occupancy = capacity.scope === "all-persons" ? row.people : row.coversGuests ? plan.brief.guests : null;
      if ((row.coversGuests && capacity.count < plan.brief.guests) || (occupancy !== null && occupancy > capacity.count)) {
        add("capacity-limit", "constraint", [row.id, resourceId], "Supplied occupancy exceeds the sourced capacity", "Occupancy within the sourced scope", "Use an eligible layout or venue with enough capacity for every guest.");
      } else if (occupancy === null && row.kind === "program") {
        const allPersons = capacity.scope === "all-persons";
        add("unverified-occupancy", "evidence", [row.id, resourceId], allPersons ? "Staff and guest headcount is incomplete" : "Attendance for this guest activity is unverified", allPersons ? "Total occupancy for an all-persons limit" : "Guest headcount for a guest-only limit", allPersons ? "Supply headcount including crew." : "Confirm the guest count for this activity.", "warning");
      }
    }
    for (const edge of row.after) {
      const before = activities.get(edge.id);
      if (!before || (row.active && !before.active)) {
        add("inactive-predecessor", "schedule", [row.id, edge.id], "Predecessor is missing or inactive", "Active predecessors for active work", "Supply a valid dependency or cancel optional dependent work.");
      } else if (row.active && row.start < before.end + edge.buffer) {
        add("dependency-buffer", "schedule", [row.id, edge.id], "Predecessor or changeover overlaps the start", "Start at or after predecessor end plus buffer", "Adjust timing within venue access.");
      }
    }
  }
  const cycle = findCycle(active.map((row) => row.id), new Map(active.map((row) => [row.id, row.after.map((edge) => edge.id)])));
  if (cycle) add("dependency-cycle", "schedule", cycle, "The active schedule has a dependency cycle", "An acyclic schedule", "Remove the circular dependency.");
  for (const resource of plan.resources.filter((row) => row.exclusive)) {
    const slots = active.filter((row) => row.resourceIds.includes(resource.id)).sort((a, b) => a.start - b.start);
    let latest = slots[0];
    for (const row of slots.slice(1)) {
      if (row.start < latest.end) add("resource-overlap", "schedule", [resource.id, latest.id, row.id], `${resource.label} is double booked`, "Exclusive resources used by one activity at a time", "Change the timing or resource allocation.");
      if (row.end > latest.end) latest = row;
    }
  }
  const venue = plan.resources[0]?.id;
  const program = active.filter((row) => row.kind === "program");
  if (!program.length || !program.some((row) => row.coversGuests)) {
    add("program-required", "schedule", [], "No active all-guest program activity", "A timed program for the full guest count", "Schedule the main event activity.");
  } else {
    const first = Math.min(...program.map((row) => row.start));
    const last = Math.max(...program.map((row) => row.end));
    if (!active.some((row) => row.kind === "setup" && row.end <= first && row.resourceIds.includes(venue))) {
      add("setup-window", "schedule", [], "Primary venue setup is missing or late", "Setup before the first program activity", "Add or shift venue setup.");
    }
    if (!active.some((row) => row.kind === "teardown" && row.start >= last && row.resourceIds.includes(venue))) {
      add("teardown-window", "schedule", [], "Primary venue teardown is missing or early", "Teardown after the final program activity", "Add or shift venue teardown.");
    }
  }
  const supporting = new Set([...plan.evidence, ...plan.brief.requirements, ...plan.costs.flatMap((row) => row.options)].map(({ id }) => id));
  for (const item of [...plan.tasks, ...plan.risks]) {
    if (!item.linkedIds.length && !item.referenceIds?.length) {
      add("unlinked-work", "checklist", [item.id], "No operational link or supporting reference", "At least one traceable relationship", "Link the task or risk to its work or source.");
    }
    for (const target of item.referenceIds ?? []) if (!supporting.has(target)) {
      add("supporting-reference", "evidence", [item.id, target], "The supporting reference does not identify a supplied requirement, option or source", "Reference supplied evidence or requirements", "Correct the reference.");
    }
  }
  for (const item of plan.tasks) {
    for (const target of item.linkedIds) {
      const isActive = linked.get(target);
      if (isActive === undefined || (!isActive && item.status !== "superseded")) {
        add("task-link", "checklist", [item.id, target], "Task refers to missing or inactive work", "Existing links and active work for current tasks", "Revise the links or supersede the task.");
      }
      const activity = activities.get(target);
      if (item.status === "superseded" || !activity) continue;
      const kind = item.deadlineKind ?? "prepare";
      if (kind === "prepare" && item.due > activity.start) {
        add("task-deadline", "checklist", [item.id, target], "Preparation is due after the activity starts", "Preparation due by the linked activity start", "Move the deadline before the activity.");
      }
      if (kind === "execute" && (item.due < activity.start || item.due > activity.end)) {
        add("task-execution-window", "checklist", [item.id, target], "Execution is due outside the activity", "Execution deadline inside the linked activity window", "Align the execution deadline with the scheduled work.");
      }
      if (kind === "complete" && item.due < activity.end) {
        add("task-completion-deadline", "checklist", [item.id, target], "Completion is due before the activity finishes", "Completion deadline at or after the linked activity end", "Move the deadline or finish the scheduled work before it.");
      }
    }
  }
  for (const activity of program.filter((row) => row.required)) {
    if (!preparationTasks(plan, activity.id).length) add("missing-ownership", "checklist", [activity.id], "Required activity lacks a preparation owner", "At least one current preparation task", "Assign a role, actionable deadline, and completion criterion.");
  }
  const riskTargets = new Set([...linked.keys(), ...plan.tasks.map((task) => task.id), ...plan.brief.requirements.map(({ id }) => id),
    ...plan.costs.flatMap((row) => row.options.map(({ id }) => id))]);
  for (const risk of plan.risks) {
    for (const target of risk.linkedIds) if (!riskTargets.has(target)) add("risk-link", "evidence", [risk.id, target], "Risk refers to a missing entity", "A traceable risk link", "Link the risk to an existing entity.");
  }

  for (const requirement of plan.brief.requirements) {
    const activity = activities.get(requirement.targetId);
    const cost = costs.get(requirement.targetId);
    const option = cost && selectedOption(cost);
    const context = [requirement.id, requirement.targetId];
    if (requirement.kind === "keep-cost" && !option) add("keep-cost", "constraint", context, "Required spend is absent", "Retain a supplied cost option", "Restore the line.");
    if (requirement.kind === "keep-activity" && !activity?.active) add("keep-activity", "constraint", context, "Required activity is absent", "Retain the active schedule item", "Restore the activity.");
    if (requirement.kind === "start-by" && (!activity?.active || activity.start > requirement.minute)) add("start-by", "constraint", context, "Activity starts too late or is inactive", `Active start by minute ${requirement.minute}`, "Resolve the start requirement.");
    if (requirement.kind === "start-after" && (!activity?.active || activity.start < requirement.minute)) add("start-after", "constraint", context, "Activity starts too early or is inactive", `Active start at or after minute ${requirement.minute}`, "Resolve the start requirement.");
    if (requirement.kind === "guest-coverage" && (!option || option.guestsCovered === null || option.guestsCovered < plan.brief.guests)) add("guest-coverage", "constraint", context, "Selected option does not document coverage for every guest", `Covers at least ${plan.brief.guests} guests`, "Choose a supplied option that covers every guest.");
  }
  if (issues.length <= 350) return issues;
  return [...issues.filter((issue) => issue.severity === "blocker"), ...issues.filter((issue) => issue.severity === "warning")].slice(0, 350);
}

export function requiredStartWindows(brief: Content["brief"]) {
  const constraints = new Map<string, { earliest: number; latest: number }>();
  for (const row of brief.requirements) {
    if (row.kind !== "start-by" && row.kind !== "start-after") continue;
    const bound = constraints.get(row.targetId) ?? { earliest: brief.accessStart, latest: brief.accessEnd - 1 };
    if (row.kind === "start-by") bound.latest = Math.min(bound.latest, row.minute);
    else bound.earliest = Math.max(bound.earliest, row.minute);
    constraints.set(row.targetId, bound);
  }
  return [...constraints].map(([id, window]) => ({ id, ...window }));
}

export function inputConflicts(brief: Content["brief"]) {
  const conflicts: string[] = [];
  if (brief.accessStart >= brief.accessEnd) conflicts.push("Venue access must open before it closes.");
  for (const window of requiredStartWindows(brief)) {
    if (window.earliest > window.latest) conflicts.push(`${window.id} must start at or after minute ${window.earliest} and by minute ${window.latest}. These requirements conflict.`);
  }
  return conflicts;
}
