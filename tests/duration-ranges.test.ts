import assert from "node:assert/strict";
import { test } from "node:test";
import { sampleContent } from "../src/domain/sample";
import { scheduleDraft } from "../src/domain/schedule";
import type { Activity, Content, Draft } from "../src/domain/schema";
import { validate } from "../src/domain/validate";

const NOW = "2026-12-09T00:00:00Z";
const blockers = (plan: Content) => validate(plan).filter(({ severity }) => severity === "blocker");
const length = (row: Activity) => row.end - row.start;

function fixture() {
  const plan = structuredClone(sampleContent);
  plan.brief = { ...plan.brief, accessStart: 480, accessEnd: 650, requirements: [] };
  plan.costs = [];
  plan.risks = [];
  plan.resources = [{ id: "hall", label: "Hall", exclusive: true, capacity: null }];
  function activity(id: string, kind: Activity["kind"], start: number, end: number, predecessor?: string): Activity {
    return { id, label: id, kind, start, end, resourceIds: ["hall"], costId: null, coversGuests: kind === "program",
      people: null, active: true, required: true, after: predecessor ? [{ id: predecessor, buffer: 0 }] : [] };
  }
  plan.activities = [
    activity("setup", "setup", 480, 510),
    activity("opening", "program", 510, 545, "setup"),
    activity("workshop", "program", 545, 645, "opening"),
    activity("teardown", "teardown", 645, 665, "workshop"),
  ];
  plan.tasks = ["opening", "workshop"].map((linkedId) => ({
    id: `prepare-${linkedId}`, label: `Prepare ${linkedId}`, owner: "Lead", due: 500, criterion: "Stage the materials.",
    linkedIds: [linkedId], deadlineKind: "prepare", status: "open",
  }));
  return plan;
}

function timing(plan: Content, min: number, max: number): NonNullable<Draft["timing"]> {
  return { resources: [], deadlines: plan.tasks.map(({ id }) => ({ id, leadMinutes: 10 })),
    durations: [{ id: "workshop", min, max }] };
}

test("resource overload compresses only ranged work and keeps all required activities and buffers", () => {
  const plan = fixture();
  plan.activities[2].after[0].buffer = 5;
  const original = structuredClone(plan);
  const result = scheduleDraft(plan, timing(plan, 75, 110), NOW);
  assert.deepEqual(plan, original);
  assert.equal(result.failure, undefined);
  assert.deepEqual(blockers(result.content), []);
  assert.deepEqual(result.content.activities.map(({ id, required }) => [id, required]), plan.activities.map(({ id, required }) => [id, required]));
  const [setup, opening, workshop, teardown] = result.content.activities;
  assert.deepEqual([length(setup), length(opening), length(teardown)], [30, 35, 20]);
  assert.ok(length(workshop) >= 75 && length(workshop) <= 80);
  assert.ok(workshop.start >= opening.end + 5 && teardown.start >= workshop.end);
  assert.equal(result.content.tasks.find(({ id }) => id === "prepare-workshop")!.due, workshop.start - 10);
});

test("resource overload remains blocked when minimum accepted durations exceed access", () => {
  const plan = fixture();
  const result = scheduleDraft(plan, timing(plan, 90, 110), NOW);
  assert.match(result.failure?.reason ?? "", /needs 175 minutes in a 170-minute access window/);
  assert.deepEqual(result.content.activities, plan.activities);
});

test("a chosen catalog option retains its exact interval despite a duration range", () => {
  const plan = fixture();
  plan.brief.accessEnd = 665;
  const source = plan.evidence[0];
  plan.costs = [{
    id: "workshop-supplier", label: "Workshop supplier", selection: "fixed-workshop", paid: 0,
    commitment: "confirmed", optional: false, changeBy: null,
    options: [{
      id: "fixed-workshop", label: "Workshop booking", evidenceId: source.id, quantity: 1, allInUnitPrice: 0,
      additionalFees: 0, guestsCovered: null, followup: null,
      timing: [{ activityId: "workshop", start: 545, end: 645 }],
    }],
  }];
  plan.activities[2].costId = "workshop-supplier";
  const result = scheduleDraft(plan, timing(plan, 75, 110), NOW);
  assert.equal(result.failure, undefined);
  assert.deepEqual(blockers(result.content), []);
  assert.deepEqual(result.content.activities[2], plan.activities[2]);
});

test("a ranged activity can extend to a shared execution checkpoint", () => {
  const plan = fixture();
  plan.brief.accessEnd = 800;
  plan.resources.push({ id: "annex", label: "Annex", exclusive: true, capacity: null });
  plan.activities[2] = { ...plan.activities[2], end: 595 };
  plan.activities.push({ ...plan.activities[2], id: "annex-work", label: "Annex work", resourceIds: ["annex"],
    start: 610, end: 640, required: false });
  for (const [targetId, minute] of [["workshop", 545], ["annex-work", 610]] as const) {
    plan.brief.requirements.push({ id: `${targetId}-start`, kind: "start-after", targetId, minute },
      { id: `${targetId}-latest`, kind: "start-by", targetId, minute });
  }
  plan.tasks.push({ ...plan.tasks[0], id: "synchronise", deadlineKind: "execute", linkedIds: ["workshop", "annex-work"] });
  const result = scheduleDraft(plan, timing(plan, 50, 75), NOW);
  assert.equal(result.failure, undefined);
  assert.deepEqual(blockers(result.content), []);
  const workshop = result.content.activities[2];
  assert.equal(workshop.start, 545);
  assert.ok(length(workshop) >= 65 && length(workshop) <= 75);
  assert.equal(result.content.tasks.at(-1)!.due, 610);
});
