import { impact, scheduledResourceLinks } from "./graph";
import { protectedCost } from "./money";
import { changeEventInputs, searchOptions } from "./recovery";
import { analyseSchedule } from "./schedule";
import type { Content, Disruption, Simulation } from "./schema";
import { validate } from "./validate";

export function simulateDisruption(plan: Content, scenario: Disruption, now: string): Simulation {
  const make = (status: Simulation["status"], detail: string, affected: string[] = [],
    result: Partial<Pick<Simulation, "moves" | "alternatives" | "blockerIds">> = {}): Simulation => ({
    status, detail, scenario, affectedIds: affected.slice(0, 64), moves: [], alternatives: [], blockerIds: [], ...result,
  });
  if (scenario.kind === "budget" || scenario.kind === "guest-count") {
    const changed = scenario.kind === "budget" ? changeEventInputs(plan, scenario.budget)
      : changeEventInputs(plan, plan.brief.budget, scenario.guests);
    const search = searchOptions(changed, now, { previousGuests: plan.brief.guests });
    if (search.status !== "candidate") return make(search.status === "unknown" ? "unknown" : "blocked", search.reason, search.affectedIds ?? []);
    return make("feasible", `Found ${search.candidates.length} verified catalog strategy outcomes after checking ${search.explored} combinations.`,
      search.affectedIds, {
        alternatives: search.candidates.map(({ strategies, spend, headroom, cancelledActivities }) => ({
          strategies, spend, headroom, cancelledActivities,
        })), moves: search.scheduleMoves,
      });
  }
  if (scenario.kind === "resource-unavailable") {
    if (!plan.resources.some((row) => row.id === scenario.resourceId)) {
      return make("unknown", "The resource identifier is absent from this revision.");
    }
    const activities = plan.activities.filter((row) => row.active && row.resourceIds.includes(scenario.resourceId));
    if (!activities.length) return make("feasible", "Active work has no dependency on this resource.", [scenario.resourceId]);
    return make("blocked", "Active work requires this resource. Enter and verify a suitable replacement before changing the plan.",
      impact(plan, [scenario.resourceId], scheduledResourceLinks(plan)));
  }

  const activity = plan.activities.find((row) => row.id === scenario.activityId && row.active);
  if (!activity) return make("unknown", "The activity identifier is absent from the active schedule.");
  const affected = impact(plan, [activity.id], scheduledResourceLinks(plan));
  const cost = plan.costs.find((row) => row.id === activity.costId);
  if (cost && protectedCost(cost, now)) {
    return make("blocked", "The delay conflicts with a protected commitment. Confirm a change with the organizer and supplier.", affected);
  }
  const delayed = { ...activity, start: activity.start + scenario.minutes, end: activity.end + scenario.minutes };
  if (delayed.end > plan.brief.accessEnd || delayed.end > 1440) {
    return make("blocked", "The delayed activity ends after venue access closes.", affected, { blockerIds: ["outside-access"] });
  }
  const changed = { ...plan, activities: plan.activities.map((row) => row.id === delayed.id ? delayed : row) };
  const impacted = new Set(affected);
  const frozen = new Set(changed.activities.filter((row) => row.id === delayed.id || !impacted.has(row.id)).map((row) => row.id));
  const schedule = analyseSchedule(changed, now, frozen);
  if (schedule.status === "inconclusive") return make("unknown", schedule.reason, [...new Set([...affected, ...schedule.affectedIds])]);
  const byId = new Map(schedule.moves.map(({ id, start, end }) => [id, { start, end }]));
  const candidate = { ...changed, activities: changed.activities.map((row) => ({ ...row, ...byId.get(row.id) })) };
  const blockers = [...new Set(validate(candidate).filter((issue) => issue.severity === "blocker").map((issue) => issue.ruleId))];
  if (blockers.length) return make("blocked", "The simulated timing changes would leave deterministic blockers.", affected, { blockerIds: blockers.slice(0, 32) });
  return make("feasible", "The delay and downstream moves pass the current schedule and checklist constraints.", affected, {
    moves: [{ id: delayed.id, start: delayed.start, end: delayed.end }, ...schedule.moves],
  });
}
