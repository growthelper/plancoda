import assert from "node:assert/strict";
import { test } from "node:test";
import { checkModalReadiness, hostedWindowHasRoom } from "../src/server/modal-serving";
import { maximumQuality, operationDeadline } from "../src/server/inference-profile";
import { createClient, ModelOutputError } from "../src/server/provider";
import { creationInputs } from "../src/server/orchestrate";

const env = {
  AI_ENABLED: "true", AI_MODEL: maximumQuality.model, AI_BASE_URL: "https://qualification.example/v1", AI_API_KEY: "test-secret",
  PLANCODA_INFERENCE_PROFILE: "maximum-quality",
};
const input = creationInputs({
  mode: "create",
  brief: { type: "Listening lab", date: "2027-03-13", guests: 64, currency: "USD", budget: 640_000, reserveBps: 1500,
    timezone: "America/New_York", accessStart: 540, accessEnd: 930, notes: "", requirements: [] },
  catalog: { evidence: [], resources: [], costs: [] },
});

test("maximum-quality applies the same native settings for every stage and rejects bounded overrides", () => {
  const client = createClient(env);
  for (const role of ["mastermind", "scope-objective", "draft", "repair", "devil"] as const) {
    assert.equal(client.effortFor?.(role), "xhigh");
    assert.equal(client.completionLimitFor?.(role), 32_768);
    assert.equal(client.thinkingBudgetFor?.(role), 24_576);
  }
  assert.equal(operationDeadline({}), 165_000);
  assert.equal(operationDeadline(env), 0);
  assert.throws(() => createClient({ ...env, AI_STREAM_OUTPUT: "true" }), /AI_STREAM_OUTPUT conflicts/);
  assert.throws(() => createClient({ ...env, AI_MASTERMIND_REASONING_TOKENS: "2048" }), /AI_MASTERMIND_REASONING_TOKENS conflicts/);
  assert.throws(() => createClient({ ...env, PLAN_DEADLINE_MS: "165000" }), /PLAN_DEADLINE_MS conflicts/);
});

test("localhost roles share useful time after startup and reserve time for evidence and shutdown", () => {
  const start = Date.UTC(2026, 11, 9, 12);
  const cutoff = start + maximumQuality.sessionMs - maximumQuality.teardownSeconds * 1000;
  const running = { ...env, PLANCODA_LIVE_UNTIL: new Date(cutoff).toISOString() };
  const submittedAfterReadiness = start + 165_000;
  assert.equal(maximumQuality.minimumOperationMs, 600_000);
  assert.equal(operationDeadline(running, submittedAfterReadiness), 700_000);
  const admission = maximumQuality.minimumOperationMs + maximumQuality.verificationMs;
  assert.equal(hostedWindowHasRoom(running, admission + 4_000, submittedAfterReadiness), true);
  assert.equal(hostedWindowHasRoom(running, admission, cutoff - admission + 1), false);
  assert.equal(operationDeadline(running, cutoff), 0);
});

test("maximum-quality requires attested settings and the full attempt window", async () => {
  const engine = { ...maximumQuality, ready: true, deliveryMode: "buffered-job", reasoningField: "chat_template_kwargs", verifiedEffort: "xhigh" };
  const signal = new AbortController().signal;
  const check = (configuration: object, attempts: number) => checkModalReadiness(env, signal, async () =>
    Response.json({ engine: configuration, limit: 5, attempts }));
  assert.equal(await check(engine, 0), "ready");
  assert.equal(await check({ ...engine, verifiedEffort: "high" }, 0), "unavailable");
  assert.equal(await check({ ...engine, contextTokens: 32768 }, 0), "unavailable");
  assert.equal(await check(engine, 1), "unavailable");
});

test("buffered jobs keep the complete sanitized final answer and report the precise scope field", async (t) => {
  const calls: string[] = [];
  const decision = {
    schedule: { decision: "Schedule the sound check before the listening lab.", check: "Verify the studio handback time." },
    budget: { decision: "Keep room rental inside the spending allowance.", check: "Verify the studio handback time." },
    checklist: { decision: "Assign a caption lead for each session.", check: "Confirm both captions checks are assigned." },
    tradeoff: "Protect caption coverage before buying decorations.",
  };
  t.mock.method(globalThis, "fetch", async (_url: URL, options: RequestInit) => {
    calls.push(options.method!);
    if (options.method === "POST") {
      const request = JSON.parse(String(options.body));
      assert.deepEqual(request.chat_template_kwargs, { reasoning_effort: "xhigh", enable_thinking: true });
      assert.equal(request.max_completion_tokens, 32_768);
      assert.equal(request.thinking_token_budget, 24_576);
      assert.equal(request.stream, false);
      assert.equal(request.min_tokens, undefined);
      assert.equal(request.response_format.json_schema.strict, true);
      return Response.json({ status: "accepted" }, { status: 202 });
    }
    if (calls.length === 2) return Response.json({ status: "pending" }, { status: 202 });
    return Response.json({
      model: maximumQuality.model, id: "chatcmpl-buffered-fixture",
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify(decision), reasoning_content: "private fixture text" } }],
      usage: { prompt_tokens: 1200, completion_tokens: 25_200, completion_tokens_details: { reasoning_tokens: 24_576 } },
    });
  });
  const client = createClient(env, {}, { retainEvidence: true });
  await assert.rejects(client.invoke("mastermind", input, new AbortController().signal), (error) => {
    assert(error instanceof ModelOutputError);
    assert.equal(error.usage.responseId, "chatcmpl-buffered-fixture");
    assert.equal(error.usage.thinkingTokens, 24_576);
    assert.equal(error.evidence?.completion, JSON.stringify(decision));
    assert.deepEqual(error.evidence?.issues.map(({ path }) => path), [["budget", "check"]]);
    assert.deepEqual(error.correction?.issues.map(({ path }) => path), [["budget", "check"]]);
    return true;
  });
  assert.deepEqual(calls, ["POST", "GET", "GET"]);
});
