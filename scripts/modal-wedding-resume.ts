import { readFile, writeFile } from "node:fs/promises";
import { auditMatches, candidateHash, revision } from "../src/domain/state";
import { contentSchema, auditSchema, type Attempt, type Run, type RunTrace, type TraceEntry } from "../src/domain/schema";
import { creationInputs, materialize, type RunResult } from "../src/server/orchestrate";
import { createClient, ModelOutputError, type Stage } from "../src/server/provider";
import { wedding } from "./scenarios";

async function main() {
  const directory = process.argv[2];
  if (process.env.EVENTIQ_MODAL_RESUME !== "approved-active-sandbox" || !directory || process.env.AI_MODEL !== "Qwen/Qwen4-35B-A3B-FP8") {
    throw new Error("Use only during the approved active qualification sandbox.");
  }
  const report = JSON.parse(await readFile(`${directory}/assessment.json`, "utf8")) as {
    observations: { scenario: string; responseFormat: string; result: RunResult }[];
  };
  const initial = report.observations.find((observation) => observation.scenario === "wedding")!;
  const source = initial.result;
  const work = source.trace.entries.find((entry) => entry.type === "artifact" && entry.output.contract === "WorkOrder");
  if (source.run.attempts.length !== 2 || source.run.attempts[1].status !== "error" || work?.type !== "artifact" || work.output.contract !== "WorkOrder") {
    throw new Error("The wedding draft is not eligible for this bounded continuation.");
  }
  const start = performance.now();
  const client = createClient({ ...process.env, AI_RESPONSE_FORMAT: initial.responseFormat }, { workhorse: "none", devil: "high" });
  const signal = AbortSignal.timeout(105_000);
  const runId = crypto.randomUUID();
  const records: Attempt[] = [...source.run.attempts];
  const entries: TraceEntry[] = [...source.trace.entries.filter((entry) => entry.type !== "transition" || entry.stage !== "stopped")];
  let candidate: RunResult["plan"] = null;
  let checks: RunResult["checks"] = [];
  let audit: RunResult["audit"] = null;
  let reason = "";
  const view = work.output.value;
  const draftRevision = crypto.randomUUID();
  let current: { stage: Stage; label: string; started: number } | null = null;

  try {
    entries.push({ type: "transition", stage: "correction", from: null, to: draftRevision, detail: "Compared Workhorse with reasoning disabled after the LOW request exhausted its allowance. Reused the validated Mastermind work order." });
    current = { stage: "draft", label: "Regenerate wedding draft", started: performance.now() };
    const draft = await client.invoke("draft", { baseRevision: draftRevision, ...creationInputs(wedding), work: view }, signal);
    records.push({ attempt: 3, role: "Workhorse", stage: current.label, latencyMs: Math.round(performance.now() - current.started), status: "success", finding: "Returned a structured wedding draft.", requestedEffort: "none", ...draft.usage });
    entries.push({ type: "artifact", attempt: 3, revision: draftRevision, output: { contract: "PlanDraft", value: draft.output } });
    current = null;
    if (draft.output.baseRevision !== draftRevision) throw new Error("The regenerated draft referenced the wrong revision.");
    candidate = revision(materialize(wedding, draft.output), null, "live");
    checks = candidate.validation;
    entries.push({ type: "validation", revision: candidate.revision, checks });
    current = { stage: "devil", label: "Audit the regenerated wedding draft", started: performance.now() };
    const verdict = await client.invoke("devil", { revision: candidate.revision, event: contentSchema.parse(candidate), work: view, checks }, signal);
    records.push({ attempt: 4, role: "Devil’s Advocate", stage: current.label, latencyMs: Math.round(performance.now() - current.started), status: "success", finding: `Returned verdict: ${verdict.output.verdict}.`, requestedEffort: "high", ...verdict.usage });
    audit = auditSchema.parse(verdict.output);
    entries.push({ type: "artifact", attempt: 4, revision: candidate.revision, output: { contract: "Audit", value: audit } });
    current = null;
    const inputIds = new Set([...candidate.evidence, ...candidate.resources, ...candidate.costs, ...candidate.activities, ...candidate.tasks, ...candidate.risks,
      ...candidate.brief.requirements, ...candidate.costs.flatMap((cost) => cost.options)].map((item) => item.id));
    if (checks.some((issue) => issue.severity === "blocker") || audit.verdict !== "pass" ||
        audit.issues.some((issue) => issue.severity === "blocker" || issue.entityIds.some((id) => !inputIds.has(id)))) {
      throw new Error("The regenerated candidate did not pass the deterministic and critic checks.");
    }
    candidate.audit = { revision: candidate.revision, hash: await candidateHash(candidate), result: audit };
    if (!await auditMatches(candidate)) throw new Error("The candidate failed exact audit binding.");
    entries.push({ type: "transition", stage: "candidate", from: null, to: candidate.revision, detail: "Validated and bound to the exact regenerated candidate." });
    reason = "Regenerated wedding plan passed deterministic validation and live audit.";
  } catch (error) {
    if (current) {
      const usage = error instanceof ModelOutputError ? error.usage : { model: client.model, responseId: null, inputTokens: null, outputTokens: null, thinkingTokens: null };
      records.push({ ...usage, attempt: records.length + 1, role: current.stage === "draft" ? "Workhorse" : "Devil’s Advocate",
        stage: current.label, latencyMs: Math.round(performance.now() - current.started), status: "error", finding: error instanceof ModelOutputError ? error.message : "The endpoint did not complete this request.",
        requestedEffort: current.stage === "draft" ? "none" : "high" });
      entries.push({ type: "attempt-error", attempt: records.length });
    }
    candidate = null;
    reason = current ? records.at(-1)!.finding : error instanceof Error ? error.message : "The regenerated candidate needs attention.";
    entries.push({ type: "transition", stage: "stopped", from: null, to: null, detail: reason });
  }
  const status = candidate ? "review" : "needs-attention";
  const run: Run = { ...source.run, id: runId, status, attempts: records, actions: ["Compared NONE with the original LOW Workhorse request using the same work order."],
    latencyMs: source.run.latencyMs + Math.round(performance.now() - start) };
  const trace: RunTrace = { ...source.trace, runId, candidateRevision: candidate?.revision ?? null, entries };
  if (candidate) candidate.runs = [run];
  const result: RunResult = { plan: candidate, status, run, trace, audit, checks, message: reason, search: null };
  await writeFile(`${directory}/wedding-resume.json`, JSON.stringify({ observations: [{ scenario: "wedding-resume", result }] }, null, 2) + "\n", { mode: 0o600 });
  console.log(`Wedding continuation: ${status} · ${records.length} total wedding attempts. ${reason}`);
}
main().catch(() => { console.error("Wedding continuation could not be started."); process.exitCode = 1; });
