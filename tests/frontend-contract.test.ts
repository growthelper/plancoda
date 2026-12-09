import assert from "node:assert/strict";
import { test } from "node:test";
import { getAvailability, runPlan } from "../src/client/plancoda";
import { openSample } from "../src/domain/sample";
import { candidateHash, revision } from "../src/domain/state";
import type { RunEvent } from "../src/server/orchestrate";

test("the Plancoda client handles byte-split UTF-8 and forwards only executable progress events", async () => {
  const plan = openSample();
  const run = {
    id: crypto.randomUUID(), mode: "audit" as const, startedAt: new Date().toISOString(),
    status: "needs-attention" as const, latencyMs: 36, attempts: [], actions: [],
  };
  const progress = { type: "provider-progress" as const, attempt: 1,
    metrics: { chunks: 2, firstVisibleMs: 105, firstReasoningMs: 42, outputBytes: 26, nonWhitespaceChars: 15, longestWhitespaceRun: 1 } };
  const events: RunEvent[] = [
    { type: "stage", stage: "Review the café", role: "Devil’s Advocate", attempt: 1 },
    { type: "heartbeat" },
    { ...progress, attempt: 2 },
    progress,
    { type: "check", blockers: 1, warnings: 0 },
    { type: "result", result: {
      status: "needs-attention", message: "Confirm the café capacity.", plan: null, search: null, run, checks: [], audit: null,
      trace: { runId: run.id, eventName: "Café", source: "fixture", baseRevision: plan.revision, candidateRevision: null, entries: [] },
    } },
  ];
  const transport: typeof fetch = async (url, init) => {
    assert.equal(url, "/api/plan");
    assert.equal(JSON.parse(String(init?.body)).plan.revision, plan.revision);
    const payload = new TextEncoder().encode(events.map((event) => JSON.stringify(event)).join("\n"));
    return new Response(new ReadableStream({ start(controller) {
      for (const byte of payload) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    } }), { headers: { "Content-Type": "application/x-ndjson" } });
  };
  const seen: unknown[] = [];
  const result = await runPlan({ mode: "audit", plan }, { transport, signal: new AbortController().signal, onProgress: (event) => seen.push(event) });
  assert.deepEqual(seen, [events[0], progress, events[4]]);
  assert.equal(result.message, "Confirm the café capacity.");
  assert.equal(result.plan, null);
});

test("the client rejects a partial stream with no authoritative planning result", async () => {
  const transport: typeof fetch = async () => new Response('{"type":"heartbeat"}\n', {
    headers: { "Content-Type": "application/x-ndjson" },
  });
  await assert.rejects(runPlan({ mode: "audit", plan: openSample() }, {
    transport, signal: new AbortController().signal,
  }), /ended before a planning result/);
});

test("the integration adapter rejects stale and altered candidates before a frontend can offer review", async () => {
  const base = openSample();
  const candidate = revision(base, base, "live");
  candidate.audit = {
    revision: candidate.revision, hash: await candidateHash(candidate),
    result: { verdict: "pass", issues: [], unresolvedAssumptions: [] },
  };
  const run = { id: crypto.randomUUID(), mode: "audit" as const, startedAt: new Date().toISOString(), status: "review" as const,
    latencyMs: 12, attempts: [], actions: [] };
  const good = {
    status: "review" as const, message: "Ready for review.", plan: candidate, search: null, run, checks: [], audit: candidate.audit.result,
    trace: { runId: run.id, eventName: base.brief.type, source: "fixture" as const, baseRevision: base.revision, candidateRevision: candidate.revision, entries: [] },
  };
  const request = { mode: "audit" as const, plan: base };
  const read = (result: unknown) => runPlan(request, {
    signal: new AbortController().signal,
    transport: async () => new Response(JSON.stringify({ type: "result", result }), { headers: { "Content-Type": "application/x-ndjson" } }),
  });
  assert.equal((await read(good)).plan?.revision, candidate.revision);
  await assert.rejects(read({ ...good, trace: { ...good.trace, baseRevision: crypto.randomUUID() } }), /did not match this request and revision/);
  await assert.rejects(read({ ...good, plan: { ...candidate, assumptions: [...candidate.assumptions, "Changed after audit"] } }), /audit did not match/);
  await assert.rejects(read({ ...good, search: { status: "candidate" } }), /invalid planning event/);
  await assert.rejects(getAvailability(async () => Response.json({ configured: "yes" })), /could not check/);
});
