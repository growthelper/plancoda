import assert from "node:assert/strict";
import { test } from "node:test";
import { sampleContent, openSample } from "../src/domain/sample";
import type { Audit, Draft, RunRequest, WorkOrder } from "../src/domain/schema";
import { auditMatches } from "../src/domain/state";
import { orchestrate } from "../src/server/orchestrate";
import { createClient, parseOutput, type AgentClient, type Stage } from "../src/server/provider";

const NOW = "2027-05-10T12:00:00.000Z";
const model = "fixture-qwen";
const pass: Audit = { verdict: "pass", issues: [], unresolvedAssumptions: [] };
const work: WorkOrder = {
  objective: "Coordinate the sample event within its authorized scope.",
  priorities: ["Keep all guests"], immutableConstraints: ["Preserve confirmed work"],
  affectedIds: [],
  packages: [
    { area: "schedule", assignment: "Build the event cadence" },
    { area: "budget", assignment: "Keep spend inside allowance" },
    { area: "checklist", assignment: "Assign preparation owners" },
  ],
  acceptanceChecks: ["Venue is covered", "Budget and reserve reconcile", "Prep has owners"],
};
type Handler = (stage: Stage, payload: any, signal: AbortSignal) => unknown | Promise<unknown>;
function client(handler: Handler): AgentClient {
  return {
    model,
    async invoke(stage, payload, signal) {
      const body = await handler(stage, payload, signal);
      return {
        output: parseOutput(stage, body),
        usage: { model, responseId: "fixture-response", inputTokens: 12, outputTokens: 8, thinkingTokens: null },
      };
    },
  };
}
function draft(baseRevision: string): Draft {
  return {
    baseRevision, assumptions: sampleContent.assumptions, estimates: [],
    activities: structuredClone(sampleContent.activities),
    tasks: structuredClone(sampleContent.tasks), risks: structuredClone(sampleContent.risks),
  };
}
const createRequest: RunRequest = {
  mode: "create", brief: sampleContent.brief,
  catalog: { evidence: sampleContent.evidence, resources: sampleContent.resources, costs: sampleContent.costs },
};
function run(request: RunRequest, handler: Handler, signal = new AbortController().signal, deadlineMs = 4000) {
  return orchestrate({ request, client: client(handler), signal, now: () => NOW, deadlineMs });
}

test("three independent fixture responses exercise clean create and exact audit binding", async () => {
  const calls: Stage[] = [];
  const result = await run(createRequest, (stage, payload) => {
    calls.push(stage);
    if (stage === "mastermind") return work;
    if (stage === "draft") return draft(payload.baseRevision);
    return pass;
  });
  assert.deepEqual(calls, ["mastermind", "draft", "devil"]);
  assert.equal(result.status, "review");
  assert.ok(result.plan && await auditMatches(result.plan));
  assert.equal(result.run.attempts[2].inputTokens, 12);
});

test("false critic pass still triggers a targeted correction and second independent audit", async () => {
  const calls: Stage[] = [];
  const result = await run(createRequest, (stage, payload) => {
    calls.push(stage);
    if (stage === "mastermind") return work;
    if (stage === "draft") {
      const flawed = draft(payload.baseRevision);
      flawed.tasks.find((task) => task.id === "check-in-roster")!.due = 600;
      return flawed;
    }
    if (stage === "repair") {
      const task = payload.event.tasks.find((row: Draft["tasks"][number]) => row.id === "check-in-roster");
      return {
        baseRevision: payload.baseRevision, addressedIssueIds: [payload.checks[0].id],
        operations: [{ op: "put-task", task: { ...task, due: 555 }, reason: "Move preparation before doors open." }],
      };
    }
    return pass;
  });
  assert.deepEqual(calls, ["mastermind", "draft", "devil", "repair", "devil"]);
  assert.equal(result.status, "review");
  assert.ok(result.plan && await auditMatches(result.plan));
  assert.ok(result.run.actions[0].includes("doors open"));
});

test("an impossible budget cannot be accepted after a false critic pass", async () => {
  const result = await run({ ...createRequest, brief: { ...createRequest.brief, budget: 100 } }, (stage, payload) => {
    if (stage === "mastermind") return work;
    if (stage === "draft") return draft(payload.baseRevision);
    if (stage === "repair") return {
      baseRevision: payload.baseRevision,
      addressedIssueIds: [payload.checks[0].id],
      operations: [{ op: "put-task", task: payload.event.tasks[0], reason: "No valid price change exists." }],
    };
    return pass;
  });
  assert.equal(result.status, "needs-attention");
  assert.equal(result.plan, null);
  assert.equal(result.run.attempts.length, 5);
  assert.ok(result.checks.some((row) => row.ruleId === "budget-headroom"));
});

test("recovery makes four role calls and retries a bad patch only with the final audit reserved", async () => {
  for (const rejectFirstRepair of [false, true]) {
    const sequence: Stage[] = [];
    let repair = 0;
    const result = await run({ mode: "recover", plan: openSample(), budget: 8_500_000 }, (stage, payload) => {
      sequence.push(stage);
      if (stage === "mastermind") return work;
      if (stage === "devil") return pass;
      repair += 1;
      const selections = payload.requiredSelections as { id: string; optionId: string | null }[];
      return {
        baseRevision: payload.baseRevision, addressedIssueIds: [],
        operations: selections.map((row, index) => ({
          ...row, op: "select", optionId: rejectFirstRepair && repair === 1 && index === 0 ? "fake-voucher" : row.optionId, reason: "Use entered catalog.",
        })),
      };
    });
    assert.equal(result.status, "review");
    assert.ok(result.plan && await auditMatches(result.plan));
    assert.deepEqual(sequence, rejectFirstRepair ? ["mastermind", "devil", "repair", "repair", "devil"] : ["mastermind", "devil", "repair", "devil"]);
  }
});

test("a failed final audit cannot be presented as the review of a new recovery revision", async () => {
  const accepted = openSample();
  let reviews = 0;
  const result = await run({ mode: "recover", plan: accepted, budget: 8_500_000 }, (stage, payload) => {
    if (stage === "mastermind") return work;
    if (stage === "devil") {
      if (++reviews === 2) throw new Error("Fixture audit transport stopped.");
      return { verdict: "revise", issues: [{
        id: "reported-gap", ruleId: "budget-headroom", kind: "budget", severity: "blocker", entityIds: ["catering"],
        observed: "Budget is exceeded", required: "Stay within the approved budget", repair: "Apply the verified selection.",
      }], unresolvedAssumptions: [] };
    }
    assert.ok(payload.allowedIssueIds.includes("reported-gap"));
    return {
      baseRevision: payload.baseRevision, addressedIssueIds: ["reported-gap"],
      operations: payload.requiredSelections.map((selection: { id: string; optionId: string | null }) => ({
        ...selection, op: "select", reason: "Use the verified catalog choice.",
      })),
    };
  });
  assert.equal(result.status, "needs-attention");
  assert.equal(result.plan, null);
  assert.equal(result.audit, null);
  assert.equal(result.run.attempts.length, 4);
  assert.equal(result.run.attempts.at(-1)?.status, "error");
  const audits = result.trace.entries.flatMap((entry) => entry.type === "artifact" && entry.output.contract === "Audit" ? [entry.revision] : []);
  const validations = result.trace.entries.filter((entry) => entry.type === "validation");
  assert.equal(audits.length, 1);
  assert.equal(validations.length, 2);
  assert.equal(audits[0], validations[0].revision);
  assert.notEqual(audits[0], validations[1].revision);
});

test("a concrete known floor and contradictory inputs end without model calls", async () => {
  const impossible = await run({ mode: "recover", plan: openSample(), budget: 7_000_000 }, () => assert.fail("Unexpected model call"));
  assert.equal(impossible.status, "blocked");
  assert.equal(impossible.search?.status, "known-floor");
  assert.equal(impossible.run.attempts.length, 0);
  const contradictions = await run({
    ...createRequest,
    brief: { ...createRequest.brief, requirements: [...createRequest.brief.requirements, { id: "force-late", kind: "start-after", targetId: "lunch", minute: 800 }] },
  }, () => assert.fail("Unexpected model call"));
  assert.equal(contradictions.status, "blocked");
  assert.match(contradictions.message, /conflict/);
});

test("cancelled inference preserves the accepted plan and never attempts another role", async () => {
  const accepted = openSample();
  const controller = new AbortController();
  const before = JSON.stringify(accepted);
  const result = await run({ mode: "recover", plan: accepted, budget: 8_500_000 }, async (_stage, _payload, signal) => {
    controller.abort();
    signal.throwIfAborted();
  }, controller.signal);
  assert.equal(result.status, "cancelled");
  assert.equal(result.plan, null);
  assert.equal(result.run.attempts.length, 1);
  assert.equal(JSON.stringify(accepted), before);
});

test("malformed inference does not create a candidate or record a fictitious audit", async () => {
  const result = await run(createRequest, () => ({ wrong: true }));
  assert.equal(result.status, "needs-attention");
  assert.equal(result.plan, null);
  assert.equal(result.run.attempts.length, 1);
  assert.equal(result.run.attempts[0].status, "error");
});

test("OpenAI-compatible client sends the configured effort and schema and records response usage", async () => {
  const previousFetch = globalThis.fetch;
  const requests: Record<string, unknown>[] = [];
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    assert.match(request.url, /\/v1\/chat\/completions$/);
    assert.equal(request.headers.get("authorization"), "Bearer fixture-key");
    requests.push(await request.json());
    return Response.json({
      id: "fixture-response", model, choices: [{ message: { content: JSON.stringify(work), reasoning_content: "private" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 70, completion_tokens_details: { reasoning_tokens: 25 } },
    });
  };
  try {
    const provider = createClient({
      AI_ENABLED: "true", AI_BASE_URL: "https://fixture.example/v1", AI_API_KEY: "fixture-key", AI_MODEL: model,
      AI_REASONING_FIELD: "chat_template_kwargs", AI_MASTERMIND_EFFORT: "high",
    }, {}, { legacy: true });
    const result = await provider.invoke("mastermind", { type: "fixture" }, new AbortController().signal);
    assert.deepEqual(requests[0].chat_template_kwargs, { reasoning_effort: "high", enable_thinking: true });
    assert.equal((requests[0].response_format as { type: string }).type, "json_schema");
    assert.equal(result.usage.thinkingTokens, 25);
    assert.ok(!JSON.stringify(result).includes("private"));
  } finally { globalThis.fetch = previousFetch; }
});

test("Qwen schemas leave string lengths to the server so escaped text can pass constrained decoding", async () => {
  const { compatibleSchema, parseOutput } = await import("../src/server/provider");
  function check(node: unknown) {
    if (!node || typeof node !== "object") return;
    const values = node as Record<string, unknown>;
    if (values.type === "string" || "pattern" in values) {
      assert.equal("minLength" in values, false);
      assert.equal("maxLength" in values, false);
    }
    if ("pattern" in values) {
      assert.equal(new RegExp(String(values.pattern)).test("z".repeat(49)), false);
    }
    for (const next of Object.values(values)) check(next);
  }
  for (const stage of ["mastermind", "draft", "repair", "devil"] as const) check(compatibleSchema(stage));
  assert.throws(() => parseOutput("mastermind", { ...work, affectedIds: ["a".repeat(49)] }));
  assert.throws(() => parseOutput("mastermind", { ...work, objective: "a".repeat(401) }));
  const objective = 'Confirm the café’s "open house" plan\nwith the venue team.';
  assert.equal(parseOutput("mastermind", { ...work, objective }).objective, objective);
});

test("provider failures expose a safe explanation and status without leaking their raw body", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ error: { message: "JSON schema unsupported by XGrammar: fixture-private-provider-body" } }, { status: 400 });
  try {
    const provider = createClient({
      AI_ENABLED: "true", AI_BASE_URL: "https://fixture.example/v1", AI_API_KEY: "fixture-secret", AI_MODEL: model,
    });
    await assert.rejects(provider.invoke("mastermind", {}, new AbortController().signal), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Provider HTTP 400. Structured output was rejected.");
      assert.ok(!String(error).includes("fixture-private-provider-body"));
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("a transport retry with four remaining attempts still reserves repair and final audit together", async () => {
  const calls: Stage[] = [];
  const result = await orchestrate({
    request: createRequest,
    client: client((stage, payload) => {
      calls.push(stage);
      if (stage === "mastermind") return work;
      if (stage === "draft") {
        const flawed = draft(payload.baseRevision);
        flawed.tasks.find((task) => task.id === "check-in-roster")!.due = 600;
        return flawed;
      }
      if (stage === "devil") return pass;
      return assert.fail("The final audit budget was unavailable");
    }),
    now: () => NOW, signal: new AbortController().signal, attemptLimit: 4,
  });
  assert.deepEqual(calls, ["mastermind", "draft", "devil"]);
  assert.equal(result.status, "needs-attention");
  assert.equal(result.plan, null);
});

test("a schema-valid placeholder work order is retained as evidence, retried once, and never sent to Workhorse", async () => {
  const placeholder = {
    ...work, objective: "placeholder",
    packages: work.packages.map((item) => ({ ...item, assignment: "Do work" })),
    acceptanceChecks: ["z", "zz", "zzz"],
  };
  let scoping = 0;
  const result = await run(createRequest, (stage, payload) => {
    if (stage === "mastermind") {
      scoping += 1;
      if (scoping === 1) return placeholder;
      assert.match(payload.feedback[0], /placeholder/);
      return work;
    }
    if (stage === "draft") {
      assert.deepEqual(payload.work, work);
      return draft(payload.baseRevision);
    }
    return pass;
  });
  assert.equal(scoping, 2);
  assert.equal(result.status, "review");
  assert.equal(result.run.attempts.length, 4);
  assert.equal(result.trace.entries.filter((entry) => entry.type === "artifact" && entry.output.contract === "WorkOrder").length, 2);

  const repeatedlyIncomplete = await run(createRequest, (stage) => {
    assert.equal(stage, "mastermind");
    return { ...work, immutableConstraints: ["Keep the hall at [TBD]"] };
  });
  assert.equal(repeatedlyIncomplete.status, "needs-attention");
  assert.equal(repeatedlyIncomplete.run.attempts.length, 2);
  assert.equal(repeatedlyIncomplete.plan, null);
});

test("an isolated generic objective is corrected without changing the rest of the work order", async () => {
  const order = { ...work, objective: "WorkOrder" };
  const objective = "Plan this summit for all guests while preserving the confirmed venue and program.";
  const called: Stage[] = [];
  const result = await run(createRequest, (stage, payload) => {
    called.push(stage);
    if (stage === "mastermind") return order;
    if (stage === "scope-objective") {
      assert.deepEqual(payload.brief, createRequest.brief);
      assert.deepEqual(payload.immutableConstraints, order.immutableConstraints);
      assert.equal(payload.packages, undefined);
      return { objective };
    }
    if (stage === "draft") {
      assert.deepEqual(payload.work, { ...order, objective });
      return draft(payload.baseRevision);
    }
    return pass;
  });
  assert.deepEqual(called, ["mastermind", "scope-objective", "draft", "devil"]);
  assert.equal(result.run.attempts[1].role, "Mastermind");
  assert.ok(result.plan && await auditMatches(result.plan));
  assert.ok(result.trace.entries.some((entry) => entry.type === "artifact" && entry.output.contract === "WorkOrderObjective"));

  const stillGeneric = await run(createRequest, (stage) => {
    if (stage === "mastermind") return order;
    assert.equal(stage, "scope-objective");
    return { objective: "WorkOrder" };
  });
  assert.equal(stillGeneric.plan, null);
  assert.equal(stillGeneric.run.attempts.length, 2);
});

test("a length-truncated or reasoning-only Mastermind response never advances with the larger completion allowance", async () => {
  const original = globalThis.fetch;
  const env = { AI_ENABLED: "true", AI_BASE_URL: "https://fixture.example/v1", AI_API_KEY: "fixture-key", AI_MODEL: model,
    AI_RESPONSE_FORMAT: "json_schema", AI_MAX_COMPLETION_TOKENS: "16384", AI_MASTERMIND_REASONING_TOKENS: "2048" };
  try {
    for (const choice of [
      { message: { content: JSON.stringify(work) }, finish_reason: "length" },
      { message: { content: null, reasoning_content: "Fixture private reasoning" }, finish_reason: "stop" },
      { message: { content: JSON.stringify({ ...work, packages: work.packages.slice(0, 2) }) }, finish_reason: "stop" },
    ]) {
      let requests = 0;
      globalThis.fetch = async (input, init) => {
        requests += 1;
        const request = input instanceof Request ? input : new Request(input, init);
        const body = await request.json();
        assert.equal(body.response_format.json_schema.name, "eventiq_mastermind");
        assert.equal(body.max_completion_tokens, 16384);
        assert.equal(body.thinking_token_budget, 2048);
        return Response.json({ id: "fixture-cap", model, choices: [choice], usage: { prompt_tokens: 500, completion_tokens: 16384 } });
      };
      const result = await orchestrate({ request: createRequest, client: createClient(env, {}, { legacy: true }), signal: new AbortController().signal });
      assert.equal(result.status, "needs-attention");
      assert.equal(result.plan, null);
      assert.equal(requests, 1);
      assert.deepEqual(result.run.attempts.map(({ role, status }) => [role, status]), [["Mastermind", "error"]]);
      assert.equal(result.run.attempts[0].outputTokens, 16384);
    }
  } finally { globalThis.fetch = original; }
});

test("Qwen HIGH plus a reasoning cap is sent on the wire without reducing the completion allowance", async () => {
  const original = globalThis.fetch;
  let body: Record<string, unknown> = {};
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    body = await request.json();
    return Response.json({
      id: "fixture-response", model, choices: [{ message: { content: JSON.stringify(work) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 36, completion_tokens_details: { reasoning_tokens: 15 } },
    });
  };
  const env = { AI_ENABLED: "true", AI_BASE_URL: "https://fixture.example/v1", AI_API_KEY: "fixture-key", AI_MODEL: model, AI_MAX_COMPLETION_TOKENS: "6144" };
  try {
    const provider = createClient({ ...env, AI_MASTERMIND_REASONING_TOKENS: "3072" }, {}, { legacy: true });
    await provider.invoke("mastermind", {}, new AbortController().signal);
    assert.equal(body.reasoning_effort, "high");
    assert.equal(body.thinking_token_budget, 3072);
    assert.equal(body.max_completion_tokens, 6144);
    assert.throws(() => createClient({ ...env, AI_MASTERMIND_REASONING_TOKENS: "5400" }), /leave at least 1024/);
    const withoutThinking = createClient({ ...env, AI_MASTERMIND_EFFORT: "none", AI_MASTERMIND_REASONING_TOKENS: "3072" }, {}, { legacy: true });
    await withoutThinking.invoke("mastermind", {}, new AbortController().signal);
    assert.equal(body.reasoning_effort, "none");
    assert.equal("thinking_token_budget" in body, false);
  } finally { globalThis.fetch = original; }
});

test("a catalog-backed draft is constrained to no estimates and a repeated catalog is repaired without changing entered costs", async () => {
  const { compatibleSchema } = await import("../src/server/provider");
  const properties = compatibleSchema("draft", { enteredCosts: true }).properties as Record<string, { maxItems?: number }>;
  assert.equal(properties.estimates.maxItems, 0);
  const calls: Stage[] = [];
  let generated = 0;
  const result = await run(createRequest, (stage, payload) => {
    calls.push(stage);
    if (stage === "mastermind") return work;
    if (stage === "draft") {
      const answer = draft(payload.baseRevision);
      if (++generated === 1) answer.estimates.push({
        id: "repeated-catering-price", label: "Copied catering estimate", optional: false, quantity: 1,
        allInUnitPrice: 1000, guestsCovered: null, rationale: "Duplicate response content.",
      });
      if (generated === 2) assert.match(payload.feedback.issue, /supplied catalog/);
      return answer;
    }
    return pass;
  });
  assert.deepEqual(calls, ["mastermind", "draft", "draft", "devil"]);
  assert.equal(result.status, "review");
  assert.deepEqual(result.plan?.costs, createRequest.catalog.costs);
});

test("an overspent provisional plan can be recollected from the original brief and must still pass a fresh audit", async () => {
  const request: RunRequest = {
    mode: "create",
    brief: { ...sampleContent.brief, type: "Park film night", notes: "", budget: 50_000, requirements: [] },
    catalog: { costs: [], resources: [], evidence: [] },
  };
  const calls: Stage[] = [];
  const activity = (id: string, label: string, start: number, end: number, kind: Draft["activities"][number]["kind"]) => ({
    id, label, start, end, kind, resourceIds: ["main-venue"], after: [], costId: kind === "program" ? "screen-cost" : null,
    coversGuests: kind === "program", people: null, required: true, active: true,
  });
  let built = 0;
  let audits = 0;
  const result = await run(request, (stage, payload) => {
    calls.push(stage);
    if (stage === "mastermind") return work;
    if (stage === "draft") {
      built += 1;
      if (built === 2) {
        assert.equal(payload.brief.budget, 50_000);
        assert.equal(payload.budgetFacts.spendingAllowance, 45_000);
        assert.ok(payload.feedback.cited.some((item: Audit["issues"][number]) => item.ruleId === "budget-headroom"));
      }
      const answer: Draft = {
        baseRevision: payload.baseRevision, assumptions: [], risks: [],
        estimates: [{ id: "screen-cost", label: "Projection allowance", optional: false, quantity: 1,
          allInUnitPrice: built === 1 ? 68_500 : 40_000, guestsCovered: null, rationale: "Organizer must confirm availability." }],
        activities: [
          activity("setup", "Set projection equipment", 570, 630, "setup"),
          activity("screening", "Film screening", 640, 820, "program"),
          activity("teardown", "Clear the viewing area", 825, 930, "teardown"),
        ],
        tasks: [{ id: "screen-check", label: "Test projected image", owner: "Technical coordinator", due: 620, criterion: "Focus and contrast checked at the back row.",
          linkedIds: ["screening"], status: "open" }],
      };
      return answer;
    }
    if (++audits === 1) {
      assert.equal(payload.budgetFacts.reserve, 5_000);
      assert.deepEqual(payload.budgetFacts.selectedCosts, { knownSpend: 68_500, headroomAtKnownSpend: -23_500, spendIsLowerBound: true });
      return { verdict: "blocked", issues: [], unresolvedAssumptions: [] };
    }
    return pass;
  });
  assert.deepEqual(calls, ["mastermind", "draft", "devil", "draft", "devil"]);
  assert.equal(result.status, "review");
  assert.equal(result.plan?.costs[0].options[0].allInUnitPrice, 40_000);
  assert.ok(result.plan && await auditMatches(result.plan));
});

test("the critic can cite a missing ID actually referenced by the work order without accepting unrelated IDs", async () => {
  const verdict = (target: string): Audit => ({
    verdict: "pass",
    issues: [{ id: "scope-warning", kind: "practical", severity: "warning", entityIds: [target], ruleId: "missing-slot",
      observed: "The proposed warm-up is not scheduled.", required: "An explicit decision on warm-up.", repair: "Confirm whether warm-up is needed." }],
    unresolvedAssumptions: [],
  });
  for (const target of ["warm-up", "unrelated-id"]) {
    const result = await run(createRequest, (stage, payload) => {
      if (stage === "mastermind") return { ...work, affectedIds: ["warm-up"] };
      if (stage === "draft") return draft(payload.baseRevision);
      return verdict(target);
    });
    assert.equal(result.status, target === "warm-up" ? "review" : "needs-attention");
  }
});
