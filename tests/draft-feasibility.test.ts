import assert from "node:assert/strict";
import { test } from "node:test";
import { sampleContent } from "../src/domain/sample";
import type { Activity, Content, Draft } from "../src/domain/schema";
import { draftFeasibility } from "../src/server/draft-feasibility";

const when = (id: string, minutes: number, start: number, extra: Partial<Activity> = {}): Activity => ({
  id, label: id, kind: "program", start, end: start + minutes, resourceIds: ["hall"], costId: null, after: [],
  active: true, required: true, coversGuests: false, people: null, ...extra,
});

test("the mandatory duration floor includes prerequisites and credits only eligible declared alternatives", () => {
  const plan: Content = {
    ...sampleContent,
    brief: { ...sampleContent.brief, guests: 60, accessStart: 480, accessEnd: 600, requirements: [
      { id: "open-by", kind: "start-by", targetId: "assembly", minute: 520 },
    ] },
    costs: [], risks: [], tasks: [],
    resources: [
      { id: "hall", label: "Hall", exclusive: true, capacity: null },
      { id: "annex", label: "Annex", exclusive: true, capacity: null },
      { id: "small-room", label: "Small room", exclusive: true, capacity: {
        count: 20, scope: "guests-only", evidenceId: sampleContent.evidence[0].id,
      } },
    ],
    activities: [
      when("load-in", 20, 480, { kind: "setup", required: false }),
      when("assembly", 70, 500, { coversGuests: true, after: [{ id: "load-in", buffer: 5 }] }),
      when("breakout", 50, 560),
      when("optional-display", 15, 580, { required: false }),
    ],
  };
  const timing: NonNullable<Draft["timing"]> = {
    resources: [
      { id: "assembly", choices: [["hall"], ["small-room"], ["unknown"]] },
      { id: "breakout", choices: [["hall"], ["annex"]] },
    ],
    durations: [{ id: "assembly", min: 60, max: 80 }],
    deadlines: [],
  };
  const facts = draftFeasibility(plan, timing, new Set(["assembly", "breakout"]));
  assert.deepEqual(facts.resourceLoad[0], {
    resourceId: "hall", availableMinutes: 120, proposedMinutes: 155, overloadMinutes: 35, mandatoryMinimumMinutes: 80,
    mandatoryOverloadMinutes: 0, allocatedMandatoryMinimumMinutes: 130, mandatoryActivityIds: ["load-in", "assembly"],
  });
  assert.deepEqual(facts.activityConstraints[1].resourceChoices, [["hall"]]);
  assert.deepEqual(facts.activityConstraints[1].after, [{ id: "load-in", buffer: 5 }]);
  assert.equal(facts.activityConstraints[1].canReestimateUnsourcedDuration, false);
  assert.equal(facts.activityConstraints[2].canReestimateUnsourcedDuration, true);
  assert.deepEqual(facts.requiredStartWindows, [{ id: "assembly", earliest: 480, latest: 520 }]);
});

test("catalog timing pins and shared execution constraints remain visible to Workhorse", () => {
  const base = sampleContent.costs.find((row) => row.selection !== null)!;
  const plan: Content = {
    ...sampleContent,
    brief: { ...sampleContent.brief, requirements: [] },
    resources: [{ id: "hall", label: "Hall", exclusive: true, capacity: null }],
    costs: [{
      ...base, options: base.options.map((option) => option.id === base.selection ?
        { ...option, timing: [{ activityId: "workshop", start: 540, end: 600 }] } : option),
    }],
    activities: [when("workshop", 60, 540, { costId: base.id, required: false }), when("handover", 30, 600)],
    tasks: [{
      id: "shared-checkpoint", label: "Checkpoint", owner: "Lead", due: 600, criterion: "Verify attendance",
      linkedIds: ["workshop", "handover"], deadlineKind: "execute", status: "open",
    }],
  };
  const facts = draftFeasibility(plan, {
    resources: [], deadlines: [{ id: "shared-checkpoint", leadMinutes: 0 }], durations: [{ id: "workshop", min: 35, max: 60 }],
  }, new Set(["workshop"]));
  const [workshop] = facts.activityConstraints;
  assert.equal(workshop.required, true);
  assert.equal(workshop.minimumMinutes, 60);
  assert.equal(workshop.editable, false);
  assert.equal(workshop.durationRange, null);
  assert.deepEqual(workshop.fixedTiming, { start: 540, end: 600, costId: base.id, optionId: base.selection });
  assert.deepEqual(facts.sharedExecution, [{ taskId: "shared-checkpoint", activityIds: ["workshop", "handover"], fixedDue: null }]);
});
