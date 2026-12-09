import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunRequest } from "../src/domain/schema";
import { selectedOption } from "../src/domain/money";
import { auditMatches } from "../src/domain/state";
import { applyPatch } from "../src/domain/recovery";
import { creationInputs, materialize, orchestrate } from "../src/server/orchestrate";
import { decisionWireSchema, decodeDecisions } from "../src/server/planning-contracts";
import { createClient, ModelOutputError, parseOutput } from "../src/server/provider";

const model = "decision-fixture";
const env = { AI_ENABLED: "true", AI_BASE_URL: "https://fixture.example/v1", AI_API_KEY: "fixture-never-persist", AI_MODEL: model, AI_RESPONSE_FORMAT: "json_schema" };
const request: Extract<RunRequest, { mode: "create" }> = {
  mode: "create",
  brief: { type: "Bilingual printmaking lab", date: "2027-03-03", timezone: "Europe/Lisbon", accessStart: 540, accessEnd: 900,
    budget: 100_000, reserveBps: 1000, currency: "EUR", guests: 24, notes: "Use one all-guest demonstration and allow cleanup with the print studio.",
    requirements: [{ id: "require-demo", kind: "start-by", targetId: "press-demo", minute: 600 }] },
  catalog: {
    evidence: [{ id: "studio-quote", source: "Organizer entry", kind: "entered", detail: "Price and press time entered by the organizer." }],
    resources: [{ id: "studio", label: "Print Studio", exclusive: true, capacity: { scope: "guests-only", count: 30, evidenceId: "studio-quote" } }],
    costs: [{ id: "press-hire", label: "Print studio and press", commitment: "locked", paid: 0, optional: false, changeBy: null, selection: "press-entry", options: [
      { id: "press-entry", label: "Studio morning", allInUnitPrice: 40_000, quantity: 1, additionalFees: 0, evidenceId: "studio-quote", guestsCovered: null,
        followup: { owner: "Studio manager", due: -300, criterion: "Record confirmation for the press and accessible aisle." },
        timing: [{ activityId: "press-demo", start: 600, end: 660 }] },
    ] }],
  },
};
const work = {
  priorities: ["Keep one joint bilingual demonstration"], schedule: "Separate drying from the studio reset",
  budget: "Preserve the booked studio price", checklist: "Assign press preparations to the studio team",
  reviewChecks: ["All guests can watch the demonstration", "Press booking and time are retained", "The studio is returned inside access"],
};
const draft = {
  activities: [
    { label: "Prepare inks", kind: "setup", start: 550, end: 580, coversGuests: false },
    { target: "press-demo", label: "Bilingual press demonstration", kind: "program", coversGuests: true, after: [{ slot: 1, buffer: 5 }] },
    { label: "Clean the press", kind: "teardown", start: 700, end: 735, coversGuests: false, after: [{ slot: 2, buffer: 10 }] },
  ],
  tasks: [{ label: "Review bilingual press notes", owner: "Workshop lead", due: 570, deadlineKind: "prepare", criterion: "Check the Portuguese and English notes with the presenter.", links: ["activity:2"] }],
  risks: [{ label: "Aisle width confirmation", owner: "Access lead", response: "Verify the aisle before room setup.", links: ["task:1"] }],
  assumptions: ["The studio will confirm accessibility before load-in."],
};
const pass = { verdict: "pass", findings: [] };
const signal = () => new AbortController().signal;

type RequestBody = { response_format: { json_schema: { name: string; schema: { properties: Record<string, unknown> } } }; messages: { content: string }[] };
function respond(input: RequestBody, content: unknown, finish_reason = "stop") {
  assert.match(input.response_format.json_schema.name, /^plancoda_/);
  return Response.json({ id: "fixture-response", model,
    choices: [{ finish_reason, message: { content: typeof content === "string" ? content : JSON.stringify(content), reasoning_content: "discard hidden trace" } }],
    usage: { prompt_tokens: 25, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 10 } },
  });
}

async function withEndpoint<T>(fixture: (stage: string, payload: any, body: RequestBody) => Response, run: () => Promise<T>) {
  const previous = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const message = await (input instanceof Request ? input : new Request(input, init)).json() as RequestBody;
    return fixture(message.response_format.json_schema.name.slice("plancoda_".length), JSON.parse(message.messages[1].content), message);
  };
  try { return await run(); } finally { globalThis.fetch = previous; }
}

test("the engine assigns feasible times, rooms and preparation deadlines before exact-revision review", async () => {
  const custom = { ...request, brief: { ...request.brief, requirements: [...request.brief.requirements,
    { id: "drying-start", kind: "start-after" as const, targetId: "paper-drying", minute: 600 },
    { id: "drying-latest", kind: "start-by" as const, targetId: "paper-drying", minute: 600 }] },
    catalog: { ...request.catalog, resources: [...request.catalog.resources,
      { id: "drying-annex", label: "Drying Annex", exclusive: true, capacity: null }] } };
  const decisions = {
    assumptions: [],
    activities: [
      { label: "Set up inks", kind: "setup", duration: 40, coversGuests: false },
      { ...draft.activities[1], duration: 60 },
      { target: "paper-drying", label: "Start drying the display prints", kind: "program", duration: 30, coversGuests: false,
        resourceChoices: [["studio"], ["drying-annex"]] },
      { label: "Clean the press and return the studio", kind: "teardown", duration: 30, coversGuests: false },
    ],
    tasks: [
      { label: "Check the bilingual notes", owner: "Workshop lead", deadlineKind: "prepare", leadMinutes: 30,
        criterion: "Confirm both language versions are printed.", links: ["activity:2"] },
      { label: "Set up drying racks", owner: "Studio assistant", deadlineKind: "prepare", leadMinutes: 15,
        criterion: "Confirm all racks are assembled.", links: ["activity:3"] },
      { label: "Return the press key", owner: "Studio manager", deadlineKind: "complete",
        criterion: "Record the key handoff after teardown.", links: ["activity:4"] },
    ],
    risks: [],
  };
  let audited: string | undefined;
  const stages: string[] = [];
  const result = await withEndpoint((stage, payload, wire) => {
    stages.push(stage);
    if (stage === "mastermind") return respond(wire, work);
    if (stage === "draft") {
      const properties = wire.response_format.json_schema.schema.properties as Record<string, { items: {
        properties: Record<string, unknown>; anyOf: { properties: Record<string, unknown> }[];
      } }>;
      assert.equal(properties.activities.items.properties.start, undefined);
      assert.ok(properties.tasks.items.anyOf.every(({ properties }) => properties.due === undefined));
      return respond(wire, decisions);
    }
    assert.equal(stage, "devil");
    audited = payload.revision;
    assert.deepEqual(payload.event.activities.map(({ start, end, resourceIds }: { start: number; end: number; resourceIds: string[] }) =>
      [start, end, resourceIds[0]]), [[540, 580, "studio"], [600, 660, "studio"], [600, 630, "drying-annex"], [660, 690, "studio"]]);
    assert.deepEqual(payload.event.tasks.slice(0, 3).map(({ due }: { due: number }) => due), [570, 585, 690]);
    assert.equal(payload.event.tasks[3].due, -300);
    assert.equal(payload.checks.filter(({ severity }: { severity: string }) => severity === "blocker").length, 0);
    return respond(wire, pass);
  }, () => orchestrate({ request: custom, client: createClient(env), signal: signal() }));
  assert.deepEqual(stages, ["mastermind", "draft", "devil"]);
  assert.equal(result.plan?.revision, audited);
  assert.ok(result.plan && await auditMatches(result.plan));
});

test("redundant correction edits do not discard a valid transaction or mask conflicting updates", () => {
  const baseRevision = crypto.randomUUID();
  const generated = decodeDecisions("draft", { ...creationInputs(request), baseRevision }, draft);
  const event = materialize(request, parseOutput("draft", generated.output), true);
  const context = { baseRevision, event, allowedIssueIds: ["audit-1"] };
  const target = event.activities[0].id;
  const update = { op: "update-activity", target, change: { start: 545 }, reason: "Set up the ink earlier." };
  const empty = { ...update, change: {}, reason: "No change." };
  const unchanged = { ...update, change: { end: 580 }, reason: "Leave the end time unchanged." };
  const accepted = decodeDecisions("repair", context, { addresses: [1], changes: [empty, update, unchanged] });
  assert.equal(accepted.issues, undefined);
  assert.equal(parseOutput("repair", accepted.output).operations.length, 1);
  const conflict = { ...update, change: { start: 550 }, reason: "Keep the old start instead." };
  assert.ok(decodeDecisions("repair", context, { addresses: [1], changes: [update, conflict] }).issues?.length);
  const forbidden = { ...update, target: "press-demo", change: {} };
  assert.ok(decodeDecisions("repair", context, { addresses: [1], changes: [update, forbidden] }).issues?.length);
});

test("a targeted retry changes a deadline phase and lead together and repairs the full predecessor list", async () => {
  const { due: _due, ...preparation } = draft.tasks[0];
  const raw = { ...draft,
    activities: [
      { label: "Set up inks", kind: "setup", duration: 40, coversGuests: false, after: [{ slot: 1, buffer: 0 }] },
      draft.activities[1],
      { label: "Clean the press", kind: "teardown", duration: 35, coversGuests: false, after: [{ slot: 2, buffer: 10 }] },
    ],
    tasks: [{ ...preparation, deadlineKind: "complete", leadMinutes: 30 }],
  };
  const stages: string[] = [];
  const result = await withEndpoint((stage, payload, wire) => {
    stages.push(stage);
    if (stage === "mastermind") return respond(wire, work);
    if (stage === "draft") {
      assert.deepEqual(payload.planningConstraints.resourceTimeBudgets, [
        { resourceId: "studio", accessStart: 540, accessEnd: 900, exclusive: true, totalExclusiveMinutes: 360, defaultForUnassignedWork: true },
      ]);
      return respond(wire, raw);
    }
    if (stage === "draft_fields") {
      const replacements: { key: string; path: (string | number)[]; repairFields?: string[] }[] = payload.replacements;
      assert.equal(replacements.length, 2);
      return respond(wire, Object.fromEntries(replacements.map(({ key, path, repairFields }) => {
        if (path[0] === "tasks") {
          assert.deepEqual(path, ["tasks", 0]);
          assert.deepEqual(repairFields, ["deadlineKind", "leadMinutes"]);
          return [key, { deadlineKind: "prepare", leadMinutes: 30 }];
        }
        assert.deepEqual(path, ["activities", 0, "after"]);
        return [key, []];
      })));
    }
    assert.equal(stage, "devil");
    assert.equal(payload.event.tasks[0].owner, preparation.owner);
    assert.equal(payload.event.tasks[0].due, 570);
    assert.deepEqual(payload.event.activities[0].after, []);
    assert.deepEqual(payload.event.activities[1].after, [{ id: "activity-1", buffer: 5 }]);
    assert.equal(payload.checks.filter(({ severity }: { severity: string }) => severity === "blocker").length, 0);
    return respond(wire, pass);
  }, () => orchestrate({ request, client: createClient(env), signal: signal() }));
  assert.deepEqual(stages, ["mastermind", "draft", "draft_fields", "devil"]);
  assert.ok(result.plan && await auditMatches(result.plan));
});

test("deadline variants constrain constructive drafts and edits, and corrections reject direct and local self links", () => {
  const baseRevision = crypto.randomUUID();
  const input = { ...creationInputs(request), baseRevision };
  const { due: _due, ...task } = draft.tasks[0];
  const rows = { ...draft, activities: [{ label: "Setup inks", kind: "setup", duration: 40, coversGuests: false }, draft.activities[1]] };
  const wire = decisionWireSchema("draft", input);
  for (const deadlineKind of ["execute", "complete"]) {
    assert.ok(wire.safeParse({ ...rows, tasks: [{ ...task, deadlineKind }] }).success);
    for (const leadMinutes of [0, 30]) assert.equal(wire.safeParse({ ...rows, tasks: [{ ...task, deadlineKind, leadMinutes }] }).success, false);
  }
  assert.ok(wire.safeParse({ ...rows, tasks: [{ ...task, deadlineKind: "prepare", leadMinutes: 30 }] }).success);
  const event = materialize(request, parseOutput("draft", decodeDecisions("draft", input, draft).output), true);
  const correction = { event, baseRevision, allowedIssueIds: ["audit-1"], constructiveTiming: true };
  const edit = { op: "update-task", target: event.tasks[0].id, reason: "Adjust the phase." };
  const accepts = (change: Record<string, unknown>) =>
    decisionWireSchema("repair", correction).safeParse({ addresses: [1], changes: [{ ...edit, change }] }).success;
  assert.equal(accepts({ deadlineKind: "complete", leadMinutes: 0 }), false);
  assert.equal(accepts({ leadMinutes: 5 }), false);
  assert.equal(accepts({ deadlineKind: "prepare", leadMinutes: 5 }), true);
  assert.equal(accepts({ deadlineKind: "execute" }), true);
  assert.equal(accepts({ owner: "Studio lead" }), true);
  for (const change of [
    { op: "update-activity", target: event.activities[0].id, change: { after: [{ id: event.activities[0].id, buffer: 0 }] } },
    { op: "create-activity", key: "packing", change: { label: "Pack tools", kind: "teardown", duration: 20, after: [{ id: "local:packing", buffer: 0 }] } },
  ]) {
    const decoded = decodeDecisions("repair", correction, { addresses: [1], changes: [{ ...change, reason: "Update the handoff." }] });
    assert.ok(decoded.issues?.some(({ code, path }) => code === "self-dependency" && path.join(".") === "changes.0.change.after"));
  }
});

test("a submitted duration range fits remaining access before audit and leaves fixed required work intact", async () => {
  const limited = { ...request, brief: { ...request.brief, accessEnd: 720 } };
  const { due: _due, ...preparation } = draft.tasks[0];
  const intent = { ...draft,
    activities: [
      { label: "Set up inks", kind: "setup", duration: 50, coversGuests: false },
      draft.activities[1],
      { label: "Clean the press", kind: "teardown", duration: 90, durationRange: { min: 35, max: 90 }, coversGuests: false,
        after: [{ slot: 2, buffer: 5 }] },
    ],
    tasks: [{ ...preparation, leadMinutes: 10 }],
  };
  const invalid = { ...intent, activities: [...intent.activities.slice(0, 2), { ...intent.activities[2], durationRange: { min: 40, max: 30 } }] };
  const decoded = decodeDecisions("draft", { ...creationInputs(limited), baseRevision: crypto.randomUUID() }, invalid);
  assert.deepEqual(decoded.issues?.map(({ code, repairFields }) => ({ code, repairFields })),
    [{ code: "duration-shape", repairFields: ["duration", "durationRange"] }]);
  const result = await withEndpoint((stage, payload, wire) => {
    if (stage === "mastermind") return respond(wire, work);
    if (stage === "draft") return respond(wire, intent);
    assert.equal(stage, "devil");
    const [setup, press, teardown] = payload.event.activities;
    assert.ok([setup, press, teardown].every(({ required, active }) => required && active));
    assert.equal(setup.end - setup.start, 50);
    assert.deepEqual([press.start, press.end, press.costId], [600, 660, "press-hire"]);
    assert.ok(teardown.start >= 665 && teardown.end <= 720);
    assert.ok(teardown.end - teardown.start >= 35 && teardown.end - teardown.start <= 55);
    assert.equal(payload.checks.filter(({ severity }: { severity: string }) => severity === "blocker").length, 0);
    return respond(wire, pass);
  }, () => orchestrate({ request: limited, client: createClient(env), signal: signal() }));
  assert.ok(result.plan && await auditMatches(result.plan));
});

test("a semantic correction is rescheduled before a fresh audit, and infeasible work fails closed", async () => {
  const { due: _due, ...preparation } = draft.tasks[0];
  const intent = {
    assumptions: [],
    activities: [{ label: "Set up inks", kind: "setup", duration: 40, coversGuests: false }, draft.activities[1]],
    tasks: [{ ...preparation, leadMinutes: 25 }],
    risks: [],
  };
  for (const impossible of [false, true]) {
    const revisions: string[] = [];
    const stages: string[] = [];
    const result = await withEndpoint((stage, payload, wire) => {
      stages.push(stage);
      if (stage === "mastermind") return respond(wire, work);
      if (stage === "draft") return respond(wire, impossible ?
        { ...intent, activities: [{ ...intent.activities[0], duration: 450 }, intent.activities[1]] } : intent);
      if (stage === "repair") {
        const issue = payload.issueNumbers.find(({ id }: { id: string }) => id === payload.checks.find(({ ruleId }: { ruleId: string }) => ruleId === "teardown-window").id);
        assert.equal(payload.constructiveTiming, true);
        return respond(wire, { addresses: [issue.number], changes: [
          { op: "create-activity", key: "clearance", reason: "Schedule handback.", change: { kind: "teardown", label: "Return the studio", duration: 35 } },
          { op: "create-task", key: "return-key", reason: "Assign the completion handoff.",
            change: { label: "Return the key", owner: "Studio manager", criterion: "Confirm the key was returned.",
              deadlineKind: "complete", linkedIds: ["local:clearance"] } },
        ] });
      }
      assert.equal(stage, "devil");
      revisions.push(payload.revision);
      if (revisions.length === 1) return respond(wire, { verdict: "revise", findings: [
        { kind: "schedule", severity: "blocker", entities: [], observed: "No venue handback is scheduled.",
          required: "An explicit venue handback after the program.", repair: "Add handback within venue access." },
      ] });
      const teardown = payload.event.activities.find(({ kind }: { kind: string }) => kind === "teardown");
      const handoff = payload.event.tasks.find(({ label }: { label: string }) => label === "Return the key");
      assert.ok(teardown.start >= 660 && teardown.end <= 900 && teardown.end - teardown.start === 35);
      assert.deepEqual([handoff.linkedIds[0], handoff.due], [teardown.id, teardown.end]);
      assert.equal(payload.checks.filter(({ severity }: { severity: string }) => severity === "blocker").length, 0);
      return respond(wire, pass);
    }, () => orchestrate({ request, client: createClient(env), signal: signal(), attemptLimit: impossible ? 3 : 5 }));
    assert.deepEqual(stages, impossible ? ["mastermind", "draft"] : ["mastermind", "draft", "devil", "repair", "devil"]);
    if (impossible) {
      assert.equal(result.plan, null);
      assert.ok(result.checks.some(({ ruleId }) => ruleId === "draft-schedule-inconclusive"));
    } else {
      assert.notEqual(revisions[0], revisions[1]);
      assert.equal(result.plan?.revision, revisions[1]);
      assert.ok(result.plan && await auditMatches(result.plan));
    }
  }
});

test("new provider repairs a missing draft field and retains canonical timing, task ownership and an independent exact audit", async () => {
  const stages: string[] = [];
  const detailed = { ...work, schedule: work.schedule.repeat(30), priorities: [work.priorities[0].repeat(15)],
    reviewChecks: [work.reviewChecks[0].repeat(15), ...work.reviewChecks.slice(1)] };
  const result = await withEndpoint((stage, payload, wire) => {
    stages.push(stage);
    assert.equal(wire.response_format.json_schema.schema.properties.baseRevision, undefined);
    if (stage === "mastermind") {
      assert.equal(wire.response_format.json_schema.schema.properties.objective, undefined);
      assert.equal(wire.response_format.json_schema.schema.properties.immutableConstraints, undefined);
      return respond(wire, detailed);
    }
    if (stage === "draft") {
      assert.equal(wire.response_format.json_schema.schema.properties.allocations, undefined);
      assert.equal(payload.work.objective, "Plan Bilingual printmaking lab for 24 attendees on 2027-03-03 within the organizer’s requirements.");
      assert.equal(payload.work.packages[0].assignment, detailed.schedule);
      assert.deepEqual(payload.work.priorities, detailed.priorities);
      assert.deepEqual(payload.work.acceptanceChecks, detailed.reviewChecks);
      const { criterion: _criterion, ...task } = draft.tasks[0];
      return respond(wire, { ...draft, tasks: [task] });
    }
    if (stage === "draft_fields") {
      assert.deepEqual(payload.replacements.map((row: { path: unknown }) => row.path), [["tasks", 0, "criterion"]]);
      assert.deepEqual(payload.partial.activities, draft.activities);
      return respond(wire, { replacement1: draft.tasks[0].criterion });
    }
    assert.equal(stage, "devil");
    assert.equal(payload.event.activities[1].id, "press-demo");
    assert.equal(payload.event.activities[1].start, 600);
    assert.equal(payload.event.activities[1].costId, "press-hire");
    assert.equal(payload.event.tasks[1].owner, "Studio manager");
    assert.deepEqual(payload.event.risks[0].linkedIds, ["task-1"]);
    return respond(wire, pass);
  }, () => orchestrate({ request, client: createClient(env), signal: signal() }));
  assert.deepEqual(stages, ["mastermind", "draft", "draft_fields", "devil"]);
  assert.equal(result.plan?.tasks[0].criterion, draft.tasks[0].criterion);
  assert.equal(result.trace.protocol, "decisions-v2");
  assert.ok(result.plan && await auditMatches(result.plan));
});

test("a bad critic reference is repaired without dropping the original blocking finding", async () => {
  const stated = { kind: "practical", severity: "blocker", entities: ["unknown-aisle"], observed: "The raised press area bars a wheelchair route.",
    required: "A verified step-free route for all attendees.", repair: "Confirm an accessible alternate position with the organizer." };
  const stages: string[] = [];
  const result = await withEndpoint((stage, payload, wire) => {
    stages.push(stage);
    if (stage === "mastermind") return respond(wire, work);
    if (stage === "draft") return respond(wire, draft);
    if (stage === "devil") return respond(wire, { verdict: "blocked", findings: [stated] });
    assert.equal(stage, "devil_fields");
    assert.deepEqual(payload.replacements[0].path, ["findings", 0, "entities"]);
    assert.equal(payload.partial.findings[0].observed, stated.observed);
    return respond(wire, { replacement1: ["studio"] });
  }, () => orchestrate({ request, client: createClient(env), signal: signal() }));
  assert.deepEqual(stages, ["mastermind", "draft", "devil", "devil_fields"]);
  assert.equal(result.audit?.verdict, "blocked");
  assert.deepEqual(result.audit?.issues[0].entityIds, ["studio"]);
  assert.equal(result.audit?.issues[0].observed, stated.observed);
  assert.equal(result.plan, null);
});

test("catalog references are typed separately and only explicit activity bindings resolve", () => {
  const inputs = { ...creationInputs(request), baseRevision: crypto.randomUUID() };
  const wire = decisionWireSchema("draft", inputs);
  const { due: _due, ...planningTask } = draft.tasks[0];
  const withCitations = { ...draft,
    activities: draft.activities.map(({ start, end, ...activity }) => ({ ...activity, ...(start !== undefined && end !== undefined ? { duration: end - start } : {}) })),
    tasks: [{ ...planningTask, references: ["requirement:require-demo", "option:press-entry", "evidence:studio-quote"] }] };
  assert.ok(wire.safeParse(withCitations).success);
  for (const rejected of ["option:press-entry", "requirement:require-demo", "task:1", "cost:unknown", "resource:foreign-room"]) {
    assert.equal(wire.safeParse({ ...withCitations, tasks: [{ ...withCitations.tasks[0], links: [rejected] }] }).success, false);
  }
  const historical = { ...draft, tasks: [{ ...draft.tasks[0], links: ["press-demo", "option:press-entry", "studio-quote"] }] };
  const accepted = decodeDecisions("draft", inputs, historical);
  assert.equal(accepted.issues, undefined);
  assert.deepEqual((accepted.output as { tasks: { linkedIds: string[] }[] }).tasks[0].linkedIds, ["press-demo"]);
  const nonexistent = { ...historical, tasks: [{ ...historical.tasks[0], links: ["activity:4", "evidence:unknown"] }] };
  assert.deepEqual(decodeDecisions("draft", inputs, nonexistent).issues?.map(({ path }) => path),
    [["tasks", 0, "links", 0], ["tasks", 0, "links", 1]]);
});

test("localized defects group by row, retain valid decisions and leave time and attempts for the audit", async () => {
  const partial = { ...draft,
    tasks: [{ ...draft.tasks[0], links: ["activity:88", "resource:missing", "cost:unknown"], references: ["option:press-entry"] }],
    risks: [{ ...draft.risks[0], links: ["task:42", "resource:missing", "activity:88"] }],
  };
  for (const [deadlineMs, attemptLimit, qualifies] of [[165_000, 5, true], [40_000, 5, false], [165_000, 3, false]] as const) {
    const calls: string[] = [];
    const result = await withEndpoint((stage, payload, wire) => {
      calls.push(stage);
      if (stage === "mastermind") return respond(wire, work);
      if (stage === "draft") return respond(wire, partial);
      if (stage === "draft_fields") {
        assert.equal(payload.replacements.length, 2);
        const values = { tasks: ["activity:2", "resource:studio", "cost:press-hire"], risks: ["task:1", "resource:studio", "activity:2"] };
        const replacements = Object.fromEntries(payload.replacements.map((item: {
          key: string; fields: { key: string; path: (string | number)[] }[];
        }) => {
          assert.equal(item.fields.length, 3);
          return [item.key, Object.fromEntries(item.fields.map(({ key, path }) => [key, values[path[0] as keyof typeof values][Number(path[3])]]))];
        }));
        return respond(wire, replacements);
      }
      assert.equal(stage, "devil");
      assert.equal(payload.event.tasks[0].label, draft.tasks[0].label);
      assert.deepEqual(payload.event.tasks[0].referenceIds, ["press-entry"]);
      assert.deepEqual(payload.event.tasks[0].linkedIds, ["press-demo", "studio", "press-hire"]);
      return respond(wire, pass);
    }, () => orchestrate({ request, client: createClient(env), signal: signal(), deadlineMs, attemptLimit }));
    assert.deepEqual(calls, qualifies ? ["mastermind", "draft", "draft_fields", "devil"] : ["mastermind", "draft"]);
    if (qualifies) assert.ok(result.plan && await auditMatches(result.plan));
    else assert.equal(result.plan, null);
  }
});

test("malformed replies are retained safely, and an unfinished scope cannot advance", async () => {
  for (const finish of ["stop", "length"]) {
    let calls = 0;
    await withEndpoint((stage, _payload, wire) => {
      calls += 1;
      assert.equal(stage, "mastermind");
      return respond(wire, '{"schedule": "Bearer fixture-never-persist https://fixture.example/v1 Bad JSON', finish);
    }, async () => {
      const client = createClient(env, {}, { retainEvidence: true });
      await assert.rejects(client.invoke("mastermind", { brief: request.brief, catalog: request.catalog }, signal()), (error: unknown) => {
        assert.ok(error instanceof ModelOutputError);
        assert.equal(error.evidence?.finishReason, finish);
        assert.match(error.evidence?.completion ?? "", /Bad JSON/);
        assert.doesNotMatch(JSON.stringify(error.evidence), /fixture-never-persist|fixture.example|discard hidden trace/);
        assert.equal(error.correction, undefined);
        return true;
      });
      const result = await orchestrate({ request, client, signal: signal() });
      assert.equal(result.plan, null);
      assert.equal(result.run.attempts.length, 1);
      assert.equal(calls, 2);
    });
  }
});

test("contradictory pinned times are stopped before invoking the decision contracts", async () => {
  const result = await withEndpoint(() => assert.fail("Contradictory input reached a model"), () => orchestrate({
    request: { ...request, brief: { ...request.brief, requirements: [...request.brief.requirements,
      { id: "unsatisfiable-start", kind: "start-after", targetId: "press-demo", minute: 690 }] } },
    client: createClient(env), signal: signal(),
  }));
  assert.equal(result.status, "blocked");
  assert.equal(result.run.attempts.length, 0);
});

test("provisional overspend changes the cited allocation only and audits the retained event", async () => {
  const estimateRequest = { ...request, catalog: { ...request.catalog, costs: [] } };
  const estimateDraft = { ...draft, activities: draft.activities.map((row, i) => i === 1 ? { ...row, start: 600, end: 660, cost: "allocation:1" } : row),
    allocations: [{ label: "Facilitation and studio allocation", amount: 110_000, rationale: "Provisional placeholder for actual organizer quotes." }] };
  const stages: string[] = [];
  const result = await withEndpoint((stage, payload, wire) => {
    stages.push(stage);
    if (stage === "mastermind") return respond(wire, work);
    if (stage === "draft") return respond(wire, estimateDraft);
    if (stage === "repair") {
      const rule = payload.checks.find((row: { ruleId: string }) => row.ruleId === "budget-headroom");
      const ref = payload.issueNumbers.find((row: { id: string }) => row.id === rule.id).number;
      assert.equal(payload.allowAllocationChanges, true);
      return respond(wire, { addresses: [ref], changes: [{ op: "set-allocation", target: "estimate-1", amount: 85_000, reason: "Meet the known reserve-adjusted allowance." }] });
    }
    assert.equal(stage, "devil");
    if (stages.length === 5) {
      assert.equal(payload.event.activities[1].label, estimateDraft.activities[1].label);
      assert.equal(selectedOption(payload.event.costs[0])?.allInUnitPrice, 85_000);
    }
    return respond(wire, pass);
  }, () => orchestrate({ request: estimateRequest, client: createClient(env), signal: signal() }));
  assert.deepEqual(stages, ["mastermind", "draft", "devil", "repair", "devil"]);
  assert.equal(result.status, "review", result.message);
  assert.ok(result.plan && await auditMatches(result.plan));
});

test("a protected catalog floor rejects an impossible budget before using an agent", async () => {
  const result = await withEndpoint(() => assert.fail("A proven impossible budget reached a model"), () => orchestrate({
    request: { ...request, brief: { ...request.brief, budget: 20_000 } }, client: createClient(env), signal: signal(),
  }));
  assert.equal(result.status, "blocked");
  assert.equal(result.run.attempts.length, 0);
  assert.deepEqual(result.checks[0].entityIds, ["press-hire"]);
});

test("a Workhorse patch repairs one bad reference and retains its other changes", async () => {
  const working = await withEndpoint((stage, _payload, wire) => respond(wire, stage === "mastermind" ? work : stage === "draft" ? draft : pass),
    () => orchestrate({ request, client: createClient(env), signal: signal() }));
  assert.ok(working.plan);
  const event = working.plan;
  const input = { event, baseRevision: event.revision, allowedIssueIds: ["check-1"] };
  const changes = [
    { op: "update-task", target: "task-1", change: { due: 560 }, reason: "Leave setup time for briefing." },
    { op: "update-risk", target: "risk-1", change: { linkedIds: ["invented-task"] }, reason: "Keep the access risk linked to a real task." },
  ];
  await withEndpoint((stage, payload, wire) => {
    if (stage === "repair") return respond(wire, { addresses: [1], changes });
    assert.equal(stage, "repair_fields");
    assert.deepEqual(payload.replacements[0].path, ["changes", 1, "change", "linkedIds", 0]);
    assert.deepEqual(payload.partial.changes[0], changes[0]);
    return respond(wire, { replacement1: "press-hire" });
  }, async () => {
    const client = createClient(env);
    let correction: ModelOutputError["correction"];
    await assert.rejects(client.invoke("repair", input, signal()), (error: unknown) => {
      assert.ok(error instanceof ModelOutputError && error.correction);
      correction = error.correction;
      return true;
    });
    const { output } = await client.invoke("repair", input, signal(), correction);
    assert.equal(output.baseRevision, event.revision);
    assert.deepEqual(output.addressedIssueIds, ["check-1"]);
    assert.deepEqual(output.operations.map((row) => row.op), ["put-task", "put-risk"]);
    assert.equal(output.operations[0].op === "put-task" && output.operations[0].task.due, 560);
  });
});

test("the printmaking draft is resource-scheduled before the critic sees it", async () => {
  const calls: string[] = [];
  let reviewed: { event: { activities: { start: number; end: number }[] }; authoritativeFacts: { activityPreparation: { activity: string }[] }; checks: { ruleId: string }[] } | undefined;
  const result = await withEndpoint((stage, payload, wire) => {
    calls.push(stage);
    if (stage === "mastermind") return respond(wire, work);
    if (stage === "draft") {
      assert.equal(payload.planningConstraints.selectedOptionFacts[0].knownCost, 40_000);
      return respond(wire, { ...draft, activities: [{ ...draft.activities[0], start: 565, end: 610 }, ...draft.activities.slice(1)] });
    }
    assert.equal(stage, "devil");
    reviewed = payload;
    return respond(wire, pass);
  }, () => orchestrate({ request, client: createClient(env), signal: signal() }));
  assert.deepEqual(calls, ["mastermind", "draft", "devil"]);
  const transition = result.trace.entries.find((entry) => entry.type === "transition" && entry.detail.includes("before independent review"));
  assert.ok(transition?.type === "transition" && transition.from && transition.to === result.plan?.revision,
    JSON.stringify({ message: result.message, transition, checks: result.checks, attempts: result.run.attempts.map(({ finding }) => finding) }));
  assert.ok(reviewed);
  assert.ok(reviewed.event.activities[0].end <= 600);
  assert.equal(reviewed.event.activities[1].start, 600);
  assert.ok(reviewed.authoritativeFacts.activityPreparation.some((item) => item.activity === "press-demo"));
  assert.ok(!reviewed.checks.some((check) => check.ruleId === "resource-overlap"));
  assert.ok(result.plan && await auditMatches(result.plan));
});

test("a radio studio correction resolves forward activity and task links before a fresh audit", async () => {
  const radio: typeof request = {
    ...request, brief: { ...request.brief, type: "Community radio recording", requirements: [], notes: "Record an ensemble take and hold a listening session.", guests: 12 },
    catalog: { costs: [], evidence: [], resources: [{ id: "recording-studio", label: "Recording studio", capacity: null, exclusive: true }] },
  };
  const recording = {
    assumptions: [], risks: [], allocations: [{ label: "Producer allocation", amount: 10_000, rationale: "Provisional producer costs for the recording." }],
    activities: [
      { label: "Microphone check", kind: "setup", start: 540, end: 565, coversGuests: false },
      { label: "Ensemble take", kind: "program", start: 580, end: 675, coversGuests: true },
      { label: "Equipment reset", kind: "teardown", start: 800, end: 840, coversGuests: false },
    ],
    tasks: [{ label: "Rehearse the cues", owner: "Producer", due: 570, deadlineKind: "prepare", criterion: "The cue sheet matches all contributors.", links: ["activity:2"] }],
  };
  const scope = { priorities: ["Record the entire ensemble"], schedule: "Leave room for playback and studio reset", budget: "Keep the producer amount provisional",
    checklist: "Assign a producer and playback operator", reviewChecks: ["Keep microphones checked", "Protect the ensemble take", "Check studio reset"] };
  const finding = { kind: "practical", severity: "blocker", entities: [], observed: "The organizer requested a listening session and the draft lacks one.",
    required: "The group should hear the complete take.", repair: "Add an all-guest playback slot with preparation and execution assigned." };
  const changes = [
    { op: "create-risk", key: "monitor-failure", reason: "Track the playback contingency.", change: {
      label: "Monitors fail", owner: "Audio lead", response: "Test the spare playback system.", linkedIds: ["local:playback", "local:playback-prep"],
    } },
    { op: "create-task", key: "playback-prep", reason: "Assign preparation for the session.", change: {
      label: "Queue the recording", owner: "Audio lead", due: 690, deadlineKind: "prepare", criterion: "The full take is playable.", linkedIds: ["local:playback"],
    } },
    { op: "create-activity", key: "playback", reason: "Honor the listening session.", change: {
      label: "Listen to the complete take", kind: "program", start: 700, end: 760, coversGuests: true, resourceIds: ["recording-studio"], after: [{ id: "activity-2", buffer: 10 }],
    } },
    { op: "create-task", key: "playback-execution", reason: "Assign the playback handoff.", change: {
      label: "Play the mastered take", owner: "Operator", due: 720, deadlineKind: "execute", criterion: "Guests hear the full take.", linkedIds: ["local:playback"],
    } },
    { op: "create-task", key: "studio-signoff", reason: "Verify equipment return.", change: {
      label: "Sign equipment return", owner: "Studio lead", due: 840, deadlineKind: "complete", criterion: "Studio signs the equipment return.", linkedIds: ["activity-3"],
    } },
  ];
  for (const invalid of [false, true]) {
    let audits = 0;
    const result = await withEndpoint((stage, payload, wire) => {
      if (stage === "mastermind") return respond(wire, scope);
      if (stage === "draft") return respond(wire, recording);
      if (stage === "repair") {
        const numbered = payload.issueNumbers.find(({ id }: { id: string }) => id === "audit-1").number;
        const proposed = structuredClone(changes);
        if (invalid) {
          proposed[2].change.start = 650;
          proposed[1].change.due = 710;
          proposed[0].change.response = "Headroom is 70,000 minor units.";
        }
        return respond(wire, { addresses: [numbered], changes: proposed });
      }
      audits++;
      return respond(wire, audits === 1 ? { verdict: "revise", findings: [finding] } : pass);
    }, () => orchestrate({ request: radio, client: createClient(env), signal: signal() }));
    if (invalid) {
      assert.equal(audits, 1);
      assert.equal(result.plan, null);
      const rules = result.checks.map(({ ruleId }) => ruleId);
      for (const rule of ["resource-overlap", "task-deadline", "incorrect-budget-claim"]) assert.ok(rules.includes(rule), rule);
    } else {
      assert.equal(audits, 2);
      assert.ok(result.plan && await auditMatches(result.plan), result.message);
      const playback = result.plan.activities.find(({ label }) => label === "Listen to the complete take");
      const prep = result.plan.tasks.find(({ label }) => label === "Queue the recording");
      assert.ok(playback && prep && playback.id !== "playback" && prep.linkedIds.includes(playback.id));
      assert.deepEqual(result.plan.risks[0].linkedIds, [playback.id, prep.id]);
      const base = result.plan;
      const incorrectAudit = decodeDecisions("devil", { event: base, allowedEntityIds: [playback.id, prep.id] }, {
        verdict: "revise", findings: [{ ...finding, entities: [playback.id],
          basis: { kind: "preparation-missing", activity: playback.id }, observed: "Playback lacks a preparation owner." }],
      });
      assert.equal(incorrectAudit.issues?.[0].code, "contradicts-plan");
      assert.match(incorrectAudit.issues?.[0].message ?? "", new RegExp(prep.id));
      assert.deepEqual(incorrectAudit.issues?.map(({ path }) => path), [["findings", 0], ["verdict"]]);
      const rejected = decodeDecisions("repair", { event: base, baseRevision: base.revision, allowedIssueIds: [] }, {
        addresses: [], changes: [{ ...changes[0], change: { ...changes[0].change, linkedIds: ["local:missing-task"] } }],
      });
      assert.equal(rejected.issues?.[0].code, "reference");
      assert.throws(() => applyPatch(base, "stale", { baseRevision: base.revision, addressedIssueIds: [], operations: [] }, new Date().toISOString()), /stale revision/);
    }
  }
});

test("a punctuation-only priority requests only that priority before drafting or independent audit", async () => {
  for (const correction of [",", work.priorities[0]]) {
    const stages: string[] = [];
    const result = await withEndpoint((stage, payload, wire) => {
      stages.push(stage);
      if (stage === "mastermind") return respond(wire, { ...work, priorities: [","] });
      if (stage === "mastermind_fields") {
        assert.deepEqual(payload.replacements.map((row: { path: unknown }) => row.path), [["priorities", 0]]);
        assert.equal(payload.partial.schedule, work.schedule);
        return respond(wire, { [payload.replacements[0].key]: correction });
      }
      if (stage === "draft") {
        assert.deepEqual(payload.work.priorities, work.priorities);
        return respond(wire, draft);
      }
      assert.equal(stage, "devil");
      return respond(wire, pass);
    }, () => orchestrate({ request, client: createClient(env), signal: signal() }));
    if (correction === ",") {
      assert.deepEqual(stages, ["mastermind", "mastermind_fields"]);
      assert.equal(result.plan, null);
    } else {
      assert.deepEqual(stages, ["mastermind", "mastermind_fields", "draft", "devil"]);
      assert.equal(result.status, "review");
      assert.ok(result.plan && await auditMatches(result.plan));
    }
  }
});
