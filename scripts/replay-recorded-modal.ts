import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { runTraceSchema, type OutputArtifact } from "../src/domain/schema";
import { orchestrate } from "../src/server/orchestrate";
import { ModelOutputError, parseOutput, type AgentClient, type Stage } from "../src/server/provider";
import { repairCafe, wedding } from "./scenarios";

const archive = z.object({
  source: z.literal("modal"),
  model: z.literal("Qwen/Qwen4-35B-A3B-FP8"),
  observations: z.array(z.object({
    scenario: z.string(),
    result: z.object({ trace: runTraceSchema }),
  })).max(12),
});
const contracts = { mastermind: "WorkOrder", "scope-objective": "WorkOrderObjective", draft: "PlanDraft", devil: "Audit", repair: "PlanPatch" } as const;

function replay(artifacts: OutputArtifact[]) {
  const calls: { stage: Stage; payload: unknown }[] = [];
  const model = "recorded-modal-fixture";
  const usage = { model, responseId: null, inputTokens: null, outputTokens: null, thinkingTokens: null };
  const client: AgentClient = {
    model, source: "fixture",
    async invoke(stage, payload, signal) {
      signal.throwIfAborted();
      calls.push({ stage, payload });
      const record = artifacts[calls.length - 1];
      if (!record) throw new ModelOutputError("Recorded fixture has no further output.", usage);
      assert.equal(record.contract, contracts[stage]);
      const value = structuredClone(record.value);
      if ("baseRevision" in value && payload && typeof payload === "object" && "baseRevision" in payload &&
          typeof payload.baseRevision === "string") value.baseRevision = payload.baseRevision;
      return { output: parseOutput(stage, value), usage };
    },
  };
  return { client, calls };
}

async function main() {
  const path = process.argv[2];
  if (!path) throw new Error("Supply a recorded local Modal assessment JSON.");
  const report = archive.parse(JSON.parse(await readFile(path, "utf8")));
  const captured = (name: string) => report.observations.find((item) => item.scenario === name)?.result.trace.entries
    .flatMap((entry) => entry.type === "artifact" ? [entry.output] : []) ?? [];
  const weddingArtifacts = captured("wedding");
  const cafeArtifacts = captured("entered-catalog");
  assert.deepEqual(weddingArtifacts.map((item) => item.contract), ["WorkOrder", "PlanDraft", "Audit"]);
  assert.deepEqual(cafeArtifacts.map((item) => item.contract), ["WorkOrder", "PlanDraft"]);

  const first = replay(weddingArtifacts);
  const weddingRun = await orchestrate({ request: wedding, client: first.client, signal: new AbortController().signal });
  assert.equal(weddingRun.trace.source, "fixture");
  assert.equal(weddingRun.plan, null);
  assert.equal(weddingRun.audit?.verdict, "blocked");
  assert.deepEqual(first.calls.map((item) => item.stage), ["mastermind", "draft", "devil", "draft"]);
  const corrected = z.object({
    budgetFacts: z.object({ spendingAllowance: z.literal(45_000_000) }),
    feedback: z.object({ cited: z.array(z.object({ ruleId: z.string() })) }),
  }).parse(first.calls[3].payload);
  const cited = new Set(corrected.feedback.cited.map((item) => item.ruleId));
  assert.ok(cited.has("budget-headroom") && (cited.has("start-by") || cited.has("start-after")));

  const second = replay([...cafeArtifacts, cafeArtifacts[1]]);
  const cafeRun = await orchestrate({ request: repairCafe, client: second.client, signal: new AbortController().signal });
  assert.equal(cafeRun.trace.source, "fixture");
  assert.equal(cafeRun.plan, null);
  assert.equal(cafeRun.audit, null);
  assert.deepEqual(second.calls.map((item) => item.stage), ["mastermind", "draft", "draft"]);
  assert.match(cafeRun.message, /estimates into a supplied catalog/);
  console.log("Recorded fixture replay passed. The wedding reached a budget-constrained re-draft. The café received one retry and repeated catalog prices were rejected. Zero provider calls.");
}

main().catch((error) => {
  console.error(error instanceof assert.AssertionError ? "A recorded failure did not reach its expected checkpoint." : "Recorded fixture replay could not be completed.");
  process.exitCode = 1;
});
