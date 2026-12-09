import { rename, writeFile } from "node:fs/promises";
import { totals } from "../src/domain/money";
import type { RunRequest } from "../src/domain/schema";
import { planDeadline } from "../src/server/deadline";
import { orchestrate, type RunResult } from "../src/server/orchestrate";
import { createClient, providerConfigured } from "../src/server/provider";
import { qualify, type Scenario } from "./qualification";
import { astronomy, impossibleBudget, poetryWorkshop, repairCafe } from "./scenarios";

const effortOptions = ["none", "low", "medium", "high"] as const;
type Effort = typeof effortOptions[number];
const names: Record<Scenario, string> = {
  "entered-catalog": "Unfamiliar entered catalog",
  allocations: "Unfamiliar generative allocations",
  contradiction: "Contradictory requirements in natural language",
  "impossible-budget": "Impossible entered budget",
  recovery: "Custom event recovery using supplied alternatives",
  "recovery-floor": "Custom event recovery below the entered floor",
};

async function main() {
  if (!process.argv.includes("--execute-authorized") || !providerConfigured()) {
    console.log("Live benchmark skipped. An authorized endpoint and --execute-authorized are required. No model calls were made.");
    return;
  }
  const configurations = (process.env.BENCH_WORKHORSE_EFFORTS ?? "low,high").split(",").map((item) => item.trim()) as Effort[];
  if (configurations.length > 4 || configurations.some((item) => !effortOptions.includes(item)) ||
      new Set(configurations).size !== configurations.length) {
    throw new Error("Set BENCH_WORKHORSE_EFFORTS to up to four distinct supported efforts.");
  }
  const limit = Number(process.env.BENCH_MAX_MODEL_ATTEMPTS);
  if (!Number.isInteger(limit) || limit < 5 || limit > 60) throw new Error("Set BENCH_MAX_MODEL_ATTEMPTS to the authorized cap (5–60).");
  const deadline = planDeadline(process.env.PLAN_DEADLINE_MS);
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  const observations: unknown[] = [];
  const skipped: { scenario: Scenario; effort: Effort; reason: string }[] = [];
  const output = process.env.BENCH_OUTPUT ?? "docs/live-benchmark.json";
  const startedAt = new Date().toISOString();
  let attempts = 0;

  async function report(recommendation: Effort | null = null) {
    const pending = `${output}.${process.pid}.tmp`;
    await writeFile(pending, JSON.stringify({
      source: "live", startedAt, attemptLimit: limit, attempts, recommendation, observations, skipped,
    }, null, 2) + "\n", { mode: 0o600 });
    await rename(pending, output);
  }

  async function probe(scenario: Scenario, request: RunRequest, effort: Effort) {
    if (controller.signal.aborted || attempts + 5 > limit) {
      skipped.push({ scenario, effort, reason: controller.signal.aborted ? "Cancelled" : "Insufficient capacity for the five-attempt run bound" });
      return null;
    }
    const client = createClient(process.env, { workhorse: effort });
    const result = await orchestrate({
      request, client, signal: controller.signal, deadlineMs: deadline,
      emit(event) { if (event.type === "attempt") attempts += 1; },
    });
    const quality = await qualify(scenario, request, result);
    observations.push({
      scenario, name: names[scenario], effort, requestedModel: client.model, status: result.status, message: result.message,
      quality, elapsedMs: result.run.latencyMs, attempts: result.run.attempts, findings: result.audit,
      deterministicChecks: result.checks, search: result.search, plan: result.plan, budget: result.plan ? totals(result.plan) : null,
    });
    await report();
    console.log(`${names[scenario]} [${effort}] ${result.status} · ${quality.schemaSuccesses}/${quality.attempts} validated outputs · ${result.run.latencyMs} ms · quality checks ${quality.passed ? "pass" : "fail"}`);
    return { result, quality };
  }

  type Observation = { result: RunResult; quality: Awaited<ReturnType<typeof qualify>> };
  const candidates: { effort: Effort; cafe: Observation | null; poetry: Observation | null }[] = [];
  for (const effort of configurations) {
    const cafe = await probe("entered-catalog", repairCafe, effort);
    const poetry = await probe("allocations", poetryWorkshop, effort);
    candidates.push({ effort, cafe, poetry });
  }
  const qualified = candidates
    .filter(({ cafe, poetry }) => cafe?.quality.passed && poetry?.quality.passed)
    .sort((left, right) => {
      const rate = ({ cafe, poetry }: typeof left) => (cafe!.quality.schemaSuccesses + poetry!.quality.schemaSuccesses) /
        (cafe!.quality.attempts + poetry!.quality.attempts);
      const latency = ({ cafe, poetry }: typeof left) => cafe!.result.run.latencyMs + poetry!.result.run.latencyMs;
      return rate(right) - rate(left) || latency(left) - latency(right);
    });
  const favorite = qualified[0] ?? candidates.find(({ cafe }) => cafe?.quality.passed);
  const effort = favorite?.effort ?? configurations[0];
  const conflict = await probe("contradiction", astronomy, effort);
  const impossible = await probe("impossible-budget", impossibleBudget, effort);
  const accepted = favorite?.cafe?.result.plan;
  const floor = accepted && await probe("recovery-floor", { mode: "recover", plan: accepted, budget: 98_000 }, effort);
  const recovery = accepted && await probe("recovery", { mode: "recover", plan: accepted, budget: 145_000 }, effort);
  const comparable = candidates.length > 1 && candidates.every(({ cafe, poetry }) => cafe && poetry);
  const recommendation = comparable && qualified.length > 0 && conflict?.quality.passed && impossible?.quality.passed &&
    recovery?.quality.passed && floor?.quality.passed ? effort : null;
  await report(recommendation);
  console.log(`Recorded ${attempts} actual model attempts under the cap of ${limit}. ${recommendation ? `Recommended Workhorse effort: ${recommendation}.` : "No Workhorse effort qualified for recommendation."}`);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : "Benchmark could not finish."); process.exitCode = 1; });
