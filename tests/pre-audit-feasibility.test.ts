import assert from "node:assert/strict";
import { test } from "node:test";
import { qualificationMilestones } from "../scripts/qualification";
import type { Content, Issue, RunRequest } from "../src/domain/schema";
import { auditMatches } from "../src/domain/state";
import { orchestrate } from "../src/server/orchestrate";
import { createClient } from "../src/server/provider";

const model = "feasibility-fixture";
const env = {
  AI_ENABLED: "true", AI_BASE_URL: "https://fixture.example/v1", AI_API_KEY: "local-fixture",
  AI_MODEL: model, AI_RESPONSE_FORMAT: "json_schema",
};
const request: Extract<RunRequest, { mode: "create" }> = {
  mode: "create",
  brief: {
    type: "Bicycle mechanic certification clinic", date: "2027-03-16", timezone: "Europe/Paris", guests: 14,
    accessStart: 540, accessEnd: 660, currency: "EUR", budget: 65_000, reserveBps: 1000,
    notes: "Set up torque benches, run the certified demonstration, and return the room clean.",
    requirements: [{ id: "retain-certification", kind: "keep-activity", targetId: "assessment" }],
  },
  catalog: {
    resources: [{ id: "workshop", label: "Workshop", exclusive: true, capacity: null }],
    evidence: [{ id: "booking", source: "Organizer booking", kind: "entered", detail: "Pinned trainer access and cost." }],
    costs: [{ id: "trainer", label: "Booked trainer", commitment: "locked", paid: 0, optional: false, changeBy: null,
      selection: "trainer-slot", options: [{
        id: "trainer-slot", label: "Certified trainer", evidenceId: "booking", quantity: 1, allInUnitPrice: 45_000,
        additionalFees: 0, guestsCovered: null, timing: [{ activityId: "assessment", start: 580, end: 620 }], followup: null,
      }] }],
  },
};
const work = {
  priorities: ["Retain the certified assessment"], schedule: "Fit setup and cleanup around the booked trainer.",
  budget: "Preserve the entered trainer rate.", checklist: "Confirm every torque bench and allocate a prep owner.",
  reviewChecks: ["No venue overlap", "Trainer interval is retained", "Cleanup fits access"],
};
const draft = {
  assumptions: [],
  activities: [
    { label: "Set up torque benches", kind: "setup", duration: 80, coversGuests: false },
    { target: "assessment", label: "Certified demonstration", kind: "program", coversGuests: true,
      after: [{ slot: 1, buffer: 5 }] },
    { label: "Clean and return the room", kind: "teardown", duration: 30, coversGuests: false,
      after: [{ slot: 2, buffer: 5 }] },
  ],
  tasks: [{ label: "Check torque calibration", owner: "Workshop lead", deadlineKind: "prepare", leadMinutes: 15,
    criterion: "Verify each wrench against the service specification.", links: ["activity:2"] }],
  risks: [],
};

type Handler = (stage: string, payload: {
  event: Content;
  revision: string;
  checks: Issue[];
  issueNumbers: { id: string; number: number }[];
  draftFeasibility?: {
    resourceLoad: { resourceId: string; availableMinutes: number; proposedMinutes: number; overloadMinutes: number;
      mandatoryMinimumMinutes: number; mandatoryOverloadMinutes: number }[];
    activityConstraints: { activityId: string; required: boolean; editable: boolean; canReestimateUnsourcedDuration: boolean;
      fixedTiming: { start: number; end: number } | null; after: { id: string; buffer: number }[] }[];
  };
  constructiveTiming?: boolean;
  audit?: unknown;
  replacements?: { key: string; path: (string | number)[]; repairFields?: string[] }[];
}) => unknown;

async function run(handler: Handler, options: { attemptLimit?: number; deadlineMs?: number } = {}) {
  const stages: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const sent = await (input instanceof Request ? input : new Request(input, init)).json();
    const stage = String(sent.response_format.json_schema.name).replace("plancoda_", "");
    stages.push(stage);
    const value = handler(stage, JSON.parse(sent.messages[1].content));
    return Response.json({ id: `local-${stage}`, model, choices: [{ finish_reason: "stop",
      message: { content: JSON.stringify(value) } }] });
  };
  try {
    const result = await orchestrate({ request, client: createClient(env), signal: new AbortController().signal, ...options });
    return { result, stages };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function feasibilityPatch(payload: Parameters<Handler>[1], change: Record<string, unknown>) {
  const check = payload.checks.find(({ ruleId }) => ruleId === "draft-schedule-inconclusive");
  const citation = payload.issueNumbers.find(({ id }) => id === check?.id);
  assert.ok(citation);
  return { addresses: [citation.number], changes: [{
    op: "update-activity", target: payload.event.activities.find(({ kind }) => kind === "setup")?.id,
    change, reason: "Stage the pre-kitted benches concurrently, retaining all instrument checks and the fixed trainer session.",
  }] };
}

test("one semantic repair receives the overload and fits the mandatory plan before exact-revision independent audit", async () => {
  let originalRevision: string | undefined;
  let auditedRevision: string | undefined;
  const { result, stages } = await run((stage, payload) => {
    if (stage === "mastermind") return work;
    if (stage === "draft") return draft;
    if (stage === "repair") {
      originalRevision = payload.revision;
      assert.equal(payload.constructiveTiming, true);
      assert.ok(payload.audit == null);
      assert.ok(payload.draftFeasibility);
      const resource = payload.draftFeasibility.resourceLoad.find(({ resourceId }) => resourceId === "workshop");
      assert.ok(resource);
      assert.equal(resource.availableMinutes, 120);
      assert.equal(resource.proposedMinutes, 150);
      assert.equal(resource.overloadMinutes, 30);
      assert.equal(resource.mandatoryMinimumMinutes, 150);
      assert.equal(resource.mandatoryOverloadMinutes, 30);
      const setup = payload.draftFeasibility.activityConstraints.find(({ canReestimateUnsourcedDuration }) => canReestimateUnsourcedDuration);
      const assessment = payload.draftFeasibility.activityConstraints.find(({ activityId }) => activityId === "assessment");
      assert.ok(setup?.required && assessment?.required);
      assert.equal(assessment.editable, false);
      assert.deepEqual([assessment.fixedTiming?.start, assessment.fixedTiming?.end], [580, 620]);
      assert.deepEqual(assessment.after, [{ id: setup.activityId, buffer: 5 }]);
      return feasibilityPatch(payload, { duration: 30 });
    }
    assert.equal(stage, "devil");
    auditedRevision = payload.revision;
    assert.notEqual(auditedRevision, originalRevision);
    assert.equal(payload.checks.filter(({ severity }) => severity === "blocker").length, 0);
    assert.ok(payload.event.activities.every(({ active, required }) => active && required));
    assert.deepEqual(payload.event.activities.map(({ label }) => label), draft.activities.map(({ label }) => label));
    assert.deepEqual(payload.event.activities.filter(({ id }) => id === "assessment").map(({ start, end }) => [start, end]), [[580, 620]]);
    return { verdict: "pass", findings: [] };
  }, { attemptLimit: 4 });
  assert.deepEqual(stages, ["mastermind", "draft", "repair", "devil"]);
  assert.deepEqual(result.run.attempts.slice(2).map(({ stage }) => stage), ["Correct draft feasibility", "Audit the corrected plan"]);
  assert.equal(result.plan?.revision, auditedRevision);
  assert.ok(result.plan && await auditMatches(result.plan));
  const milestones = await qualificationMilestones("create", result, model);
  assert.equal(milestones.creationAudit?.status, "passed");
});

test("an unfit draft cannot spend the last available attempt or consume the reserved audit window", async () => {
  for (const options of [{ attemptLimit: 3 }, { deadlineMs: 70_000 }]) {
    const { result, stages } = await run((stage) => {
      if (stage === "mastermind") return work;
      assert.equal(stage, "draft");
      return draft;
    }, options);
    assert.deepEqual(stages, ["mastermind", "draft"]);
    assert.equal(result.plan, null);
    assert.ok(result.checks.some(({ ruleId }) => ruleId === "draft-schedule-inconclusive"));
  }
});

test("one earlier field repair still leaves exactly one semantic correction and one audit in five attempts", async () => {
  const { result, stages } = await run((stage, payload) => {
    if (stage === "mastermind") return work;
    if (stage === "draft") return { ...draft, tasks: [{ ...draft.tasks[0], deadlineKind: "complete" }] };
    if (stage === "draft_fields") {
      assert.equal(payload.replacements?.length, 1);
      const replacement = payload.replacements![0];
      assert.deepEqual(replacement.path, ["tasks", 0]);
      assert.deepEqual(replacement.repairFields, ["deadlineKind", "leadMinutes"]);
      return { [replacement.key]: { deadlineKind: "prepare", leadMinutes: 15 } };
    }
    if (stage === "repair") return feasibilityPatch(payload, { duration: 30 });
    assert.equal(stage, "devil");
    assert.equal(payload.event.tasks[0].due, 565);
    return { verdict: "pass", findings: [] };
  }, { attemptLimit: 5 });
  assert.deepEqual(stages, ["mastermind", "draft", "draft_fields", "repair", "devil"]);
  assert.equal(result.run.attempts.length, 5);
  assert.ok(result.plan && await auditMatches(result.plan));
});

test("an unresolved overload or a correction that drops mandatory work cannot reach independent review", async () => {
  for (const change of [{ duration: 70 }, { duration: 30, required: false }]) {
    const { result, stages } = await run((stage, payload) => {
      if (stage === "mastermind") return work;
      if (stage === "draft") return draft;
      assert.equal(stage, "repair");
      return feasibilityPatch(payload, change);
    });
    assert.deepEqual(stages, ["mastermind", "draft", "repair"]);
    assert.equal(result.plan, null);
    assert.ok(result.checks.some(({ severity }) => severity === "blocker"));
  }
});

test("a feasibility reply cannot shave a previously declared minimum duration", async () => {
  const { result, stages } = await run((stage, payload) => {
    if (stage === "mastermind") return work;
    if (stage === "draft") return { ...draft, activities: [
      { ...draft.activities[0], durationRange: { min: 75, max: 80 } }, ...draft.activities.slice(1),
    ] };
    assert.equal(stage, "repair");
    assert.equal(payload.draftFeasibility?.resourceLoad[0].mandatoryMinimumMinutes, 145);
    return feasibilityPatch(payload, { duration: 30 });
  });
  assert.deepEqual(stages, ["mastermind", "draft", "repair"]);
  assert.equal(result.plan, null);
  assert.ok(result.checks.some(({ severity }) => severity === "blocker"));
});

test("the independent critic can still reject the corrected feasible revision", async () => {
  const { result, stages } = await run((stage, payload) => {
    if (stage === "mastermind") return work;
    if (stage === "draft") return draft;
    if (stage === "repair") return feasibilityPatch(payload, { duration: 30 });
    assert.equal(stage, "devil");
    assert.equal(payload.checks.filter(({ severity }) => severity === "blocker").length, 0);
    return { verdict: "revise", findings: [{ kind: "practical", severity: "blocker", entities: ["assessment"],
      observed: "The live assessment needs an interpreter for the enrolled participant.",
      required: "Confirm interpretation support.", repair: "Assign and confirm an interpreter before the assessment." }] };
  });
  assert.deepEqual(stages, ["mastermind", "draft", "repair", "devil"]);
  assert.equal(result.plan, null);
  assert.equal(result.audit?.verdict, "revise");
});
