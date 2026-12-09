import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPlan } from "../src/client/plancoda";
import { openSample } from "../src/domain/sample";
import type { Draft, RunRequest, WorkOrder } from "../src/domain/schema";
import type { RunEvent, RunResult } from "../src/server/orchestrate";
import { repairCafe } from "./scenarios";
import { qualify } from "./qualification";

const model = "eventiq-test-fixture";
const qualificationModel = "Qwen/Qwen4-35B-A3B-FP8";
const promptNames = ["mastermind", "mastermind_fields", "draft", "devil", "repair"];
const issued: { stage: string; effort: string }[] = [];
const work: WorkOrder = {
  objective: "Build a repair café plan within its supplied catalog.",
  priorities: ["Protect every attendee and the booked hall"], immutableConstraints: ["Preserve the supplied options and date"],
  affectedIds: [], packages: [
    { area: "schedule", assignment: "Plan repair orientation and teardown" },
    { area: "budget", assignment: "Validate supplied figures with reserve" },
    { area: "checklist", assignment: "Assign the welcome and room reset" },
  ],
  acceptanceChecks: ["All attendees have access", "Room is reset", "Meal and venue coverage is retained"],
};

function makeDraft(baseRevision: string, lateTask: boolean): Draft {
  return {
    baseRevision, assumptions: ["The organizer is responsible for confirming room capacity and volunteer availability."], estimates: [], risks: [],
    activities: [
      { id: "hall-set", label: "Arrange tools, tables and access routes", kind: "setup", start: 520, end: 560, resourceIds: ["community-hall"], after: [], costId: "hall-rental", active: true, required: true, coversGuests: false, people: null },
      { id: "banner-setup", label: "Put up the welcome banner", kind: "setup", start: 560, end: 580, resourceIds: ["community-hall"], after: [], costId: "welcome-banner", active: true, required: false, coversGuests: false, people: null },
      { id: "orientation", label: "All-guest orientation and tool briefing", kind: "program", start: 600, end: 630, resourceIds: ["community-hall"], after: [{ id: "hall-set", buffer: 10 }], costId: "repair-kits", active: true, required: true, coversGuests: true, people: null },
      { id: "food-service", label: "Guest meal", kind: "program", start: 720, end: 760, resourceIds: ["community-hall"], after: [{ id: "orientation", buffer: 15 }], costId: "clinic-meals", active: true, required: true, coversGuests: true, people: null },
      { id: "hall-reset", label: "Room reset and collection", kind: "teardown", start: 800, end: 880, resourceIds: ["community-hall"], after: [{ id: "food-service", buffer: 10 }], costId: "hall-rental", active: true, required: true, coversGuests: false, people: null },
    ],
    tasks: [
      { id: "host-brief", label: "Brief repair hosts", owner: "Repair lead", due: lateTask ? 610 : 580, criterion: "Every host acknowledges venue and tool responsibilities.", linkedIds: ["orientation"], status: "open" },
      { id: "check-menu", label: "Check meal count and access", owner: "Food lead", due: 690, criterion: "Record coverage for all 72 guests and confirm dietary handling.", linkedIds: ["food-service"], status: "open" },
      { id: "source-banner", label: "Confirm banner placement", owner: "Welcome lead", due: 550, criterion: "Agree an unobstructed location with the hall coordinator.", linkedIds: ["welcome-banner", "banner-setup"], status: "open" },
    ],
  };
}

async function main() {
  let injectScopeFailure = false;
  let exerciseBothCorrections = false;
  let constructiveDraft = false;
  let infeasibleDraft = false;
  let recoveryRepairs = 0;
  const fixture = createServer(async (request, response) => {
    try {
      assert.equal(request.headers.authorization, "Bearer fixture-loopback-key");
      assert.equal(request.url, "/v1/chat/completions");
      const body = await new Promise<any>((resolve, reject) => {
        const chunks: Buffer[] = [];
        request.on("data", (part: Buffer) => chunks.push(part));
        request.on("end", () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch (error) { reject(error); }
        });
        request.on("error", reject);
      });
      assert.ok(body.model === model || body.model === qualificationModel);
      const stage = String(body.response_format.json_schema.name).replace("plancoda_", "");
      assert.ok(promptNames.includes(stage));
      if (body.model === qualificationModel) {
        assert.equal(body.max_completion_tokens, stage === "draft" ? 8192 : 4096);
        assert.equal(body.thinking_token_budget, stage.startsWith("mastermind") || stage === "devil" ? 2048 :
          body.reasoning_effort === "high" ? 1536 : 768);
        assert.equal(body.response_format.json_schema.strict, true);
      }
      issued.push({ stage, effort: body.reasoning_effort });
      const data = JSON.parse(body.messages[1].content);
      const contract = body.response_format.json_schema.schema.properties;
      if (stage === "draft") {
        assert.equal(contract.allocations, undefined);
        assert.equal(contract.baseRevision, undefined);
        assert.equal(contract.activities.items.properties.id, undefined);
      }
      if (stage === "devil" || stage === "repair") assert.ok(data.planningTools?.schedule);
      let output;
      if (stage === "mastermind") output = {
        priorities: work.priorities,
        ...Object.fromEntries(work.packages.map(({ area, assignment }) => [area, assignment])),
        reviewChecks: work.acceptanceChecks, toolQueries: [{ kind: "resource-unavailable", resourceId: "community-hall" }],
        ...(injectScopeFailure ? { budget: "Bearer fixture-loopback-key [insert budget decision]" } : {}),
      };
      if (stage === "mastermind_fields") {
        assert.ok(injectScopeFailure);
        assert.deepEqual(Object.keys(contract), ["replacement1"]);
        assert.deepEqual(data.replacements[0].path, ["budget"]);
        assert.deepEqual(data.partial.reviewChecks, work.acceptanceChecks);
        injectScopeFailure = false;
        output = { replacement1: "Keep entered costs and hold the reserve." };
      }
      if (stage === "draft") {
        const draft = makeDraft("fixture", exerciseBothCorrections || data.brief.notes.includes("force-fixture-correction"));
        const ordinal = (id: string) => draft.activities.findIndex((row) => row.id === id) + 1;
        output = {
          assumptions: draft.assumptions, risks: [],
          activities: draft.activities.map(({ label, start, end, kind, coversGuests, required, costId, after }, index) => ({
            label, kind, coversGuests, optional: !required,
            ...(constructiveDraft ? { duration: infeasibleDraft && index === 0 ? 500 : end - start, preferredStart: start } : { start, end }),
            ...(costId ? { cost: `cost:${costId}` } : {}), after: after.map(({ id, buffer }) => ({ slot: ordinal(id), buffer })),
          })),
          tasks: draft.tasks.map(({ label, owner, due, criterion, linkedIds }) => ({
            label, owner, deadlineKind: "prepare", criterion,
            ...(constructiveDraft ? { leadMinutes: Math.min(...draft.activities.filter((row) => linkedIds.includes(row.id)).map((row) => row.start)) - due } : { due }),
            links: linkedIds.map((id) => ordinal(id) ? `activity:${ordinal(id)}` : `cost:${id}`),
          })),
        };
      }
      if (stage === "devil") {
        assert.equal(contract.findings.items.properties.id, undefined);
        assert.ok(data.allowedEntityIds.includes("activity-3"));
        output = { verdict: "pass", findings: [], uncertainties: ["Confirm capacity with the venue."] };
        if (exerciseBothCorrections && data.checks.some((row: { ruleId: string }) => row.ruleId === "task-deadline")) {
          output = { verdict: "revise", findings: [{ kind: "checklist", severity: "blocker", entities: ["task-1", "activity-3"],
            observed: "The host briefing is due after orientation starts.", required: "Brief all hosts before orientation.", repair: "Move the briefing deadline before the start." }] };
        }
        if (exerciseBothCorrections && data.disrupted === true) {
          output = { verdict: "revise", findings: [{ kind: "budget", severity: "blocker", entities: [],
            observed: "The confirmed selections exceed the revised allowance.", required: "The supplied budget and reserve govern the revision.", repair: "Use the verified meal and banner changes." }] };
        }
      }
      if (stage === "repair" && data.draftFeasibility) {
        assert.ok(infeasibleDraft && !data.audit);
        const { resourceLoad } = data.draftFeasibility;
        assert.deepEqual([resourceLoad[0].availableMinutes, resourceLoad[0].proposedMinutes, resourceLoad[0].overloadMinutes], [540, 670, 130]);
        assert.deepEqual([resourceLoad[0].mandatoryMinimumMinutes, resourceLoad[0].mandatoryOverloadMinutes], [650, 110]);
        assert.equal(data.checks[0].ruleId, "draft-schedule-inconclusive");
        assert.equal(contract.changes.items.properties.op.const, "update-activity");
        output = { addresses: [data.issueNumbers[0].number], changes: [
          { op: "update-activity", target: "activity-1", change: { duration: 40 }, reason: "Use the prepared setup materials while retaining every setup task." },
        ] };
      } else if (stage === "repair") {
        assert.equal(contract.baseRevision, undefined);
        assert.equal(contract.operations, undefined);
        const ops = contract.changes.items.anyOf.map((row: { properties: { op: { const: string } } }) => row.properties.op.const);
        const changes = data.requiredSelections ? [] : [{ op: "update-task", target: "task-1", change: { due: 580 }, reason: "Brief hosts before the orientation." }];
        if (data.requiredSelections) assert.ok(ops.every((op: string) => /^(create|update)-(task|risk)$/.test(op)));
        output = { addresses: data.issueNumbers.map((row: { number: number }) => row.number), changes };
        if (exerciseBothCorrections && data.requiredSelections) {
          recoveryRepairs++;
          if (recoveryRepairs === 1) {
            const meal = data.event.activities.find((row: { costId: string }) => row.costId === "clinic-meals");
            assert.ok(meal && data.affectedIds.includes(meal.id));
            output = { ...output, changes: [{ op: "create-task", key: "meal-brief", reason: "Brief the revised meal team.",
              change: { label: "Brief the meal team", owner: "Catering lead", due: meal.end, deadlineKind: "prepare",
                criterion: "Review the revised meal coverage before service.", linkedIds: [meal.id] } }] };
          } else {
            assert.equal(recoveryRepairs, 2);
            assert.ok(data.rejectedPatchChecks.some((row: { ruleId: string }) => row.ruleId === "task-deadline"));
          }
        }
      }
      const identity = { id: `fixture-${issued.length}`, model: body.model };
      const content = JSON.stringify(output);
      const reasoning = "fixture-private-reasoning-must-not-be-exported";
      const usage = {
        prompt_tokens: 10, completion_tokens: body.model === qualificationModel && stage === "draft" ? 7000 : 20,
      };
      if (body.stream) {
        assert.deepEqual(body.stream_options, { include_usage: true });
        response.setHeader("Content-Type", "text/event-stream");
        const frames = [{ choices: [{ delta: { reasoning } }] }, { choices: [{ delta: { content } }] },
          { choices: [{ delta: {}, finish_reason: "stop" }] }, { choices: [], usage }];
        response.end(frames.map((frame) => `data: ${JSON.stringify({ ...identity, ...frame })}\n\n`).join("") + "data: [DONE]\n\n");
      } else {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ ...identity, choices: [{ message: { content, reasoning_content: reasoning }, finish_reason: "stop" }], usage }));
      }
    } catch (error) {
      response.writeHead(400).end(JSON.stringify({ error: { message: error instanceof Error ? error.message : "Fixture request was invalid." } }));
    }
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const addr = fixture.address();
  if (!addr || typeof addr === "string") throw new Error("Missing local fixture bind address.");
  const fixtureURL = `http://127.0.0.1:${addr.port}/v1`;
  const appPort = 4218;
  const origin = `http://127.0.0.1:${appPort}`;
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(appPort)], {
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", AI_ENABLED: "true", AI_EVIDENCE_SOURCE: "fixture", AI_BASE_URL: fixtureURL, AI_API_KEY: "fixture-loopback-key", AI_MODEL: model, AI_RESPONSE_FORMAT: "json_schema", AI_REASONING_FIELD: "reasoning_effort", AI_MASTERMIND_EFFORT: "high", AI_WORKHORSE_EFFORT: "medium", AI_DEVIL_EFFORT: "high" }, stdio: "ignore",
  });
  async function post(request: RunRequest) {
    const response = await fetch(`${origin}/api/plan`, {
      method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(request),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /ndjson/);
    const events = (await response.text()).trim().split("\n").map((line) => JSON.parse(line) as RunEvent);
    const final = events.at(-1);
    assert.equal(final?.type, "result");
    return { events, result: (final as { type: "result"; result: RunResult }).result };
  }
  try {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const ping = await fetch(`${origin}/api/status`).then((response) => response.json(), () => null);
      if (ping?.configured) break;
      if (attempt === 49) assert.fail("Local app did not start.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const cleanProgress: RunEvent[] = [];
    const clean = { events: cleanProgress, result: await runPlan(repairCafe, {
      signal: new AbortController().signal, onProgress: (event) => cleanProgress.push(event),
      transport: (path, init) => fetch(new URL(String(path), origin), init),
    }) };
    assert.equal(clean.result.status, "review", clean.result.message);
    assert.deepEqual(clean.events.filter((event) => event.type === "stage").map((event) => event.attempt), [1, 2, 3]);
    assert.ok(clean.result.plan?.audit);
    const simulation = clean.result.trace.entries.find((entry) => entry.type === "tools");
    assert.ok(simulation?.type === "tools");
    assert.equal(simulation.result.simulations?.[0].status, "blocked");
    assert.ok(simulation.result.simulations?.[0].affectedIds.includes("activity-3"));
    assert.equal(clean.result.trace.source, "fixture");
    assert.equal(clean.result.trace.candidateRevision, clean.result.plan.revision);
    assert.deepEqual(clean.result.trace.entries.flatMap((entry) => entry.type === "artifact" ? [entry.output.contract] : []),
      ["WorkOrder", "PlanDraft", "Audit"]);
    assert.ok(!JSON.stringify(clean.result).includes("fixture-private-reasoning-must-not-be-exported"));
    const createdQuality = await qualify("entered-catalog", repairCafe, clean.result);
    assert.ok(createdQuality.passed, JSON.stringify(createdQuality.checks));
    const corrected = await post({ ...repairCafe, brief: { ...repairCafe.brief, notes: "force-fixture-correction" } });
    assert.equal(corrected.result.status, "review", corrected.result.message);
    assert.equal(corrected.result.run.attempts.length, 5);
    assert.ok(corrected.result.trace.entries.some((entry) => entry.type === "transition" && entry.stage === "correction" && entry.to !== entry.from));
    assert.equal(corrected.result.trace.entries.filter((entry) => entry.type === "validation").length, 2);
    assert.ok(corrected.result.trace.entries.some((entry) => entry.type === "artifact" && entry.output.contract === "PlanPatch"));
    assert.equal(corrected.result.plan?.tasks.find((row) => row.id === "task-1")?.due, 580);

    assert.ok(clean.result.plan);
    const request = { mode: "recover", plan: clean.result.plan, budget: 145_000 } as const;
    const recovered = { result: await runPlan(request, {
      signal: new AbortController().signal, transport: (path, init) => fetch(new URL(String(path), origin), init),
    }) };
    assert.equal(recovered.result.status, "review", recovered.result.message);
    assert.equal(recovered.result.run.attempts.length, 4);
    assert.equal(recovered.result.plan?.activities.find((row) => row.id === "activity-2")?.active, false);
    assert.equal(recovered.result.plan?.tasks.find((row) => row.id === "task-3")?.status, "superseded");
    const recoveredQuality = await qualify("recovery", request, recovered.result);
    assert.ok(recoveredQuality.passed, JSON.stringify(recoveredQuality.checks));
    const floorRequest = { mode: "recover", plan: clean.result.plan, budget: 98_000 } as const;
    const floor = await post(floorRequest);
    const floorQuality = await qualify("recovery-floor", floorRequest, floor.result);
    assert.ok(floorQuality.passed, JSON.stringify(floorQuality.checks));
    const impossible = await post({ mode: "recover", plan: openSample(), budget: 7_000_000 });
    assert.equal(impossible.result.search?.status, "known-floor");
    assert.equal(impossible.result.run.attempts.length, 0);
    assert.equal(issued.length, 12);
    assert.ok(issued.every((call) => call.effort === (call.stage === "draft" || call.stage === "repair" ? "medium" : "high")));
    console.log("PASS loopback fixture only: production NDJSON route, 3-call create, 5-call correction, 4-call custom recovery, 0-call budget floor, role effort routing, and scenario qualification.");

    async function rehearse(maxSeconds: number, expectedExit: number, launcherDeadline?: number, scope = "catalog-recovery") {
      const folder = await mkdtemp(join(tmpdir(), "plancoda-qualification-fixture-"));
      try {
        const assessment = join(folder, "assessment.json");
        const rehearsal = spawn(process.execPath, ["--import", "tsx", "scripts/modal-qualify.ts"], {
          env: { ...process.env, EVENTIQ_MODAL_QUALIFICATION: "authorized-single-sandbox", EVENTIQ_QUALIFICATION_SCOPE: scope,
            EVENTIQ_QUALIFICATION_MAX_SECONDS: String(maxSeconds), EVENTIQ_ASSESSMENT_PATH: assessment,
            EVENTIQ_QUALIFICATION_DEADLINE_EPOCH_MS: launcherDeadline === undefined ? "" : String(launcherDeadline),
            AI_ENABLED: "true", AI_EVIDENCE_SOURCE: "fixture", AI_BASE_URL: fixtureURL, AI_API_KEY: "fixture-loopback-key",
            AI_MODEL: qualificationModel, AI_RESPONSE_FORMAT: "json_schema", AI_REASONING_FIELD: "reasoning_effort", AI_STREAM_OUTPUT: "true",
            AI_MAX_COMPLETION_TOKENS: "8192", AI_MASTERMIND_REASONING_TOKENS: "2048",
            AI_WORKHORSE_REASONING_TOKENS: scope === "creation-only" ? "1536" : "768",
            AI_DEVIL_REASONING_TOKENS: "2048" },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        rehearsal.stdout.on("data", (chunk) => { output += chunk; });
        rehearsal.stderr.on("data", (chunk) => { output += chunk; });
        const [code] = await once(rehearsal, "close");
        assert.equal(code, expectedExit, output);
        const report = JSON.parse(await readFile(assessment, "utf8"));
        const journal = await readFile(join(folder, "attempts.ndjson"), "utf8");
        return { report, journal, output };
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    }

    const { report, journal } = await rehearse(284, 0);
    assert.equal(report.source, "fixture");
    assert.equal(report.attemptLimit, 10);
    assert.equal(report.attempts, 7);
    assert.deepEqual(report.observations.map(({ scenario, result, quality }: { scenario: string; result: RunResult; quality: { passed: boolean } }) =>
      [scenario, result.trace.source, result.run.attempts.length, quality.passed]),
      [["entered-catalog", "fixture", 3, true], ["recovery", "fixture", 4, true]]);
    assert.equal(report.observations[1].result.plan.parentRevision, report.observations[0].result.plan.revision);
    assert.equal(report.observations[0].result.run.attempts[1].outputTokens, 7000);
    assert.equal(report.observations[0].result.run.attempts[1].requestedCompletionTokens, 8192);
    const entries = journal.trim().split("\n").map((line) => JSON.parse(line));
    const draftProgress = entries.filter((row) => row.type === "stream-progress" && row.stage === "draft");
    assert.ok(draftProgress.some(({ stream }) => stream.reasoningChars > 0 && stream.firstVisibleMs === null));
    assert.ok(draftProgress.some(({ stream }) => stream.firstVisibleMs !== null));
    assert.ok(entries.some((row) => row.type === "stream-snapshot" && row.stage === "draft" && row.evidence.completion));
    assert.deepEqual(report.timing, { creationMs: 138_000, recoveryMs: 145_000, operationMs: 165_000 });
    assert.deepEqual(Object.values(report.milestones).map((value) => (value as { status: string }).status),
      ["validated", "passed", "validated", "passed"]);
    assert.equal(report.milestones.creationAudit.revision, report.observations[0].result.plan.revision);
    assert.equal(report.milestones.finalVerification.revision, report.observations[1].result.plan.revision);
    assert.deepEqual(issued.slice(12).map(({ stage, effort }) => [stage, effort]),
      [["mastermind", "high"], ["draft", "low"], ["devil", "high"], ["mastermind", "high"], ["devil", "high"], ["repair", "low"], ["devil", "high"]]);

    const early = await rehearse(282, 1);
    assert.equal(early.journal, "");
    assert.equal(early.report.attempts, 0);
    assert.match(early.output, /Insufficient runtime for creation and recovery/);
    const late = await rehearse(310, 1, Date.now() + 282_000);
    assert.equal(late.report.attempts, 0);
    assert.equal(late.report.milestones.finalVerification.status, "not-run");
    assert.match(late.output, /Insufficient runtime for creation and recovery/);
    assert.equal(issued.length, 19);
    console.log("PASS focused streaming rehearsal: role-specific caps, incremental evidence, seven fixture attempts, four milestones, and zero dispatches when the next audit cannot fit.");

    injectScopeFailure = true;
    const repaired = await rehearse(308, 0);
    assert.doesNotMatch(repaired.journal, /fixture-loopback-key|fixture-private-reasoning-must-not-be-exported/);
    const evidence = repaired.journal.trim().split("\n").map((line) => JSON.parse(line));
    const failure = evidence.find((row) => row.type === "failed");
    assert.deepEqual(failure.evidence.issues.map(({ path, code }: { path: string[]; code: string }) => [path, code]), [[["budget"], "custom"]]);
    assert.match(JSON.parse(failure.evidence.completion).budget, /Bearer \[redacted\]/);
    assert.deepEqual(evidence.find((row) => row.correctionPaths)?.correctionPaths, [["budget"]]);
    assert.equal(repaired.report.attempts, 8);
    assert.equal(repaired.report.milestones.finalVerification.status, "passed");
    console.log("PASS focused field-repair rehearsal: eight fixture attempts, exact validation paths, credential redaction, and final audit on the recovered revision.");

    exerciseBothCorrections = true;
    const first = issued.length;
    const bounded = await rehearse(292, 0);
    assert.equal(bounded.report.source, "fixture");
    assert.equal(bounded.report.attempts, 10);
    assert.deepEqual(issued.slice(first).map(({ stage }) => stage),
      ["mastermind", "draft", "devil", "repair", "devil", "mastermind", "devil", "repair", "repair", "devil"]);
    const [created, recoveredAfterRetry] = bounded.report.observations.map(({ result }: { result: RunResult }) => result) as [RunResult, RunResult];
    assert.equal(created.run.attempts[4].stage, "Audit the corrected plan");
    assert.equal(recoveredAfterRetry.run.attempts[4].stage, "Verify the repaired revision");
    assert.equal(recoveredAfterRetry.plan?.parentRevision, created.plan?.revision);
    assert.equal(bounded.report.milestones.creationAudit.revision, created.plan?.revision);
    assert.equal(bounded.report.milestones.finalVerification.revision, recoveredAfterRetry.plan?.revision);
    assert.deepEqual(Object.values(bounded.report.milestones).map((value) => (value as { status: string }).status),
      ["validated", "passed", "validated", "passed"]);
    console.log("PASS ten-call rehearsal: five creation calls and five recovery calls, including correction, a rejected recovery patch, a scoped retry, and both final audits.");

    exerciseBothCorrections = false;
    constructiveDraft = true;
    const constructed = await post(repairCafe);
    assert.ok(constructed.result.plan?.audit);
    assert.equal(constructed.result.plan.audit.revision, constructed.result.plan.revision);
    assert.ok(constructed.result.trace.entries.some((row) => row.type === "transition" && row.detail.includes("Computed activity timing")));
    assert.deepEqual(constructed.result.checks.filter(({ severity }) => severity === "blocker"), []);
    const creation = await rehearse(152, 0, undefined, "creation-only");
    assert.equal(creation.report.source, "fixture");
    assert.equal(creation.report.attemptLimit, 5);
    assert.deepEqual(creation.journal.trim().split("\n").map((line) => JSON.parse(line))
      .filter(({ type }) => type === "dispatch").map(({ stage, requestedEffort, requestedThinkingTokens }) =>
        [stage, requestedEffort, requestedThinkingTokens]), [["mastermind", "high", 2048], ["draft", "high", 1536], ["devil", "high", 2048]]);
    assert.deepEqual(Object.values(creation.report.milestones).map((value) => (value as { status: string }).status),
      ["validated", "passed", "not-run", "not-run"]);
    assert.equal(creation.report.milestones.creationAudit.revision, creation.report.observations[0].result.plan.revision);
    assert.ok(creation.report.milestones.creationAudit.hash);
    const creationTooLate = await rehearse(137, 1, undefined, "creation-only");
    assert.equal(creationTooLate.journal, "");
    assert.equal(creationTooLate.report.attempts, 0);
    console.log("PASS creation-only rehearsal: three fixture dispatches, exact-revision independent audit, no recovery allocation, and zero dispatches when creation cannot fit.");

    infeasibleDraft = true;
    const feasibility = await rehearse(152, 0, undefined, "creation-only");
    assert.equal(feasibility.report.source, "fixture");
    assert.equal(feasibility.report.attempts, 4);
    const plan = feasibility.report.observations[0].result.plan;
    assert.equal(feasibility.report.milestones.creationAudit.revision, plan.revision);
    assert.ok(feasibility.report.milestones.creationAudit.hash);
    assert.deepEqual(feasibility.report.observations[0].result.run.attempts.map(({ stage }: { stage: string }) => stage),
      ["Scope the plan", "Build the integrated plan", "Correct draft feasibility", "Audit the corrected plan"]);
    console.log("PASS pre-audit feasibility rehearsal: a single semantic correction addresses the overload and the independent audit binds to the corrected revision.");
  } finally {
    server.kill();
    fixture.closeAllConnections();
    fixture.close();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
