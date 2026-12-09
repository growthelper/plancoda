import assert from "node:assert/strict";
import { test } from "node:test";
import type { StreamMetrics } from "../src/domain/schema";
import { QWEN4_FP8 } from "../src/server/model-transport";
import { createClient, ModelOutputError } from "../src/server/provider";

const env = {
  AI_PROVIDER: "openai-compatible", AI_ENABLED: "true", AI_BASE_URL: "https://qwen-fixture.invalid/v1",
  AI_API_KEY: "fixture-only", AI_MODEL: QWEN4_FP8, AI_STREAM_OUTPUT: "true",
  AI_MASTERMIND_REASONING_TOKENS: "2048", AI_WORKHORSE_REASONING_TOKENS: "768", AI_DEVIL_REASONING_TOKENS: "2048",
};

function frames(content: string, finish: "stop" | "length") {
  const parts = [
    { choices: [{ delta: { reasoning_content: "private reasoning fixture" } }] },
    { choices: [{ delta: { content } }] },
    { choices: [{ delta: {}, finish_reason: finish }] },
    { choices: [], usage: { prompt_tokens: 180, completion_tokens: 721, completion_tokens_details: { reasoning_tokens: 679 } } },
  ];
  return new Response(parts.map((part) => `data: ${JSON.stringify({ id: "qwen-fixture-1", model: QWEN4_FP8, ...part })}\n\n`).join("") +
    "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
}

test("the Qwen streaming profile applies role caps and retains only diagnostic counts for reasoning", async (t) => {
  let text = JSON.stringify({ verdict: "pass", findings: [] });
  let finish: "stop" | "length" = "stop";
  const prior = globalThis.fetch;
  t.after(() => { globalThis.fetch = prior; });
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.url, "https://qwen-fixture.invalid/v1/chat/completions");
    const body = await request.json();
    assert.equal(body.model, QWEN4_FP8);
    assert.equal(body.max_completion_tokens, 4096);
    assert.equal(body.thinking_token_budget, 2048);
    assert.equal(body.reasoning_effort, "high");
    assert.equal(body.response_format.json_schema.strict, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
    return frames(text, finish);
  };
  const client = createClient(env, {}, { retainEvidence: true });
  assert.equal(client.completionLimitFor?.("draft"), 8192);
  assert.equal(client.completionLimitFor?.("mastermind"), 4096);
  assert.equal(client.completionLimitFor?.("scope-objective"), 4096);
  assert.equal(client.completionLimitFor?.("repair"), 4096);
  assert.equal(client.effortFor?.("draft"), "low");
  assert.equal(createClient(env, { workhorse: "high" }).thinkingBudgetFor?.("draft"), 768);
  assert.throws(() => createClient({ ...env, AI_REPAIR_MAX_COMPLETION_TOKENS: "1500" }), /leave room/);
  assert.throws(() => createClient(env, { workhorse: "medium" }), /pinned Qwen4/);
  const progress: StreamMetrics[] = [];
  const signal = new AbortController().signal;
  const result = await client.invoke("devil", { allowedEntityIds: [] }, signal, undefined, (row) => progress.push(row));
  assert.equal(result.output.verdict, "pass");
  assert.equal(result.usage.outputTokens, 721);
  assert.equal(result.usage.thinkingTokens, 679);
  assert.equal(result.stream?.reasoningChars, 25);
  assert.ok(result.stream?.firstReasoningMs != null && result.stream.firstVisibleMs != null);
  assert.ok(result.stream.firstVisibleMs >= result.stream.firstReasoningMs);
  assert.ok(progress.some((row) => row.firstVisibleMs === null && row.reasoningChars === 25));
  assert.ok(progress.some((row) => row.firstVisibleMs !== null));
  assert.doesNotMatch(JSON.stringify({ result, progress }), /private reasoning fixture/);

  text = '{"verdict":"pass","findings":[';
  finish = "length";
  await assert.rejects(client.invoke("devil", { allowedEntityIds: [] }, signal), (error: unknown) => {
    assert.ok(error instanceof ModelOutputError);
    assert.match(error.message, /completion token allowance/);
    assert.equal(error.evidence?.finishReason, "length");
    assert.equal(error.evidence?.completion, text);
    assert.equal(error.evidence?.issues[0]?.code, "completion-limit");
    assert.equal(error.stream?.nonWhitespaceChars, text.length);
    return true;
  });

  text = '{"verdict":"pass","findings":[],"uncertainties":["' + " ".repeat(2_048);
  await assert.rejects(client.invoke("devil", { allowedEntityIds: [] }, signal), (error: unknown) => {
    assert.ok(error instanceof ModelOutputError);
    assert.match(error.message, /2,048 consecutive whitespace characters/);
    assert.equal(error.stream?.longestWhitespaceRun, 2_048);
    assert.equal(error.usage.outputTokens, null);
    assert.doesNotMatch(JSON.stringify(error.evidence), /private reasoning fixture/);
    return true;
  });
});

test("buffered Qwen responses retain model, finish reason and usage without streaming private reasoning", async (t) => {
  let finish = "stop";
  let model = QWEN4_FP8;
  let calls = 0;
  const prior = globalThis.fetch;
  t.after(() => { globalThis.fetch = prior; });
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.url, "https://qwen-fixture.invalid/v1/chat/completions");
    const body = await request.json();
    calls++;
    assert.equal(body.stream, false);
    assert.equal(body.stream_options, undefined);
    assert.equal(body.model, QWEN4_FP8);
    assert.equal(body.thinking_token_budget, 2048);
    assert.equal(body.max_completion_tokens, 4096);
    assert.equal(body.response_format.json_schema.strict, true);
    return Response.json({ id: "qwen-buffered-fixture", model, choices: [{ index: 0, finish_reason: finish,
      message: { role: "assistant", content: JSON.stringify({ verdict: "pass", findings: [] }), reasoning_content: "private reasoning fixture" } }],
      usage: { prompt_tokens: 180, completion_tokens: 721, completion_tokens_details: { reasoning_tokens: 679 } } });
  };
  const client = createClient({ ...env, AI_STREAM_OUTPUT: "false" }, {}, { retainEvidence: true });
  const signal = new AbortController().signal;
  const result = await client.invoke("devil", { allowedEntityIds: [] }, signal);
  assert.equal(result.output.verdict, "pass");
  assert.equal(result.usage.responseId, "qwen-buffered-fixture");
  assert.equal(result.usage.outputTokens, 721);
  assert.equal(result.usage.thinkingTokens, 679);
  assert.doesNotMatch(JSON.stringify(result), /private reasoning fixture/);
  finish = "length";
  await assert.rejects(client.invoke("devil", { allowedEntityIds: [] }, signal), /completion token allowance/);
  finish = "stop";
  model = "incorrect-model";
  await assert.rejects(client.invoke("devil", { allowedEntityIds: [] }, signal), /configured model/);
  assert.equal(calls, 3);
});
