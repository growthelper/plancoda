import assert from "node:assert/strict";
import { test } from "node:test";
import { PlanningWarmup, runPlan } from "../src/client/plancoda";
import { openSample } from "../src/domain/sample";
import { checkModalReadiness, hostedWindowHasRoom, modalProxyHeaders } from "../src/server/modal-serving";
import { createClient } from "../src/server/provider";

const env = {
  AI_BASE_URL: "https://fixture.us-east.modal.direct/v1", AI_API_KEY: "fixture-gateway-bearer", AI_MODEL: "Qwen/Qwen4-35B-A3B-FP8",
  AI_MODAL_PROXY_KEY: "fixture-proxy-key", AI_MODAL_PROXY_SECRET: "fixture-proxy-secret", PLANCODA_LIVE_UNTIL: "2027-04-01T12:00:00Z",
};

test("Modal readiness distinguishes cold start, wrong profile, and exact model availability without a completion request", async () => {
  const signal = new AbortController().signal;
  for (const [response, status] of [
    [new Response(null, { status: 503 }), "warming"],
    [new Response(null, { status: 401 }), "unavailable"],
    [Response.json({ data: [{ id: env.AI_MODEL, max_model_len: 16384 }] }), "unavailable"],
    [Response.json({ data: [{ id: env.AI_MODEL, max_model_len: 32768 }] }), "ready"],
  ] as const) {
    const observed = await checkModalReadiness(env, signal, async (url, init) => {
      assert.equal(String(url), `${env.AI_BASE_URL}/models`);
      assert.equal(init?.method ?? "GET", "GET");
      assert.equal(init?.redirect, "error");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("modal-key"), env.AI_MODAL_PROXY_KEY);
      assert.equal(headers.get("modal-secret"), env.AI_MODAL_PROXY_SECRET);
      assert.equal(headers.get("authorization"), `Bearer ${env.AI_API_KEY}`);
      return response;
    });
    assert.equal(observed, status);
  }
  await checkModalReadiness({ ...env, AI_MODAL_PROXY_KEY: "", AI_MODAL_PROXY_SECRET: "" }, signal,
    async () => assert.fail("The isolated provider must not be probed by hosted mode."));
  assert.throws(() => modalProxyHeaders(env, new URL("https://elsewhere.example/v1")), /HTTPS Modal Server/);
});

test("hosted inference admits an operation only if the full planning window can finish before cutoff", () => {
  const cutoff = Date.parse(env.PLANCODA_LIVE_UNTIL);
  assert.equal(hostedWindowHasRoom(env, 165_000, cutoff - 165_000), true);
  assert.equal(hostedWindowHasRoom(env, 165_000, cutoff - 164_999), false);
  assert.equal(hostedWindowHasRoom({ ...env, PLANCODA_LIVE_UNTIL: "" }, 165_000, cutoff - 200_000), false);
});

test("the frontend surfaces warmup without an automatic planning retry", async () => {
  let requests = 0;
  await assert.rejects(runPlan({ mode: "audit", plan: openSample() }, {
    signal: new AbortController().signal,
    transport: async () => {
      requests++;
      return Response.json({ message: "Warming up" }, { status: 503, headers: { "Retry-After": "8" } });
    },
  }), (error) => error instanceof PlanningWarmup && error.retryAfterSeconds === 8);
  assert.equal(requests, 1);
});

test("the production inference client sends both authentication layers only to the pinned Modal host", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    assert.equal(request.url, `${env.AI_BASE_URL}/chat/completions`);
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.get("modal-key"), env.AI_MODAL_PROXY_KEY);
    assert.equal(request.headers.get("modal-secret"), env.AI_MODAL_PROXY_SECRET);
    assert.equal(request.headers.get("authorization"), `Bearer ${env.AI_API_KEY}`);
    return Response.json({ id: "fixture-modal-1", model: env.AI_MODEL,
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ verdict: "pass", findings: [] }) } }] });
  };
  try {
    const client = createClient({ ...env, AI_ENABLED: "true" });
    const result = await client.invoke("devil", { allowedEntityIds: [] }, new AbortController().signal);
    assert.equal(result.output.verdict, "pass");
  } finally { globalThis.fetch = original; }
});
