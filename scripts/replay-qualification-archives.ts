import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { totals } from "../src/domain/money";
import { validateCandidate } from "../src/domain/plan-facts";
import { applyPatch, provisionalTimingActivityIds } from "../src/domain/recovery";
import { scheduleDraft } from "../src/domain/schedule";
import type { Audit, OutputArtifact, WorkOrder } from "../src/domain/schema";
import { validate } from "../src/domain/validate";
import { applyFieldCorrection, correctionPacket, createFieldCorrection } from "../src/server/field-correction";
import { creationInputs, materialize, orchestrate, type RunResult } from "../src/server/orchestrate";
import { draftFeasibility } from "../src/server/draft-feasibility";
import { decisionSchema, decisionWireSchema, decodeDecisions } from "../src/server/planning-contracts";
import { createClient, parseOutput } from "../src/server/provider";
import { repairCafe, wedding } from "./scenarios";

const root = process.argv[2] ?? ".eventiq-local";
const model = "Qwen/Qwen4-35B-A3B-FP8";
const env = { AI_ENABLED: "true", AI_BASE_URL: "https://archive-fixture.invalid/v1", AI_API_KEY: "archive-test", AI_MODEL: model,
  AI_MAX_COMPLETION_TOKENS: "16384", AI_MASTERMIND_REASONING_TOKENS: "2048", AI_WORKHORSE_REASONING_TOKENS: "768", AI_DEVIL_REASONING_TOKENS: "2048" };
const signal = () => new AbortController().signal;

async function readArchive(dir: string) {
  return JSON.parse(await readFile(join(root, dir, "assessment.json"), "utf8")) as {
    observations: { scenario: string; result: RunResult }[];
  };
}
function artifact<T extends OutputArtifact["contract"]>(run: RunResult, contract: T) {
  const entry = run.trace.entries.find((row) => row.type === "artifact" && row.output.contract === contract);
  assert.ok(entry?.type === "artifact");
  return entry.output as Extract<OutputArtifact, { contract: T }>;
}
function scope(work: WorkOrder) {
  return { priorities: work.priorities, ...Object.fromEntries(work.packages.map(({ area, assignment }) => [area, assignment])),
    reviewChecks: work.acceptanceChecks, toolQueries: work.toolQueries };
}
function findings(audit: Audit) {
  return { verdict: audit.verdict, uncertainties: audit.unresolvedAssumptions, findings: audit.issues.map(({ kind, severity, entityIds, observed, required, repair }) =>
    ({ kind, severity, entities: entityIds, observed, required, repair })) };
}
async function replayTransport(reply: () => Response, expected: RegExp) {
  const previous = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    assert.equal(request.url, "https://archive-fixture.invalid/v1/chat/completions");
    const body = await request.json();
    assert.equal(body.max_completion_tokens, 4096);
    assert.equal(body.thinking_token_budget, 2048);
    assert.equal(body.response_format.json_schema.name, "plancoda_mastermind");
    calls++;
    return reply();
  };
  try {
    const result = await orchestrate({ request: repairCafe, client: createClient(env), signal: signal() });
    assert.match(result.message, expected);
    assert.equal(calls, 1);
    assert.equal(result.plan, null);
  } finally { globalThis.fetch = previous; }
}

async function replayRunSix() {
  const folder = "qualification-06-focused";
  const run = (await readArchive(folder)).observations[0].result;
  const archivedChecks = run.trace.entries.find((entry) => entry.type === "validation");
  assert.ok(archivedChecks?.type === "validation");
  const draft = artifact(run, "PlanDraft").value;
  const audit = artifact(run, "Audit").value;
  const event = materialize(repairCafe, draft, true);
  const signatures = (checks: typeof archivedChecks.checks) => checks.map(({ ruleId, severity, entityIds }) => ({ ruleId, severity, entityIds }));
  assert.deepEqual(signatures(validate(event)), signatures(archivedChecks.checks));
  assert.equal(run.plan, null);
  const journals = (await readFile(join(root, folder, "attempts.ndjson"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const rejected = journals.find((entry) => entry.type === "failed" && entry.stage === "repair");
  assert.equal(rejected.evidence.issues.length, 8);
  type OldChange = { kind: "task" | "activity" | "risk"; target: string; change: Record<string, unknown> & { linkedIds?: string[] }; reason: string };
  const raw: { addresses: number[]; changes: OldChange[] } = JSON.parse(rejected.evidence.completion);
  assert.equal(raw.changes.length, 18);
  const oldDeclarations = new Set(["activity-7", "task-7", "risk-7"]);
  const translated: { addresses: number[]; changes: { op: string; key?: string; target?: string; reason: string; change: OldChange["change"] }[] } = {
    addresses: raw.addresses, changes: raw.changes.map(({ kind, target, change, reason }) => {
      const creating = oldDeclarations.has(target);
      return { op: `${creating ? "create" : "update"}-${kind}`, ...(creating ? { key: target } : { target }), reason,
        change: { ...change, ...(target === "task-7" ? { deadlineKind: "prepare" } : {}),
          ...(change.linkedIds ? { linkedIds: change.linkedIds.map((id) => oldDeclarations.has(id) ? `local:${id}` : id) } : {}) } };
    }),
  };
  const context = { baseRevision: archivedChecks.revision, event, planningAt: run.run.startedAt,
    allowedIssueIds: [...archivedChecks.checks, ...audit.issues].map(({ id }) => id) };
  const disallowed = decodeDecisions("repair", context, translated).issues;
  assert.deepEqual(disallowed?.map(({ path }) => path), [
    ["changes", 9, "change", "linkedIds", 3], ["changes", 11, "change", "linkedIds", 3], ["changes", 13, "change", "linkedIds", 5],
  ]);
  const auditRefs = [...event.activities, ...event.tasks, ...event.risks, ...event.resources, ...event.costs, ...event.evidence,
    ...event.brief.requirements, ...event.costs.flatMap((cost) => cost.options)].map(({ id }) => id);
  const auditResult = decodeDecisions("devil", { event, allowedEntityIds: auditRefs }, findings(audit));
  assert.ok(auditResult.issues?.some((issue) => issue.path.join(".") === "findings.3" &&
    issue.code === "contradicts-plan" && issue.message.includes("task-2") && issue.message.includes("task-4")));

  // This diagnostic copy removes only independently rejected links. No archived row or surfaced candidate is changed.
  const preview = structuredClone(translated);
  for (const [index, link] of [[9, "risk-5"], [11, "risk-3"], [13, "budget-headroom"]] as const) {
    preview.changes[index].change.linkedIds = preview.changes[index].change.linkedIds!.filter((id) => id !== link);
  }
  const decode = () => parseOutput("repair", decodeDecisions("repair", context, preview).output);
  const rejectedScope = decode();
  const original = JSON.stringify(event);
  assert.throws(() => applyPatch(event, context.baseRevision, rejectedScope, context.planningAt), /protected scope/);
  assert.equal(JSON.stringify(event), original);

  // Preserve archived times and prose in a second diagnostic projection. Annotate the two explicit service and handback tasks.
  delete preview.changes[2].change.coversGuests;
  preview.changes[6].change.deadlineKind = "execute";
  preview.changes[8].change.deadlineKind = "complete";
  const patch = decode();
  const integrated = applyPatch(event, context.baseRevision, patch, context.planningAt);
  assert.equal(JSON.stringify(event), original);
  assert.equal(patch.operations.length, raw.changes.length);
  const lunch = integrated.activities.find(({ costId }) => costId === "clinic-meals");
  const delivery = integrated.tasks.find(({ id }) => id === "task-5");
  assert.ok(lunch && delivery && delivery.linkedIds.includes(lunch.id));
  const blockers = validateCandidate(integrated).filter((check) => check.severity === "blocker");
  assert.ok(blockers.some((issue) => issue.ruleId === "resource-overlap" && issue.entityIds.includes(lunch.id) && issue.entityIds.includes("activity-4")));
  assert.ok(blockers.some((issue) => issue.ruleId === "task-execution-window" && issue.entityIds.includes(delivery.id)));
  assert.ok(blockers.some((issue) => issue.ruleId === "missing-ownership"));
  assert.ok(!blockers.some((issue) => issue.entityIds.includes("task-6")));
  assert.ok(blockers.some((issue) => issue.ruleId === "incorrect-budget-claim" && issue.observed.includes("22500") && issue.required.includes("7500")));
  console.log("Run 6: replayed all 18 edits. Three declared entities resolve. Three forbidden links and a protected scope change still reject the transaction. The diagnostic copy still fails on overlap, deadlines, ownership and the 22,500 versus 7,500 fee-headroom claim. The recorded missing-preparation claim contradicted two existing tasks.");
}

async function replayRunSeven() {
  const dir = "qualification-07-focused";
  const rows = (await readFile(join(root, dir, "attempts.ndjson"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const failure = rows.find((row) => row.stage === "draft" && row.type === "failed");
  const archived = (await readArchive(dir)).observations[0].result;
  assert.equal(archived.plan, null);
  assert.equal(archived.run.attempts.length, 2);
  assert.equal(failure.evidence.finishReason, "stop");
  assert.deepEqual(failure.evidence.issues.map(({ path }: { path: (string | number)[] }) => path.join(".")),
    ["tasks.0.links.0", "tasks.2.links.1", "tasks.3.links.0", "tasks.3.links.2", "tasks.5.links.2"]);
  const raw = JSON.parse(failure.evidence.completion);
  const payload = { ...creationInputs(repairCafe), baseRevision: crypto.randomUUID() };
  const wire = decisionWireSchema("draft", payload);
  assert.equal(wire.safeParse(raw).success, false);
  const decoded = decodeDecisions("draft", payload, raw);
  assert.equal(decoded.issues, undefined);
  const draft = parseOutput("draft", decoded.output);
  assert.deepEqual([draft.activities.length, draft.tasks.length, draft.risks.length], [5, 8, 4]);
  assert.deepEqual(draft.tasks[0].linkedIds, ["community-hall"]);
  assert.deepEqual(draft.tasks[0].referenceIds, ["preserve-clinic-meals", "entered-prices"]);
  assert.deepEqual(draft.tasks[2].linkedIds, ["welcome-banner"]);
  assert.deepEqual(draft.tasks[2].referenceIds, ["welcome-banner-standard", "entered-prices"]);
  assert.deepEqual(draft.tasks[3].linkedIds, ["clinic-meals"]);
  assert.deepEqual(draft.tasks[3].referenceIds, ["preserve-clinic-meals", "clinic-meals-standard", "entered-prices"]);
  assert.deepEqual(draft.tasks[5].linkedIds, ["activity-3", "repair-kits"]);
  assert.deepEqual(draft.tasks[5].referenceIds, ["repair-kits-standard", "entered-prices"]);

  const integrated = materialize(repairCafe, draft, true);
  const checks = validateCandidate(integrated);
  const handback = integrated.activities.find((row) => /handback/i.test(row.label));
  assert.equal(handback?.start, 1050);
  assert.equal(handback?.end, 1050);
  assert.ok(checks.some((row) => row.ruleId === "duration" && row.severity === "blocker" && row.entityIds.includes(handback!.id)));
  assert.ok(checks.some((row) => row.ruleId === "missing-ownership" && row.severity === "blocker"));
  assert.ok(integrated.costs.some((row) => row.id === "clinic-meals" && row.selection !== null));
  assert.ok(!integrated.activities.some((row) => row.active && (row.costId === "clinic-meals" || /lunch|meal/i.test(row.label))));
  assert.ok(integrated.tasks.some((row) => row.linkedIds.includes("clinic-meals")));
  const auditInput = { event: integrated, allowedEntityIds: ["clinic-meals"] };
  const lunchFinding = { verdict: "revise", findings: [{ kind: "schedule", severity: "blocker", entities: ["clinic-meals"],
    observed: "The selected lunch service is absent from the timed agenda.", required: "Include the requested lunch service in the schedule.",
    repair: "Make room for lunch and link the selected meal cost.", basis: { kind: "cost-unscheduled", cost: "clinic-meals" } }] };
  assert.ok(decisionWireSchema("devil", auditInput).safeParse(lunchFinding).success);
  assert.equal(decodeDecisions("devil", auditInput, lunchFinding).issues, undefined);
  console.log("Run 7: decoded all 5 activities, 8 tasks and 4 risks from the actual response. The five cited links survive as references. Missing lunch, zero-duration 17:30 handback and preparation deficits remain. The archive has no independent audit.");
}

async function replayRunEight() {
  const dir = "qualification-08-creation-only";
  const { result: run } = (await readArchive(dir)).observations[0];
  const validation = run.trace.entries.find((entry) => entry.type === "validation");
  assert.ok(validation?.type === "validation" && run.audit?.verdict === "revise" && !run.plan);
  assert.equal(run.run.attempts.length, 4);
  assert.equal(validation.checks.filter((row) => row.severity === "blocker").length, 6);
  const draft = artifact(run, "PlanDraft").value;
  const event = materialize(repairCafe, draft, true);
  const journal = (await readFile(join(root, dir, "attempts.ndjson"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const correction = journal.find((row) => row.stage === "repair" && row.type === "failed");
  assert.deepEqual(correction.evidence.issues.map(({ path }: { path: unknown }) => path), [["changes", 2], ["changes", 5], ["changes", 6]]);
  const payload = { event, baseRevision: validation.revision, planningAt: run.run.startedAt,
    allowedIssueIds: [...validation.checks, ...run.audit.issues].map(({ id }) => id) };
  const repaired = decodeDecisions("repair", payload, JSON.parse(correction.evidence.completion));
  assert.equal(repaired.issues, undefined);
  const patch = parseOutput("repair", repaired.output);
  assert.equal(patch.operations.length, 4);
  const integrated = applyPatch(event, payload.baseRevision, patch, payload.planningAt);
  assert.equal(validateCandidate(integrated).filter((row) => row.severity === "blocker").length, 9);
  const timing = { resources: [], deadlines: draft.tasks.map(({ id }) => ({ id, leadMinutes: 0 })) };
  const scheduledDraft = scheduleDraft(event, timing, payload.planningAt);
  assert.equal(scheduledDraft.failure, undefined);
  const remaining = validateCandidate(scheduledDraft.content).filter((row) => row.severity === "blocker");
  assert.deepEqual(remaining.map(({ ruleId }) => ruleId), ["teardown-window"]);
  const scheduledCorrection = scheduleDraft(integrated, timing, payload.planningAt);
  assert.match(scheduledCorrection.failure?.reason ?? "", /needs 545 minutes in a 540-minute access window/);
  console.log("Run 8: the original correction decodes after dropping 3 redundant edits. The initial draft's overlaps and late tasks resolve under relative timing, but teardown is absent. The actual correction asks for 545 exclusive hall minutes within 540, so it remains unapprovable.");
}

async function replayRunNine() {
  const dir = "qualification-09-creation-only";
  const { result: run } = (await readArchive(dir)).observations[0];
  assert.equal(run.plan, null);
  assert.equal(run.audit, null);
  assert.equal(run.run.attempts.length, 3);
  assert.ok(!run.trace.entries.some((entry) => entry.type === "validation"));
  const journal = (await readFile(join(root, dir, "attempts.ndjson"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const rejected = journal.filter((row) => row.stage === "draft" && row.type === "failed");
  assert.deepEqual(rejected.map(({ evidence }) => [evidence.status, evidence.finishReason]), [[200, "stop"], [200, "stop"]]);
  const legacyPaths = Array.from({ length: 7 }, (_, index) => ["tasks", index, "leadMinutes"]);
  for (const { evidence } of rejected) assert.deepEqual(evidence.issues.map(({ path }: { path: unknown }) => path), legacyPaths);

  type ArchivedDraft = {
    activities: { duration: number; optional?: boolean; after?: { slot: number; buffer: number }[] }[];
    tasks: { deadlineKind: "prepare" | "execute" | "complete"; leadMinutes?: number }[];
  };
  const actual: ArchivedDraft = JSON.parse(rejected[0].evidence.completion);
  const numericRetry: Record<string, number> = JSON.parse(rejected[1].evidence.completion);
  assert.deepEqual(actual.activities[0].after, [{ slot: 1, buffer: 0 }]);
  assert.deepEqual(actual.tasks.map((task) => [task.deadlineKind, task.leadMinutes]),
    [1440, 2880, 1440, 720, 120, 4320, 10080, 0].map((lead) => ["complete", lead]));
  assert.deepEqual(Object.values(numericRetry), [4320, 2880, 1440, 2880, 1440, 2880, 10080]);

  const payload = { ...creationInputs(repairCafe), baseRevision: crypto.randomUUID() };
  const wire = decisionWireSchema("draft", payload);
  const actualFailure = decodeDecisions("draft", payload, actual);
  assert.ok(actualFailure.issues?.length);
  const retry = structuredClone(actual);
  retry.tasks.slice(0, legacyPaths.length).forEach((task, index) => { task.leadMinutes = numericRetry[`replacement${index + 1}`]; });
  for (const candidate of [actual, retry]) {
    assert.equal(wire.safeParse(candidate).success, false);
    const decoded = decodeDecisions("draft", payload, candidate);
    assert.equal(decoded.output, undefined);
    assert.deepEqual(decoded.issues?.filter((issue) => issue.code === "deadline-shape").map(({ path }) => path),
      actual.tasks.map((_, index) => ["tasks", index]));
    assert.ok(decoded.issues?.some((issue) => issue.code === "self-dependency" && issue.path.join(".") === "activities.0.after"));
  }

  // This diagnostic projection isolates domain feasibility. The archive and original model decisions remain untouched.
  // It exercises the same group correction path used for model replies.
  const schema = z.toJSONSchema(wire);
  const correction = createFieldCorrection(actual, actualFailure.issues, schema, 6656);
  assert.ok(correction);
  const packet = correctionPacket(correction, schema);
  assert.equal(packet.targets.length, 9);
  assert.throws(() => applyFieldCorrection(correction, packet.targets, numericRetry));
  const replacements = Object.fromEntries(packet.targets.map(({ key, path, repairFields }) => {
    if (path[0] === "activities") {
      assert.deepEqual(path, ["activities", 0, "after"]);
      return [key, []];
    }
    const index = Number(path[1]);
    assert.deepEqual(path, ["tasks", index]);
    assert.deepEqual(repairFields, ["deadlineKind", "leadMinutes"]);
    return [key, index < 7 ? { deadlineKind: "prepare", leadMinutes: actual.tasks[index].leadMinutes } : { deadlineKind: "complete" }];
  }));
  const diagnostic = structuredClone(actual);
  diagnostic.tasks.slice(0, 7).forEach((task) => { task.deadlineKind = "prepare"; });
  delete diagnostic.tasks[7].leadMinutes;
  diagnostic.activities[0].after = [];
  const repaired = applyFieldCorrection(correction, packet.targets, replacements);
  assert.deepEqual(repaired, diagnostic);
  assert.equal(wire.safeParse(repaired).success, true);
  const decoded = decodeDecisions("draft", payload, repaired);
  assert.equal(decoded.issues, undefined);
  const draft = parseOutput("draft", decoded.output);
  const event = materialize(repairCafe, draft, true);
  assert.equal(event.activities.length, actual.activities.length);
  assert.equal(event.tasks.length, actual.tasks.length);
  assert.ok(draft.timing);
  const projected = scheduleDraft(event, draft.timing, run.run.startedAt);
  assert.match(projected.failure?.reason ?? "", /community-hall needs 635 minutes in a 540-minute access window/);
  assert.deepEqual(projected.content.activities.map(({ start, end, required }) => [end - start, required]),
    actual.activities.map(({ duration, optional }) => [duration, !optional]));
  assert.equal(projected.content.activities.filter((row) => row.required).reduce((sum, { start, end }) => sum + end - start, 0), 615);
  const facts = draftFeasibility(projected.content, draft.timing, new Set(provisionalTimingActivityIds(projected.content)));
  const hall = facts.resourceLoad.find(({ resourceId }) => resourceId === "community-hall");
  assert.ok(hall);
  assert.deepEqual([hall.availableMinutes, hall.proposedMinutes, hall.overloadMinutes, hall.mandatoryMinimumMinutes, hall.mandatoryOverloadMinutes],
    [540, 635, 95, 615, 75]);
  assert.deepEqual(facts.activityConstraints.find(({ activityId }) => activityId === "activity-6")?.after,
    [{ id: "activity-4", buffer: 15 }]);
  const remaining = validateCandidate(projected.content).filter((issue) => issue.severity === "blocker");
  assert.deepEqual(remaining.map(({ ruleId, entityIds }) => [ruleId, entityIds]), [
    ["dependency-buffer", ["activity-3", "activity-1"]],
    ["dependency-buffer", ["activity-5", "activity-4"]],
    ["outside-access", ["activity-7"]],
    ["resource-overlap", ["community-hall", "activity-1", "activity-3"]],
    ["resource-overlap", ["community-hall", "activity-4", "activity-5"]],
    ["setup-window", []],
  ]);
  console.log("Run 9: the original draft and historical numeric-only retry fail the deadline and self-reference contracts. The diagnostic retains all required work: 635 total hall minutes, 615 mandatory minutes, 540 minutes available, and six remaining domain blockers (two dependency buffers, late teardown, two overlaps and a setup-window violation). No independent audit ran.");
}

async function main() {
  const first = await readArchive("initial-qualification");
  const firstLog = await readFile(join(root, "initial-qualification", "engine.stdout.log"), "utf8");
  assert.equal(first.observations.flatMap(({ result }) => result.run.attempts).length, 2);
  assert.equal(firstLog.split("\n").filter((line) => line.includes("chat/completions") && line.includes("400")).length, 2);
  await replayTransport(() => Response.json({ error: { message: "XGrammar rejected a fixture grammar" } }, { status: 400 }), /Structured output was rejected/);
  console.log("Run 1: two archived upstream 400s; representative structured-output rejection fails closed. Original error bodies unavailable.");

  const second = await readArchive("qualification-02");
  const cafe2 = second.observations.find(({ scenario }) => scenario === "entered-catalog")!.result;
  const wedding2 = second.observations.find(({ scenario }) => scenario === "wedding")!.result;
  for (const failed of [cafe2.run.attempts.at(-1)!, wedding2.run.attempts.at(-1)!]) {
    assert.equal(failed.outputTokens, 6144);
    assert.equal(failed.thinkingTokens, 6144);
    await replayTransport(() => Response.json({ id: "archive-exhaustion-fixture", model, choices: [{ finish_reason: "length", message: { content: null } }],
      usage: { prompt_tokens: failed.inputTokens, completion_tokens: failed.outputTokens, completion_tokens_details: { reasoning_tokens: failed.thinkingTokens } } }), /exhausted its completion token allowance/);
  }
  const draft2 = artifact(cafe2, "PlanDraft").value;
  const historicRiskLinks = cafe2.checks.filter((issue) => issue.ruleId === "risk-link");
  assert.equal(historicRiskLinks.length, 7);
  assert.equal(validate(materialize(repairCafe, draft2)).filter((issue) => issue.ruleId === "risk-link").length, 1);
  const scope2 = decodeDecisions("mastermind", creationInputs(repairCafe), scope(artifact(cafe2, "WorkOrder").value));
  assert.ok(scope2.issues?.length);
  console.log("Run 2: both exhausted responses refused; archived placeholder scope still rejected; six real mitigation links now pass and the invented link still fails.");

  const third = await readArchive("qualification-03");
  const wedding3 = third.observations.find(({ scenario }) => scenario === "wedding")!.result;
  const cafe3 = third.observations.find(({ scenario }) => scenario === "entered-catalog")!.result;
  const weddingDraft = artifact(wedding3, "PlanDraft").value;
  const content = materialize(wedding, weddingDraft);
  assert.equal(totals(content).headroom, -23_500_000);
  const blockers = validate(content).filter((issue) => issue.severity === "blocker");
  assert.equal(blockers.length, 23);
  assert.equal(blockers.filter((issue) => issue.ruleId === "inactive-predecessor").length, 6);
  assert.equal(weddingDraft.activities.flatMap((activity) => activity.after).filter((edge) => weddingDraft.tasks.some((task) => task.id === edge.id)).length, 6);
  const projectedAudit = findings(artifact(wedding3, "Audit").value);
  const allowed = [...content.costs, ...content.activities, ...content.tasks, ...content.resources].map((row) => row.id);
  const payload = { allowedEntityIds: allowed };
  const auditDecode = decodeDecisions("devil", payload, projectedAudit);
  assert.deepEqual(auditDecode.issues?.map(({ path }) => path), [["findings", 1, "entities"], ["findings", 2, "entities"]]);
  const schema = z.toJSONSchema(decisionSchema("devil", payload));
  const correction = createFieldCorrection(projectedAudit, auditDecode.issues!, schema)!;
  const packet = correctionPacket(correction, schema);
  const replacements = Object.fromEntries(packet.targets.map(({ key, path }) => [key, projectedAudit.findings[Number(path[1])].entities.filter((id) => allowed.includes(id))]));
  const audit = decodeDecisions("devil", payload, applyFieldCorrection(correction, packet.targets, replacements)).output as Audit;
  assert.equal(audit.verdict, "blocked");
  assert.equal(audit.issues[0].observed, projectedAudit.findings[0].observed);
  assert.equal(audit.issues.length, projectedAudit.findings.length);
  assert.throws(() => materialize(repairCafe, artifact(cafe3, "PlanDraft").value), /introduced estimates/);
  assert.equal("allocations" in (z.toJSONSchema(decisionSchema("draft", creationInputs(repairCafe))).properties ?? {}), false);
  console.log("Run 3: archived wedding remains blocked on budget, references and timing. Two cited-reference repairs preserve all four audit findings. Catalog-backed drafts have no allocations field.");

  const fourth = await readArchive("qualification-04-focused-live");
  const cafe4 = fourth.observations[0].result;
  const recorded = artifact(cafe4, "WorkOrder").value;
  assert.equal(recorded.objective, "WorkOrder");
  const normalized = decodeDecisions("mastermind", creationInputs(repairCafe), scope(recorded)).output as WorkOrder;
  assert.match(normalized.objective, /Neighborhood repair café for 72 attendees/);
  assert.deepEqual(normalized.packages, recorded.packages);
  assert.deepEqual(normalized.acceptanceChecks, recorded.acceptanceChecks);
  assert.deepEqual(normalized.toolQueries, []);
  const partial = { ...scope(recorded), budget: "[insert budget decision]" };
  const fields = decodeDecisions("mastermind", creationInputs(repairCafe), partial).issues!;
  assert.deepEqual(fields.map(({ path, code }) => [path, code]), [[['budget'], 'custom']]);
  console.log("Run 4: captured scope normalizes with the original decisions. A placeholder still fails at its isolated field. The original replacement was not archived.");

  const fifth = (await readFile(join(root, "qualification-05-decisions", "attempts.ndjson"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const rejected = fifth.find((row) => row.stage === "mastermind" && row.type === "failed");
  assert.ok(rejected?.evidence?.completion);
  const original = JSON.parse(rejected.evidence.completion);
  assert.deepEqual(rejected.evidence.issues.map(({ path }: { path: string[] }) => path), [["schedule"], ["budget"], ["checklist"]]);
  const scope5 = decodeDecisions("mastermind", creationInputs(repairCafe), original);
  assert.equal(scope5.issues, undefined);
  const accepted = parseOutput("mastermind", scope5.output);
  assert.deepEqual(accepted.packages.map(({ area, assignment }) => [area, assignment]),
    ["schedule", "budget", "checklist"].map((area) => [area, original[area]]));
  assert.deepEqual(accepted.acceptanceChecks, original.reviewChecks);
  assert.deepEqual(accepted.priorities, original.priorities);
  assert.deepEqual(accepted.toolQueries, []);
  console.log(`Run 5: the original Mastermind decisions (${accepted.packages.map(({ assignment }) => assignment.length).join(", ")} characters) now pass without a repair call. The missing Workhorse body remains unavailable.`);
  await replayRunSix();
  await replayRunSeven();
  await replayRunEight();
  await replayRunNine();
  console.log("Nine historical archives checked. This replay used no external inference.");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
