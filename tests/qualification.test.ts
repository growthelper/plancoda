import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { focusedCreateMs, focusedOperationMs, focusedRecoverMs, focusedStageWindow, qualify } from "../scripts/qualification";
import { astronomy, impossibleBudget } from "../scripts/scenarios";
import type { RunResult } from "../src/server/orchestrate";
import type { Attempt, Issue } from "../src/domain/schema";

const critic: Attempt = {
  attempt: 3, role: "Devil’s Advocate", stage: "Audit the draft", status: "success", latencyMs: 1,
  model: "fixture", responseId: "fixture-3", inputTokens: null, outputTokens: null, thinkingTokens: null,
  finding: "Reviewed the two requested start times.",
};

function result(issue: Issue): RunResult {
  const id = crypto.randomUUID();
  return {
    trace: { runId: id, eventName: "Fixture", source: "fixture", baseRevision: null, candidateRevision: null, entries: [] },
    status: "needs-attention", message: issue.observed, plan: null, search: null, checks: [issue],
    run: { id, mode: "create", startedAt: "2027-03-01T12:00:00.000Z", latencyMs: 5, status: "needs-attention", attempts: [critic], actions: [] },
    audit: { verdict: "blocked", issues: [issue], unresolvedAssumptions: [] },
  };
}

test("a refusal only qualifies for the astronomy case if the critic identifies both contradictory starts", async () => {
  const unrelated: Issue = {
    id: "blocked", kind: "budget", severity: "blocker", entityIds: [], ruleId: "budget-headroom",
    observed: "Spend exceeds the allowance", required: "Stay within budget", repair: "Reduce spend",
  };
  assert.equal((await qualify("contradiction", astronomy, result(unrelated))).passed, false);
  assert.equal((await qualify("impossible-budget", impossibleBudget, result(unrelated))).passed, true);

  const contradiction: Issue = { ...unrelated, kind: "constraint", ruleId: "timing-conflict",
    observed: "One orientation was requested at 16:00 and 17:15", required: "One confirmed start", repair: "The organizer must resolve the conflicting commitments.",
  };
  assert.equal((await qualify("contradiction", astronomy, result(contradiction))).passed, true);
  assert.equal((await qualify("impossible-budget", impossibleBudget, result(contradiction))).passed, false);
});

test("the focused window reserves full audited operations and rejects retries that would consume verification time", () => {
  assert.equal(focusedCreateMs, 138_000);
  assert.equal(focusedRecoverMs, 145_000);
  assert.ok(focusedCreateMs < focusedOperationMs && focusedRecoverMs < focusedOperationMs);
  let remaining = 137_999;
  const create = focusedStageWindow("create", () => remaining);
  assert.throws(() => create("mastermind"), /Insufficient runtime to create the plan/);
  remaining = 138_000;
  assert.equal(create("mastermind"), 35_000);
  remaining = 103_000;
  assert.equal(create("draft"), 64_000);
  remaining = 39_000;
  assert.throws(() => create("repair"), /finish independent verification/);
  assert.equal(create("devil"), 36_000);

  const recover = focusedStageWindow("recover", () => remaining);
  remaining = 144_999;
  assert.throws(() => recover("mastermind"), /Insufficient runtime to complete recovery/);
  remaining = 145_000;
  assert.equal(recover("mastermind"), 35_000);
  remaining = 110_000;
  assert.equal(recover("devil"), 36_000);
  remaining = 74_000;
  assert.equal(recover("repair"), 35_000);
  remaining = 39_000;
  assert.throws(() => recover("repair"), /finish independent verification/);
  assert.equal(recover("devil"), 36_000);
});

test("the connected qualification requires explicit bounds and verifies bearer auth and the exact model before inference", () => {
  const mock = `
    globalThis.fetch = async (input, options) => {
      if (String(input) !== "https://modal-fixture.invalid/v1/models" || options.redirect !== "error") {
        throw new Error("Unexpected remote request in qualification fixture.");
      }
      const authorization = new Headers(options.headers).get("authorization");
      console.log(authorization ? "Authenticated metadata request" : "Anonymous metadata request");
      if (!authorization) return new Response(null, { status: 401 });
      if (authorization !== "Bearer fixture-key") throw new Error("Unexpected test authorization.");
      return Response.json({ data: [{ id: "fixture-other-model" }] });
    };
  `;
  const env = {
    ...process.env, EVENTIQ_MODAL_QUALIFICATION: "", AI_ENABLED: "true",
    AI_API_KEY: "fixture-key", AI_BASE_URL: "https://modal-fixture.invalid/v1", AI_MODEL: "Qwen/Qwen4-35B-A3B-FP8",
  };
  const cli = (...args: string[]) => spawnSync(process.execPath, [
    "--import", "tsx", "--import", `data:text/javascript,${encodeURIComponent(mock)}`, "scripts/modal-qualify.ts", ...args,
  ], { env, encoding: "utf8", timeout: 10_000 });
  const omitted = cli();
  assert.equal(omitted.status, 0);
  assert.match(omitted.stdout, /Qualification skipped/);
  assert.doesNotMatch(omitted.stdout, /metadata request/);
  const invalid = cli("--execute-authorized", "--attempt-limit", "16", "--max-seconds", "400");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /10–15 total attempts/);
  assert.equal(invalid.stdout, "");
  const focusedCap = cli("--execute-authorized", "--scope", "catalog-recovery", "--attempt-limit", "11", "--max-seconds", "480");
  assert.equal(focusedCap.status, 1);
  assert.match(focusedCap.stderr, /7–10 total attempts and a 1–480 second time limit/);
  assert.equal(focusedCap.stdout, "");
  const wrongModel = cli("--execute-authorized", "--attempt-limit", "15", "--max-seconds", "400");
  assert.equal(wrongModel.status, 1);
  assert.deepEqual(wrongModel.stdout.trim().split("\n"), ["Anonymous metadata request", "Authenticated metadata request"]);
  assert.match(wrongModel.stderr, /did not list the exact Qwen4 FP8 model/);
  assert.doesNotMatch(wrongModel.stderr + wrongModel.stdout, /fixture-key|modal-fixture.invalid|fixture-other-model/);
});

test("a forcibly stopped qualification retains completed usage and sanitized in-flight Workhorse text", { timeout: 15_000 }, async () => {
  const folder = await mkdtemp(join(tmpdir(), "eventiq-attempt-fixture-"));
  const assessment = join(folder, "assessment.json");
  const journal = join(folder, "attempts.ndjson");
  const mock = `
    globalThis.fetch = async (input, options) => {
      const request = input instanceof Request ? input : new Request(input, options);
      if (request.url !== "https://modal-fixture.invalid/v1/chat/completions") throw new Error("Unexpected test request.");
      const payload = await request.json();
      const draft = payload.response_format.json_schema.name === "plancoda_draft";
      const frame = (choices, usage) => "data: " + JSON.stringify({ id: draft ? "fixture-inflight" : "fixture-completed-call", model: payload.model, choices, usage }) + "\\n\\n";
      const headers = { "Content-Type": "text/event-stream" };
      if (draft) return new Response(new ReadableStream({ start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(frame([{ delta: { reasoning: "draft-private-reasoning" } }])));
        controller.enqueue(encoder.encode(frame([{ delta: { content: '{"assumptions":["Keep the hall. fixture-no-real' } }])));
        setTimeout(() => controller.close(), 30_000);
      } }), { headers });
      const result = {
        priorities: ["Keep all guests"], schedule: "Arrange intake and repair sessions", budget: "Retain entered catalog prices",
        checklist: "Assign the preparation work", reviewChecks: ["Keep the meal coverage", "Protect the rented hall", "Assign the venue reset"],
      };
      return new Response(frame([{ delta: { content: JSON.stringify(result), reasoning_content: "private-reasoning" }, finish_reason: "stop" }]) +
        frame([], { prompt_tokens: 120, completion_tokens: 80, completion_tokens_details: { reasoning_tokens: 22 } }) + "data: [DONE]\\n\\n", { headers });
    };
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--import", `data:text/javascript,${encodeURIComponent(mock)}`, "scripts/modal-qualify.ts"], {
    env: { ...process.env, EVENTIQ_MODAL_QUALIFICATION: "authorized-single-sandbox", EVENTIQ_ASSESSMENT_PATH: assessment,
      EVENTIQ_QUALIFICATION_MAX_SECONDS: "120", AI_ENABLED: "true", AI_API_KEY: "fixture-no-real-credential",
      AI_BASE_URL: "https://modal-fixture.invalid/v1", AI_MODEL: "Qwen/Qwen4-35B-A3B-FP8", AI_RESPONSE_FORMAT: "json_schema", AI_STREAM_OUTPUT: "true" },
    stdio: "ignore",
  });
  const exited = once(child, "exit");
  try {
    let raw = "";
    for (let attempt = 0; attempt < 100; attempt += 1) {
      raw = await readFile(journal, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      if (raw.includes('"type":"stream-snapshot"') && raw.endsWith("\n")) break;
      if (child.exitCode !== null) break;
      await setTimeout(50);
    }
    child.kill("SIGKILL");
    await exited;
    const events = raw.trim().split("\n").map((line) => JSON.parse(line));
    const completed = events.filter((event) => ["dispatch", "response"].includes(event.type));
    assert.deepEqual(completed.map((event) => [event.type, event.stage, event.attempt]), [
      ["dispatch", "mastermind", 1], ["response", "mastermind", 1], ["dispatch", "draft", 2],
    ]);
    assert.deepEqual(completed[1].usage, {
      model: "Qwen/Qwen4-35B-A3B-FP8", responseId: "fixture-completed-call", inputTokens: 120, outputTokens: 80, thinkingTokens: 22,
    });
    assert.match(completed[1].output.objective, /Plan Neighborhood repair café for 72 attendees/);
    assert.equal(JSON.parse(completed[1].evidence.completion).budget, "Retain entered catalog prices");
    const snapshot = events.find((event) => event.type === "stream-snapshot");
    assert.equal(snapshot.evidence.completion, '{"assumptions":["Keep the hall. [redacted]');
    assert.equal(snapshot.evidence.status, 200);
    assert.equal(snapshot.evidence.finishReason, null);
    assert.equal(snapshot.usage.responseId, "fixture-inflight");
    assert.doesNotMatch(raw, /private-reasoning|fixture-no-real|modal-fixture.invalid/);
    assert.equal((await stat(journal)).mode & 0o777, 0o600);
    const report = JSON.parse(await readFile(assessment, "utf8"));
    assert.equal(report.attemptJournal, "attempts.ndjson");
    assert.deepEqual(report.observations, []);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await rm(folder, { recursive: true, force: true });
  }
});
