import { appendFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import type { RunRequest } from "../src/domain/schema";
import { sanitizeModelData } from "../src/server/model-evidence";
import { GEMINI_API } from "../src/server/model-transport";
import { orchestrate, type RunResult } from "../src/server/orchestrate";
import { createClient, ModelOutputError, type AgentClient } from "../src/server/provider";
import { qualificationMilestones, qualify } from "./qualification";
import { repairCafe } from "./scenarios";

const candidateSchema = z.object({
  name: z.string(), version: z.string().optional(), inputTokenLimit: z.number().int().positive(), outputTokenLimit: z.number().int().positive(),
  supportedGenerationMethods: z.array(z.string()),
});

async function metadata(model: string, key: string, signal: AbortSignal) {
  const response = await fetch(`${GEMINI_API}/models/${encodeURIComponent(model)}`, {
    headers: { "x-goog-api-key": key }, signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]), redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Gemini model metadata returned HTTP ${response.status}.`);
  }
  const modelInfo = candidateSchema.parse(await response.json());
  if (modelInfo.name !== `models/${model}` || !modelInfo.supportedGenerationMethods.includes("generateContent")) {
    throw new Error("The credential did not list the requested model and its generation method.");
  }
  return modelInfo;
}

async function main() {
  const { values } = parseArgs({ options: { model: { type: "string" }, "execute-authorized": { type: "boolean" } }, strict: true });
  const model = values.model ?? "gemini-4-hydrogen";
  if (!["gemini-4-hydrogen", "gemini-3.8-flash"].includes(model)) throw new Error("Select an explicitly supported free-tier candidate for this qualification.");
  const credential = process.env.GEMINI_API_KEY;
  if (!credential) throw new Error("No Gemini Developer API credential is configured for Plancoda.");
  const key: string = credential;
  const execute = values["execute-authorized"] === true;
  if (execute && process.env.GEMINI_FREE_TIER_CONFIRMED !== "true") throw new Error("The $0 qualification requires a confirmed free-tier project.");
  const stop = new AbortController();
  process.once("SIGTERM", () => stop.abort());
  process.once("SIGINT", () => stop.abort());
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(execute ? 330_000 : 15_000)]);
  const info = await metadata(model, key, signal);
  console.log(`${model} · metadata verified · maximum output ${info.outputTokenLimit.toLocaleString()} tokens`);
  if (!execute) return;

  const env = { ...process.env, AI_PROVIDER: "gemini", AI_ENABLED: "true", AI_MODEL: model, AI_RESPONSE_FORMAT: "json_schema", AI_STREAM_OUTPUT: "true",
    AI_MAX_COMPLETION_TOKENS: String(Math.min(info.outputTokenLimit, 8192)), AI_DRAFT_MAX_COMPLETION_TOKENS: "" };
  if (Number(env.AI_MAX_COMPLETION_TOKENS) < 6144) throw new Error("The selected model did not advertise sufficient Workhorse output headroom.");
  const provider = createClient(env, { mastermind: "high", workhorse: "low", devil: "high" }, { retainEvidence: true });
  const root = ".eventiq-local";
  await mkdir(root, { recursive: true, mode: 0o700 });
  const destination = await mkdtemp(join(root, "qualification-gemini-"));
  const file = join(destination, "assessment.json");
  const journalPath = join(destination, "attempts.ndjson");
  writeFileSync(journalPath, "", { flag: "wx", mode: 0o600 });
  const observations: { scenario: string; result: RunResult; quality: Awaited<ReturnType<typeof qualify>> }[] = [];
  const milestones = { creation: { status: "not-run" }, creationAudit: { status: "not-run" }, recovery: { status: "not-run" }, finalVerification: { status: "not-run" } };
  let attempts = 0;
  const journal = (details: object) => appendFileSync(journalPath, `${JSON.stringify(sanitizeModelData({ at: new Date().toISOString(), ...details }, [key]))}\n`);
  async function save() {
    const report = { source: "gemini", model, attemptLimit: 10, costLimitUsd: 0, attempts, observations, milestones, metadata: info, attemptJournal: "attempts.ndjson" };
    await writeFile(`${file}.tmp`, JSON.stringify(sanitizeModelData(report, [key]), null, 2) + "\n", { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  }
  async function operation(scenario: "entered-catalog" | "recovery", request: RunRequest) {
    const client: AgentClient = { ...provider, async invoke(stage, input, signal, correction, progress) {
      if (attempts >= 10) throw new Error("The managed qualification exhausted its attempt limit.");
      signal.throwIfAborted();
      const attempt = ++attempts;
      journal({ type: "dispatch", scenario, stage, attempt, effort: provider.effortFor?.(stage), correctionPaths: correction?.issues.map(({ path }) => path) });
      const before = performance.now();
      try {
        const reply = await provider.invoke(stage, input, signal, correction, progress);
        journal({ type: "response", attempt, stage, elapsedMs: Math.round(performance.now() - before), usage: reply.usage, evidence: reply.evidence });
        return reply;
      } catch (error) {
        journal({ type: "failed", attempt, stage, elapsedMs: Math.round(performance.now() - before),
          ...(error instanceof ModelOutputError ? { message: error.message, usage: error.usage, evidence: error.evidence } : {}) });
        throw error;
      }
    } };
    const result = await orchestrate({ request, client, signal, attemptLimit: 5, deadlineMs: 160_000, emit(event) {
      if (event.type === "attempt") console.log(`${event.record.role} · ${event.record.status} · ${event.record.latencyMs} ms`);
    } });
    const quality = await qualify(scenario, request, result);
    observations.push({ scenario, result, quality });
    const verification = await qualificationMilestones(scenario === "recovery" ? "recover" : "create", result, model);
    Object.assign(milestones, verification);
    await save();
    return { result, quality };
  }

  await save();
  const initial = await operation("entered-catalog", repairCafe);
  if (initial.result.plan && initial.quality.passed && milestones.creationAudit.status === "passed" && !signal.aborted) {
    await operation("recovery", { mode: "recover", plan: initial.result.plan, budget: 145_000 });
  }
  console.log(`Managed assessment saved to ${file}.`);
  if (milestones.creationAudit.status !== "passed" || milestones.finalVerification.status !== "passed" || observations.some(({ quality }) => !quality.passed)) process.exitCode = 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "";
  console.error(/^(No Gemini|The \$0 qualification|Gemini model metadata|Select an explicitly|The credential did not|The selected model did not)/.test(message)
    ? message : "Managed qualification stopped. Review the private assessment if one was created.");
  process.exitCode = 1;
});
