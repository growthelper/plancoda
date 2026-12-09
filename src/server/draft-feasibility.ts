import { selectedOption } from "../domain/money";
import type { Activity, Content, Draft } from "../domain/schema";
import { requiredStartWindows } from "../domain/validate";

export function draftFeasibility(
  plan: Content,
  timing: NonNullable<Draft["timing"]>,
  editableActivityIds: ReadonlySet<string>,
) {
  const active = plan.activities.filter(({ active }) => active);
  const activities = new Map(active.map((row) => [row.id, row]));
  const resources = new Map(plan.resources.map((row) => [row.id, row]));
  const evidence = new Map(plan.evidence.map((row) => [row.id, row]));
  const ranges = new Map(timing.durations?.map(({ id, min, max }) => [id, { min, max }]));
  const choices = new Map(timing.resources.map(({ id, choices }) => [id, choices]));
  const relative = new Set(timing.deadlines.map(({ id }) => id));
  const pins = new Map(plan.costs.flatMap((cost) => {
    const option = selectedOption(cost);
    return option?.timing.map(({ activityId, start, end }) => [activityId, {
      start, end, costId: cost.id, optionId: option.id,
    }] as const) ?? [];
  }));
  const requiredStarts = requiredStartWindows(plan.brief);
  const primaryVenueId = plan.resources[0]?.id ?? null;
  const required = new Set([
    ...active.filter(({ required }) => required).map(({ id }) => id),
    ...plan.brief.requirements.flatMap((rule) => rule.kind === "keep-activity" || rule.kind === "start-by" || rule.kind === "start-after" ? [rule.targetId] : []),
    ...pins.keys(),
  ]);
  // Required work still needs its full predecessor chain.
  for (const id of required) for (const dependency of activities.get(id)?.after ?? []) required.add(dependency.id);

  function eligible(row: Activity, resourceSet: string[]) {
    if (!resourceSet.length || new Set(resourceSet).size !== resourceSet.length) return false;
    return resourceSet.every((id) => {
      const resource = resources.get(id);
      if (!resource) return false;
      const { capacity } = resource;
      if (!capacity) return true;
      const source = evidence.get(capacity.evidenceId);
      if (!source) return false;
      if (source.kind === "estimate") return true;
      if (row.coversGuests && capacity.count < plan.brief.guests) return false;
      return capacity.scope !== "all-persons" || row.people === null || row.people <= capacity.count;
    });
  }

  const activityConstraints = active.map((row) => {
    const fixedTiming = pins.get(row.id) ?? null;
    const proposedMinutes = Math.max(0, row.end - row.start);
    const range = ranges.get(row.id);
    const acceptedRange = !fixedTiming && range && range.min <= proposedMinutes && proposedMinutes <= range.max ? range : null;
    const editable = editableActivityIds.has(row.id) && !fixedTiming;
    return {
      activityId: row.id, required: required.has(row.id), proposedMinutes,
      minimumMinutes: fixedTiming ? fixedTiming.end - fixedTiming.start : acceptedRange?.min ?? proposedMinutes,
      durationRange: acceptedRange, fixedTiming, editable,
      canReestimateUnsourcedDuration: editable && !acceptedRange,
      resourceIds: row.resourceIds, resourceChoices: (choices.get(row.id) ?? [row.resourceIds]).filter((set) => eligible(row, set)),
      after: row.after,
    };
  });

  const availableMinutes = Math.max(0, plan.brief.accessEnd - plan.brief.accessStart);
  const resourceLoad = plan.resources.filter(({ exclusive }) => exclusive).map(({ id }) => {
    const allocated = activityConstraints.filter(({ resourceIds }) => resourceIds.includes(id));
    const unavoidable = activityConstraints.filter((row) => row.required && (row.resourceChoices.length ?
      row.resourceChoices.every((set) => set.includes(id)) : row.resourceIds.includes(id)));
    const proposedMinutes = allocated.reduce((total, row) => total + row.proposedMinutes, 0);
    const mandatoryMinimumMinutes = unavoidable.reduce((total, row) => total + row.minimumMinutes, 0);
    return {
      resourceId: id, availableMinutes, proposedMinutes, overloadMinutes: Math.max(0, proposedMinutes - availableMinutes),
      mandatoryMinimumMinutes, mandatoryOverloadMinutes: Math.max(0, mandatoryMinimumMinutes - availableMinutes),
      allocatedMandatoryMinimumMinutes: allocated.reduce((total, row) => total + (row.required ? row.minimumMinutes : 0), 0),
      mandatoryActivityIds: unavoidable.map(({ activityId }) => activityId),
    };
  });
  const sharedExecution = plan.tasks.flatMap((task) => {
    if (task.status === "superseded" || task.deadlineKind !== "execute") return [];
    const activityIds = [...new Set(task.linkedIds.filter((id) => activities.has(id)))];
    if (activityIds.length < 2) return [];
    return [{ taskId: task.id, activityIds, fixedDue: task.status === "open" && relative.has(task.id) ? null : task.due }];
  });
  return { primaryVenueId, resourceLoad, activityConstraints, requiredStartWindows: requiredStarts, sharedExecution };
}
