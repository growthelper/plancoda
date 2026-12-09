import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { chromium, expect, type Browser } from "@playwright/test";
import { z } from "zod";
import { totals } from "../src/domain/money";
import { validateCandidate } from "../src/domain/plan-facts";
import { roles, runRequestSchema } from "../src/domain/schema";
import { auditMatches } from "../src/domain/state";
import { geminiQualificationFor, isGeminiQualification, isLocalQualification, maximumQuality } from "../src/server/inference-profile";
import { sanitizeModelData } from "../src/server/model-evidence";
import type { RunEvent } from "../src/server/orchestrate";

async function main() {
  const [briefPath, reportDir, mode] = process.argv.slice(2);
  assert(briefPath && reportDir && (!mode || mode === "--prepare"), "Supply a held-out brief and private report directory.");
  const prepare = mode === "--prepare";
  const source: unknown = JSON.parse(await readFile(briefPath, "utf8"));
  const input = runRequestSchema.parse(source);
  const { program } = z.object({ program: z.array(z.object({
    id: z.string(), duration: z.number().int().positive(), costId: z.string().optional(), coversGuests: z.boolean().optional(),
  })).default([]) }).parse(source);
  assert(input.mode === "create", "The browser qualification submits one new event.");
  const gemini = isGeminiQualification(process.env);
  const profile = gemini ? geminiQualificationFor(process.env.AI_MODEL) : maximumQuality;
  if (!prepare) assert(isLocalQualification(process.env) &&
    process.env.AI_ENABLED === "true" && process.env.AI_EVIDENCE_SOURCE !== "fixture", "Use the authorized live launcher.");
  const { brief, catalog } = input;
  const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
  const probe = createServer();
  await new Promise<void>((accept, reject) => probe.listen(0, "127.0.0.1", accept).on("error", reject));
  const address = probe.address();
  assert(address && typeof address !== "string");
  const { port } = address;
  await new Promise<void>((accept, reject) => probe.close((error) => error ? reject(error) : accept()));
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: { ...process.env, ...(prepare ? { AI_ENABLED: "false" } : {}), NEXT_TELEMETRY_DISABLED: "1" }, stdio: "ignore",
  });
  let browser: Browser | undefined;
  let assessment: Record<string, unknown> = { transport: "actual-localhost-browser", mode: prepare ? "preparation" : "live",
    model: profile.model, input, program, passed: false };
  const secrets = [process.env.AI_API_KEY ?? "", process.env.AI_BASE_URL ?? "", process.env.GEMINI_API_KEY ?? ""];
  const report = () => writeFile(resolve(reportDir, prepare ? "browser-preflight.json" : "assessment.json"),
    JSON.stringify(sanitizeModelData(assessment, secrets), null, 2) + "\n", { mode: 0o600 });
  const stop = () => { server.kill("SIGTERM"); void browser?.close(); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    for (let tries = 0; ; tries++) {
      const status = await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(2_000) })
        .then((response) => response.json()).catch(() => null);
      if (status?.configured === !prepare) break;
      assert(tries < 50 && server.exitCode === null, "The production localhost application did not reach the expected connection state.");
      await delay(200);
    }
    const chrome = process.env.CHROME_EXECUTABLE ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const executablePath = await access(chrome).then(() => chrome, () => undefined);
    const browserEnv = { ...process.env };
    for (const key of ["AI_API_KEY", "AI_BASE_URL", "AI_MODAL_PROXY_KEY", "AI_MODAL_PROXY_SECRET", "GEMINI_API_KEY"]) delete browserEnv[key];
    browser = await chromium.launch({ executablePath, headless: true, env: browserEnv });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1040 } });
    page.setDefaultTimeout(8_000);
    const browserErrors: string[] = [];
    page.on("pageerror", (error) => browserErrors.push(error.message));
    await page.goto(base);
    await page.getByLabel("Event type or name").fill(brief.type);
    await page.getByLabel("Event date").fill(brief.date);
    await page.locator('input[name="budget"]').fill((brief.budget / 100).toFixed(2));
    await page.getByLabel("Budget currency").selectOption(brief.currency);
    await page.getByLabel("Guest count").fill(String(brief.guests));
    await page.getByText("Assumptions and constraints", { exact: true }).click();
    await page.getByLabel("Venue opens").fill(clock(brief.accessStart));
    await page.getByLabel("Venue closes").fill(clock(brief.accessEnd));
    await page.getByLabel("Timezone").fill(brief.timezone);
    await page.getByLabel("Reserve %").fill(String(brief.reserveBps / 100));
    await page.getByLabel("Must-haves and known constraints").fill(brief.notes);
    await page.getByLabel("Optional cost and resource catalog").fill(JSON.stringify(catalog));
    for (const [index, rule] of brief.requirements.entries()) {
      await page.getByRole("button", { name: "Add requirement" }).click();
      await page.getByLabel("Requirement type").nth(index).selectOption(rule.kind);
      await page.getByLabel("Target entity ID").nth(index).fill(rule.targetId);
      if ("minute" in rule) await page.locator(".rule-row").nth(index).getByLabel("Required start").fill(clock(rule.minute));
    }
    const submit = page.getByRole("button", { name: "Create plan", exact: true });
    await expect(submit).toBeEnabled();
    if (prepare) {
      const post = page.waitForRequest((request) => request.url() === `${base}/api/plan` && request.method() === "POST",
        { timeout: 1_000 }).then(() => true, () => false);
      await submit.click();
      await expect(page.getByRole("dialog").getByText(/Live inference is disconnected/)).toBeVisible();
      assert.equal(await post, false, "Preparation must never issue a planning request.");
      assert.deepEqual(browserErrors, []);
      assessment = { ...assessment, passed: true, browserErrors };
      console.log("PASS production localhost brief form and held-out inputs. No inference submitted.");
    } else {
      const started = performance.now();
      const pending = page.waitForResponse((response) => response.url() === `${base}/api/plan` && response.request().method() === "POST",
        { timeout: 20_000 });
      await submit.click();
      const response = await pending;
      assessment = { ...assessment, httpStatus: response.status(), browserErrors };
      const submitted = runRequestSchema.parse(response.request().postDataJSON());
      assert(submitted.mode === "create");
      const withoutRequirementIds = (value: typeof brief) => ({
        ...value, requirements: value.requirements.map(({ id: _id, ...rule }) => rule),
      });
      assert.deepEqual(withoutRequirementIds(submitted.brief), withoutRequirementIds(brief));
      assert.deepEqual(submitted.catalog, catalog);
      const raw = await response.text();
      assert(response.ok(), `The localhost route returned HTTP ${response.status()}. ${raw}`);
      const events = raw.trim().split("\n").map((line) => JSON.parse(line) as RunEvent);
      const result = events.find((event) => event.type === "result")?.result;
      assessment = { ...assessment, observedMs: Math.round(performance.now() - started),
        stageEvents: events.filter((event) => event.type !== "heartbeat" && event.type !== "result"), result };
      await page.screenshot({ path: resolve(reportDir, "localhost-result.png"), fullPage: true });
      assert(result?.status === "review" && result.plan, "No verified candidate was returned.");
      const plan = result.plan;
      assert.equal(plan.source, "live");
      assert.equal(result.trace.source, "inference");
      assert.deepEqual(plan.costs, catalog.costs, "Entered prices and commitments must survive.");
      assert(totals(plan).headroom >= 0 && !totals(plan).unknown, "The complete budget must fit and preserve reserve.");
      assert(plan.tasks.length > 0 && ["setup", "program", "teardown"].every((kind) => plan.activities.some((row) => row.kind === kind && row.active)));
      assert.equal(validateCandidate(plan).filter((issue) => issue.severity === "blocker").length, 0);
      for (const expected of program) {
        const activity = plan.activities.find((row) => row.id === expected.id && row.active && row.kind === "program");
        assert(activity, `The plan omitted the held-out program activity ${expected.id}.`);
        assert.equal(activity.end - activity.start, expected.duration, `Incorrect duration for ${expected.id}.`);
        if (expected.costId !== undefined) assert.equal(activity.costId, expected.costId);
        if (expected.coversGuests !== undefined) assert.equal(activity.coversGuests, expected.coversGuests);
      }
      assert(await auditMatches(plan), "The independent pass must apply to the exact revision and content hash.");
      const attempts = result.run.attempts;
      const succeeded = attempts.filter((attempt) => attempt.status === "success");
      assert(roles.every((role) => succeeded.some((attempt) => attempt.role === role)));
      assert(succeeded.every((attempt) => attempt.model === profile.model && attempt.responseId &&
        attempt.inputTokens !== null && attempt.outputTokens !== null && attempt.thinkingTokens !== null &&
        attempt.requestedEffort === profile.effort && attempt.requestedThinkingTokens === (gemini ? undefined : maximumQuality.thinkingTokens) &&
        attempt.requestedCompletionTokens === profile.completionTokens));
      assert.equal(new Set(succeeded.map((attempt) => attempt.responseId)).size, succeeded.length);
      const reviewer = succeeded.findLast((attempt) => attempt.role === roles[2]);
      assert(reviewer && result.trace.entries.some((entry) => entry.type === "artifact" && entry.attempt === reviewer.attempt &&
        entry.revision === plan.revision && entry.output.contract === "Audit" && entry.output.value.verdict === "pass"));
      const journal = (await readFile(process.env.PLANCODA_MODEL_EVIDENCE_PATH!, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      assert(succeeded.every((attempt) => journal.some((entry) => entry.attempt.responseId === attempt.responseId &&
        entry.evidence?.finishReason === "stop" && typeof entry.evidence.completion === "string")), "The private answer evidence is incomplete.");
      await expect(page.getByRole("dialog").getByText("Verified against this exact revision")).toBeVisible();
      assert.deepEqual(browserErrors, []);
      assessment = { ...assessment, passed: true, approvedRevision: plan.revision, auditResponseId: reviewer.responseId, auditHash: plan.audit?.hash };
      console.log("PASS production localhost creation, deterministic checks, all three roles and independent revision approval.");
    }
  } catch (error) {
    assessment = { ...assessment, error: stripVTControlCharacters(error instanceof Error ? error.message : String(error)) };
    process.exitCode = 1;
  } finally {
    try { await report(); } finally { await browser?.close(); server.kill("SIGTERM"); }
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
