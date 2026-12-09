import assert from "node:assert/strict";
import { test } from "node:test";
import { creationInputs, orchestrate, type RunEvent } from "../src/server/orchestrate";
import { createClient, ModelOutputError } from "../src/server/provider";
import { auditMatches } from "../src/domain/state";
import { repairCafe } from "../scripts/scenarios";
import { qualificationMilestones, qualify } from "../scripts/qualification";
import { neonQualification } from "../src/server/inference-profile";
import { geminiSchema } from "../src/server/gemini-schema";

const model = "gemini-4-hydrogen";
const env = { AI_PROVIDER: "gemini", AI_ENABLED: "true", AI_MODEL: model, GEMINI_API_KEY: "fixture-gemini-key", AI_MAX_COMPLETION_TOKENS: "8192" };
const briefObjective = "Preserve the entered venue, the all-guest orientation, and the bookable access window. ".repeat(5).trim();
const scope = { schedule: briefObjective, budget: "Protect entered prices and keep the reserve", checklist: "Assign distinct setup and check-in tasks",
  priorities: ["Keep the event within access"], reviewChecks: ["Support all guests", "Keep the meal plan", "Check venue turnaround"] };
const draft = {
  assumptions: [], risks: [],
  activities: [
    { label: "Main hall setup", kind: "setup", start: 520, end: 550, coversGuests: false },
    { label: `Entrance banner ${"with organizer-approved placement and removable fixings ".repeat(3).trim()}`,
      kind: "setup", start: 555, end: 575, coversGuests: false, optional: true, cost: "cost:welcome-banner" },
    { label: "Café orientation", kind: "program", start: 600, end: 630, coversGuests: true, after: [{ slot: 1, buffer: 10 }] },
    { label: "Repair station work", kind: "program", start: 635, end: 710, coversGuests: false, cost: "cost:repair-kits" },
    { label: "All-guest meal", kind: "program", start: 720, end: 760, coversGuests: true, cost: "cost:clinic-meals" },
    { label: "Collection and room reset", kind: "teardown", start: 800, end: 850, coversGuests: false },
  ],
  tasks: [
    { label: "Confirm entrance banner mounting", owner: "Venue lead", due: 530, deadlineKind: "prepare", criterion: "Obtain the approved installation plan.", links: ["activity:2", "cost:welcome-banner"] },
    { label: "Prepare orientation materials", owner: "Program lead", due: 560, deadlineKind: "prepare", criterion: "Confirm accessibility, assembly and station lists.", links: ["activity:3"] },
    { label: "Brief repair station leads", owner: "Repair lead", due: 610, deadlineKind: "prepare", criterion: "Confirm each station is staffed and equipped.", links: ["activity:4"] },
    { label: "Confirm meal coverage and dietary needs", owner: "Food lead", due: 680, deadlineKind: "prepare", criterion: "Record all 72 meals and dietary arrangements.", links: ["activity:5", "cost:clinic-meals"] },
  ],
};

function stream(frames: object[]) {
  const encoder = new TextEncoder();
  const raw = frames.map((part) => `data: ${JSON.stringify(part)}\r\n\r\n`).join("");
  const bytes = encoder.encode(raw);
  return new Response(new ReadableStream({ start(controller) {
    for (let index = 0; index < bytes.length; index += 13) controller.enqueue(bytes.slice(index, index + 13));
    controller.close();
  } }), { headers: { "content-type": "text/event-stream" } });
}

function answer(text: string, responseId: string, end = true) {
  return stream([
    { modelVersion: model, responseId, candidates: [{ index: 0, content: { parts: [{ thought: true, text: "internal reasoning fixture must be omitted" }] } }] },
    { candidates: [{ index: 0, content: { parts: [{ text: text.slice(0, 11) }] } }] },
    { candidates: [{ index: 0, content: { parts: [{ text: text.slice(11) }] }, ...(end ? { finishReason: "STOP" } : {}) }],
      usageMetadata: { promptTokenCount: 344, candidatesTokenCount: 200, thoughtsTokenCount: 90, totalTokenCount: 634 } },
  ]);
}

test("Hydrogen localhost qualification sends buffered XHIGH with the full output allowance", async (t) => {
  const configuration = { ...env, AI_MAX_COMPLETION_TOKENS: "32768", PLANCODA_INFERENCE_PROFILE: "gemini-qualification",
    GEMINI_FREE_TIER_CONFIRMED: "true" };
  assert.throws(() => createClient({ ...configuration, GEMINI_FREE_TIER_CONFIRMED: "false" }), /authorized provider/);
  const client = createClient(configuration, {}, { retainEvidence: true });
  for (const stage of ["mastermind", "draft", "devil"] as const) {
    assert.equal(client.effortFor?.(stage), "xhigh");
    assert.equal(client.completionLimitFor?.(stage), 32_768);
    assert.equal(client.thinkingBudgetFor?.(stage), undefined);
  }
  const visible = {
    schedule: { decision: "Schedule the opening before the meal.", check: "Confirm the room access time." },
    budget: { decision: "Preserve the entered meal price.", check: "Verify the reserve still fits." },
    checklist: { decision: "Assign owners before setup.", check: "Confirm every required session has a preparation owner." },
    tradeoff: "Protect accessibility staffing before discretionary purchases.",
  };
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`);
    const { generationConfig } = JSON.parse(String(options.body));
    assert.equal(generationConfig.maxOutputTokens, 32_768);
    assert.deepEqual(generationConfig.thinkingConfig, { thinkingLevel: "XHIGH", includeThoughts: false });
    assert.equal(generationConfig.responseJsonSchema.properties.schedule.type, "object");
    return Response.json({ modelVersion: model, responseId: "gemini-buffered-fixture",
      candidates: [{ finishReason: "STOP", content: { parts: [{ thought: true, text: "private fixture" }, { text: JSON.stringify(visible) }] } }],
      usageMetadata: { promptTokenCount: 1200, thoughtsTokenCount: 15000, candidatesTokenCount: 250, totalTokenCount: 16450 },
    });
  });
  const result = await client.invoke("mastermind", creationInputs(repairCafe), new AbortController().signal);
  assert.equal(result.evidence?.completion, JSON.stringify(visible));
  assert.deepEqual(result.output.acceptanceChecks, [visible.schedule.check, visible.budget.check, visible.checklist.check]);
  assert.equal(result.usage.thinkingTokens, 15000);
});

test("Neon sends a small Workhorse schema while validating complete decisions and references locally", async (t) => {
  const configuration = { ...env, AI_MODEL: neonQualification.model, PLANCODA_INFERENCE_PROFILE: "gemini-qualification",
    PLANCODA_NEON_AUTHORIZED_USD: neonQualification.authorizationUsd };
  assert.throws(() => createClient({ ...configuration, PLANCODA_NEON_AUTHORIZED_USD: "" }), /authorized provider/);
  const client = createClient(configuration, {}, { retainEvidence: true });
  assert.deepEqual((["mastermind", "draft", "devil"] as const).map((stage) => client.effortFor?.(stage)), ["medium", "medium", "medium"]);
  const baseRevision = crypto.randomUUID();
  const input = { ...creationInputs(repairCafe), baseRevision };
  let countedTokens = 3800;
  let result = draft;
  let generations = 0;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    const isCount = url.endsWith(":countTokens");
    const payload = isCount ? body.generateContentRequest : body;
    assert.equal(payload.generationConfig.thinkingConfig.thinkingLevel, "MEDIUM");
    assert.equal(payload.generationConfig.maxOutputTokens, 8192);
    const schema = payload.generationConfig.responseJsonSchema;
    assert.deepEqual(schema.required, ["assumptions", "activities", "tasks", "risks"]);
    assert.deepEqual(schema.properties.activities.items.required, ["label", "kind", "coversGuests"]);
    assert.deepEqual(schema.properties.tasks.items.required, ["deadlineKind", "label", "owner", "criterion", "links"]);
    assert.deepEqual(schema.properties.risks.items.required, ["label", "owner", "response", "links"]);
    assert.equal(schema.properties.activities.items.properties.after.items.properties.slot.type, "integer");
    assert.doesNotMatch(JSON.stringify(schema), /"(?:anyOf|enum|maxItems|minItems|maximum|minimum|pattern)":/);
    assert.match(payload.systemInstruction.parts[0].text, /after\?: array of \(\{slot: integer, buffer: integer\}\)/);
    assert.match(payload.systemInstruction.parts[0].text, /deadlineKind: "prepare"/);
    assert.doesNotMatch(payload.systemInstruction.parts[0].text, /activity:32/);
    if (isCount) return Response.json({ totalTokens: countedTokens });
    assert(url.endsWith(":generateContent"));
    generations++;
    return Response.json({ modelVersion: neonQualification.model, responseId: "neon-workhorse-fixture",
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(result) }] } }],
      usageMetadata: { promptTokenCount: 3800, candidatesTokenCount: 900, thoughtsTokenCount: 1200 },
    });
  });
  const reply = await client.invoke("draft", input, new AbortController().signal);
  assert.equal(reply.output.baseRevision, baseRevision);
  assert.equal(reply.output.activities[4].costId, "clinic-meals");

  const invalid = structuredClone(draft);
  invalid.tasks[0].links = ["cost:invented-supplier"];
  result = invalid;
  await assert.rejects(client.invoke("draft", input, new AbortController().signal), (error) => {
    assert(error instanceof ModelOutputError);
    assert.deepEqual(error.evidence?.issues.map(({ path }) => path), [["tasks", 0, "links", 0]]);
    return true;
  });
  result = { ...draft, tasks: Array.from({ length: 33 }, () => draft.tasks[0]) };
  await assert.rejects(client.invoke("draft", input, new AbortController().signal), (error) => {
    assert(error instanceof ModelOutputError);
    assert(error.evidence?.issues.some((issue) => issue.code === "too_big" && issue.path[0] === "tasks"));
    return true;
  });
  countedTokens = neonQualification.inputTokens + 1;
  await assert.rejects(client.invoke("draft", input, new AbortController().signal), (error) => {
    assert(error instanceof ModelOutputError);
    assert.equal(error.evidence?.status, 422);
    return true;
  });
  assert.equal(generations, 3);
});

test("Gemini field replacements retain exact nested group keys and fold related field branches", () => {
  const { schema } = geminiSchema({
    type: "object", required: ["replacement1"], properties: {
      replacement1: {
        type: "object", required: ["field1", "field2"], properties: {
          field1: { type: "string", enum: ["example-target"] },
          field2: { anyOf: [
            { type: "object", properties: { deadlineKind: { type: "string", const: "prepare" }, leadMinutes: { type: "integer" } }, required: ["deadlineKind"] },
            { type: "object", properties: { deadlineKind: { type: "string", const: "execute" } }, required: ["deadlineKind"] },
          ] },
        },
      },
    },
  });
  assert.deepEqual(schema, {
    type: "object", required: ["replacement1"], additionalProperties: false, properties: {
      replacement1: { type: "object", required: ["field1", "field2"], additionalProperties: false, properties: {
        field1: { type: "string" },
        field2: { type: "object", required: ["deadlineKind"], additionalProperties: false, properties: {
          deadlineKind: { type: "string" }, leadMinutes: { type: "integer" },
        } },
      } },
    },
  });
});

test("native Gemini transport keeps the same three-agent creation and independently audited recovery", async () => {
  const prior = globalThis.fetch;
  const called: string[] = [];
  const progress: RunEvent[] = [];
  let fixtureError: unknown;
  const respond: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    assert.equal(request.url, `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`);
    assert.equal(request.headers.get("x-goog-api-key"), env.GEMINI_API_KEY);
    assert.equal(request.redirect, "error");
    const body = await request.json();
    const content = JSON.parse(body.contents[0].parts[0].text);
    const wire = body.generationConfig;
    assert.equal(wire.responseMimeType, "application/json");
    assert.equal(wire.thinkingConfig.includeThoughts, false);
    const fields = wire.responseJsonSchema.properties;
    let result;
    if (fields.schedule) {
      called.push("mastermind");
      assert.equal(wire.thinkingConfig.thinkingLevel, "HIGH");
      result = scope;
    } else if (fields.activities) {
      called.push("draft");
      assert.equal(wire.thinkingConfig.thinkingLevel, "LOW");
      assert.equal(wire.maxOutputTokens, 6144);
      assert.equal(content.work.packages[0].assignment, briefObjective);
      assert.equal(fields.allocations, undefined);
      result = draft;
    } else if (fields.changes) {
      called.push("repair");
      assert.equal(content.requiredSelections.length, 2);
      assert.equal(fields.changes.items.properties.op.type, "string");
      assert(fields.changes.items.required.includes("op"));
      assert(fields.changes.items.required.includes("reason"));
      assert.match(body.systemInstruction.parts[0].text, /op: "create-task"/);
      assert.doesNotMatch(body.systemInstruction.parts[0].text, /op: "set-allocation"/);
      result = { addresses: [], changes: [] };
    } else {
      called.push("devil");
      assert.equal(wire.thinkingConfig.thinkingLevel, "HIGH");
      const change = { kind: "budget", severity: "blocker", entities: [], observed: "Current selections exceed the revised budget allowance.",
        required: "Preserve all 72 meals inside the reserve-adjusted allowance.", repair: "Use the two independently computed supplier choices." };
      result = content.disrupted ? { verdict: "revise", findings: [change] } : { verdict: "pass", findings: [] };
    }
    return answer(JSON.stringify(result), `gemini-fixture-${called.length}`);
  };
  globalThis.fetch = (...args) => respond(...args).catch((error: unknown) => { fixtureError = error; throw error; });
  try {
    const provider = createClient({ ...env, AI_DRAFT_MAX_COMPLETION_TOKENS: "6144" }, {}, { retainEvidence: true });
    const initial = await orchestrate({ request: repairCafe, client: provider, signal: new AbortController().signal, emit(event) { progress.push(event); } });
    if (fixtureError) throw fixtureError;
    assert.ok(initial.plan && await auditMatches(initial.plan), initial.message);
    assert.ok((await qualify("entered-catalog", repairCafe, initial)).passed);
    assert.equal(initial.plan.activities[1].costId, "welcome-banner");
    assert.ok(initial.plan.activities[1].label.length <= 110 && initial.plan.activities[1].label.endsWith("…"));
    assert.equal((await qualificationMilestones("create", initial, model)).creationAudit?.status, "passed");
    assert.equal(initial.run.attempts[0].thinkingTokens, 90);
    assert.equal(initial.run.attempts[0].outputTokens, 290);
    assert.ok(initial.run.attempts[0].stream?.firstVisibleMs !== null);
    assert.ok(progress.some((event) => event.type === "provider-progress"));
    assert.doesNotMatch(JSON.stringify(initial), /internal reasoning fixture/);
    const request = { mode: "recover", plan: initial.plan, budget: 145_000 } as const;
    const recovery = await orchestrate({ request, client: provider, signal: new AbortController().signal });
    if (fixtureError) throw fixtureError;
    assert.ok(recovery.plan && await auditMatches(recovery.plan), recovery.message);
    assert.equal(recovery.plan.parentRevision, initial.plan.revision);
    assert.ok((await qualify("recovery", request, recovery)).passed);
    assert.equal((await qualificationMilestones("recover", recovery, model)).finalVerification?.status, "passed");
    assert.deepEqual(called, ["mastermind", "draft", "devil", "mastermind", "devil", "repair", "devil"]);
  } finally { globalThis.fetch = prior; }
});

test("stream diagnostics preserve partial evidence but refuse incomplete or runaway responses", async () => {
  const prior = globalThis.fetch;
  const context = creationInputs(repairCafe);
  const provider = createClient(env, {}, { retainEvidence: true });
  try {
    globalThis.fetch = async () => answer("{" + " ".repeat(2048) + '"schedule": "JSON"}', "whitespace-fixture");
    await assert.rejects(provider.invoke("mastermind", context, new AbortController().signal), (error) => {
      assert.ok(error instanceof ModelOutputError);
      assert.match(error.message, /2,048 consecutive whitespace/);
      assert.equal(error.stream?.longestWhitespaceRun, 2048);
      assert.equal(error.evidence?.finishReason, "stop");
      return true;
    });
    globalThis.fetch = async () => answer(JSON.stringify(scope), "missing-finish-fixture", false);
    await assert.rejects(provider.invoke("mastermind", context, new AbortController().signal), (error) => {
      assert.ok(error instanceof ModelOutputError);
      assert.match(error.message, /missing-finish-reason/);
      assert.equal(error.evidence?.finishReason, null);
      assert.doesNotMatch(error.evidence?.completion ?? "", /internal reasoning fixture/);
      assert.ok(error.stream?.chunks);
      return true;
    });
  } finally { globalThis.fetch = prior; }
});
