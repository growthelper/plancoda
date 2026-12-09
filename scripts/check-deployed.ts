import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { qualificationMilestones, qualify } from "./qualification";
import type { RunRequest } from "../src/domain/schema";
import type { RunEvent, RunResult } from "../src/server/orchestrate";
import { repairCafe } from "./scenarios";

const MODEL = "Qwen/Qwen4-35B-A3B-FP8";

async function main() {
  if (!process.argv.includes("--execute-authorized") || !process.env.EVENTIQ_DEPLOYED_URL) {
    console.log("Deployment inference check skipped. Provide an authorized deployment and --execute-authorized.");
    return;
  }
  const origin = new URL(process.env.EVENTIQ_DEPLOYED_URL);
  assert.equal(origin.protocol, "https:");
  assert.ok(!origin.username && !origin.password && !origin.search && !origin.hash, "Use a public HTTPS deployment URL without credentials.");
  await mkdir(".eventiq-local", { recursive: true, mode: 0o700 });
  const path = process.env.DEPLOYMENT_CHECK_OUTPUT ?? join(await mkdtemp(".eventiq-local/deployed-qualification-"), "assessment.json");
  const output = [];
  async function run(request: RunRequest) {
    const started = performance.now();
    const response = await fetch(new URL("/api/plan", origin), {
      method: "POST", headers: { origin: origin.origin, "content-type": "application/json" },
      body: JSON.stringify(request), signal: AbortSignal.timeout(181_000), redirect: "error",
    });
    assert.ok(response.ok, `Deployment returned HTTP ${response.status}`);
    const events = (await response.text()).trim().split("\n").map((line) => JSON.parse(line) as RunEvent);
    const final = events.at(-1);
    assert.equal(final?.type, "result", "No terminal result event.");
    return { result: (final as { type: "result"; result: RunResult }).result, observedMs: Math.round(performance.now() - started) };
  }

  const includeRecovery = process.argv.includes("--include-recovery");
  const initial = await run(repairCafe);
  const initialQuality = await qualify("entered-catalog", repairCafe, initial.result);
  const milestones = await qualificationMilestones("create", initial.result, MODEL);
  output.push({ phase: "creation and independent audit", ...initial, quality: initialQuality, milestones });
  await writeFile(path, JSON.stringify({ date: new Date().toISOString(), deployment: origin.origin, output }, null, 2) + "\n", { mode: 0o600 });
  assert.ok(exactLiveRun(initial.result), "The deployment did not produce live exact-model generation evidence.");
  assert.ok(initial.result.plan && initialQuality.passed && milestones.creationAudit?.status === "passed",
    `${initial.result.message} ${JSON.stringify(initialQuality.checks)}`);
  if (!includeRecovery) {
    console.log(`Deployed creation and independent audit passed in ${initial.observedMs} ms.`);
    return;
  }
  const recovery = { mode: "recover", plan: initial.result.plan, budget: 145_000 } as const;
  const repaired = await run(recovery);
  const recoveryQuality = await qualify("recovery", recovery, repaired.result);
  output.push({ phase: "budget recovery", ...repaired, quality: recoveryQuality });
  await writeFile(path, JSON.stringify({ date: new Date().toISOString(), deployment: origin.origin, output }, null, 2) + "\n", { mode: 0o600 });
  assert.ok(exactLiveRun(repaired.result), "The deployment did not produce live exact-model recovery evidence.");
  assert.ok(recoveryQuality.passed, `${repaired.result.message} ${JSON.stringify(recoveryQuality.checks)}`);
  console.log(`Deployed generation and recovery passed. Observed generation ${initial.observedMs} ms, recovery ${repaired.observedMs} ms.`);
}

function exactLiveRun(result: RunResult) {
  return result.trace.source === "inference" && result.run.attempts.length > 0 && result.run.attempts.length <= 5 &&
    result.run.attempts.every(({ model }) => model === MODEL);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : "The deployed test did not complete."); process.exitCode = 1; });
