import { isDeepStrictEqual } from "node:util";
import { selectedOption, totals } from "../src/domain/money";
import { contentSchema, type RunRequest } from "../src/domain/schema";
import { auditMatches } from "../src/domain/state";
import { validateCandidate } from "../src/domain/plan-facts";
import type { RunResult } from "../src/server/orchestrate";
import type { Stage } from "../src/server/provider";
import focusedProfile from "./focused-qualification.json";

export type Scenario = "entered-catalog" | "allocations" | "contradiction" | "impossible-budget" | "recovery" | "recovery-floor";

const expectedMs = (stage: Stage) => focusedProfile.stages[stage].seconds * 1000;
const verifyMs = focusedProfile.localVerificationSeconds * 1000;
export const focusedOperationMs = focusedProfile.operationSeconds * 1000;
export const focusedCreateMs = verifyMs + expectedMs("mastermind") + expectedMs("draft") + expectedMs("devil");
export const focusedRecoverMs = verifyMs + expectedMs("mastermind") + expectedMs("repair") + 2 * expectedMs("devil");

export function focusedStageWindow(mode: "create" | "recover", remainingMs: () => number) {
  let dispatchedDisruptionAudit = false;
  return (stage: Stage, label?: string) => {
    let reservedMs = verifyMs;
    if (stage === "mastermind" || stage === "scope-objective") {
      reservedMs += mode === "create" ? expectedMs("draft") + expectedMs("devil") : 2 * expectedMs("devil") + expectedMs("repair");
    }
    if (stage === "devil" && mode === "recover" && (label?.startsWith("Audit the disruption") ?? !dispatchedDisruptionAudit)) {
      reservedMs += expectedMs("repair") + expectedMs("devil");
    }
    if (stage === "draft" || stage === "repair") reservedMs += expectedMs("devil");
    const available = Math.floor(remainingMs() - reservedMs);
    if (available < expectedMs(stage)) throw new Error(`Insufficient runtime to ${mode === "create" ? "create the plan" : "complete recovery"} and finish independent verification.`);
    if (stage === "devil" && mode === "recover") dispatchedDisruptionAudit = true;
    return available;
  };
}

export async function qualificationMilestones(mode: "create" | "recover", result: RunResult, expectedModel: string) {
  const { plan, run, trace } = result;
  const artifactIndex = trace.entries.findLastIndex((entry) => entry.type === "artifact" &&
    entry.output.contract === (mode === "create" ? "PlanDraft" : "PlanPatch"));
  const validation = artifactIndex < 0 ? undefined : trace.entries.slice(artifactIndex + 1).findLast((entry) => entry.type === "validation");
  const auditedStages = mode === "create" ? ["Audit the draft", "Audit the corrected plan", "Audit the corrected catalog plan"] : ["Verify the repaired revision"];
  const auditor = run.attempts.findLast((attempt) => attempt.role === "Devil’s Advocate" && auditedStages.includes(attempt.stage.replace(/ · repair fields$/, "")));
  const review = trace.entries.find((entry) => entry.type === "artifact" && entry.attempt === auditor?.attempt && entry.output.contract === "Audit");
  const checked = validation?.type === "validation" ? validation : null;
  const blockers = checked?.checks.filter((issue) => issue.severity === "blocker").length ?? null;
  const candidate = {
    status: checked ? blockers ? "blocked" : "validated" : artifactIndex >= 0 ? "returned" : "not-run",
    revision: checked?.revision ?? null, blockers,
  };
  const verdict = review?.type === "artifact" && review.output.contract === "Audit" ? review.output.value.verdict : null;
  const receipt = auditor?.model === expectedModel && auditor.status === "success" ? auditor.responseId : null;
  const auditedRevision = review?.type === "artifact" ? review.revision : null;
  const verified = Boolean(plan && result.status === "review" && auditedRevision === plan.revision && checked?.revision === plan.revision && receipt && verdict === "pass" &&
    blockers === 0 && await auditMatches(plan) && !validateCandidate(plan).some((issue) => issue.severity === "blocker"));
  const audit = {
    status: verified ? "passed" : verdict === "blocked" || verdict === "revise" || (verdict === "pass" && blockers !== null && blockers > 0) ? "blocked"
      : auditor ? "incomplete" : "not-run",
    verdict, responseId: receipt, revision: auditedRevision, hash: verified ? plan?.audit?.hash ?? null : null,
  };
  return mode === "create" ? { creation: candidate, creationAudit: audit } : { recovery: candidate, finalVerification: audit };
}

export async function qualify(scenario: Scenario, request: RunRequest, result: RunResult) {
  const { plan, run } = result;
  const checks: Record<string, boolean> = {};
  const successfulAttempts = run.attempts.filter((attempt) => attempt.status === "success");
  const schemaSuccesses = successfulAttempts.length;
  const roleCounts = {
    mastermind: successfulAttempts.filter((attempt) => attempt.role === "Mastermind").length,
    workhorse: successfulAttempts.filter((attempt) => attempt.role === "Workhorse").length,
    devil: successfulAttempts.filter((attempt) => attempt.role === "Devil’s Advocate").length,
  };

  if (scenario === "contradiction") {
    checks.noCandidate = plan === null;
    checks.auditedByModel = roleCounts.devil >= 1;
    checks.conflictingStartsIdentified = (result.audit?.issues ?? []).some((issue) => {
      const finding = [issue.observed, issue.required, issue.repair].join(" ");
      const hasFirst = /16\s*[:.]\s*00|\b4\s*(?::\s*00)?\s*p\.?m\.?\b|\b960\b/i.test(finding);
      const hasSecond = /17\s*[:.]\s*15|\b5\s*:\s*15\s*p\.?m\.?\b|\b1035\b/i.test(finding);
      return issue.severity === "blocker" && hasFirst && hasSecond;
    });
  } else if (scenario === "impossible-budget") {
    checks.noCandidate = plan === null;
    checks.budgetViolationDetected = result.checks.some((issue) => issue.ruleId === "budget-headroom" && issue.severity === "blocker");
  } else if (scenario === "recovery-floor") {
    checks.noCandidate = plan === null;
    checks.noProviderAttempts = run.attempts.length === 0;
    checks.floorProven = result.search?.status === "known-floor" &&
      result.search.floor === 125_000 && result.search.allowance === 88_200 && result.search.gap === 36_800;
  } else {
    checks.verifiedCandidate = result.status === "review" && !!plan && await auditMatches(plan) &&
      !validateCandidate(plan).some((issue) => issue.severity === "blocker");
    checks.allRolesResponded = roleCounts.mastermind >= 1 && roleCounts.workhorse >= 1 &&
      roleCounts.devil >= (scenario === "recovery" ? 2 : 1);
    if (plan && request.mode === "create") {
      checks.briefPreserved = isDeepStrictEqual(plan.brief, request.brief);
    }
    if (plan && scenario === "entered-catalog" && request.mode === "create") {
      checks.enteredCatalogPreserved = isDeepStrictEqual(plan.evidence, request.catalog.evidence) &&
        isDeepStrictEqual(plan.costs, request.catalog.costs) && isDeepStrictEqual(plan.resources, request.catalog.resources);
      const banner = plan.activities.find((activity) => activity.costId === "welcome-banner" && activity.active && !activity.required);
      checks.optionalBannerIsLinked = !!banner && plan.tasks.some((task) => task.status === "open" && task.linkedIds.includes(banner.id));
      checks.orientationCoversGuests = plan.activities.some((activity) => activity.active && activity.coversGuests &&
        /orientation|briefing|welcome/i.test(activity.label));
    }
    if (plan && scenario === "allocations") {
      const activityLabels = plan.activities.filter((activity) => activity.active).map((activity) => activity.label).join(" ");
      checks.workshopAgenda = [/welcome|intro|arrival|check.in/i, /poem|poet|draft|writing/i, /break|refreshment|recess/i, /zin(e|es)|assemble|assembly|fold/i].every((step) => step.test(activityLabels));
      checks.bilingualMaterialsReview = plan.tasks.some((task) => /bilingual|language|translation/i.test(task.owner) &&
        /review|check|prepare|approve|verif/i.test(task.label + " " + task.criterion) &&
        /material|handout|resource|worksheet|text/i.test(task.label + " " + task.criterion));
      checks.estimatesDisclosed = plan.costs.length > 0 && plan.evidence.length > 0 &&
        plan.evidence.every((item) => item.kind === "estimate") && totals(plan).unknown;
    }
    if (plan && scenario === "recovery" && request.mode === "recover") {
      const { plan: accepted, budget } = request;
      const original = contentSchema.parse(accepted);
      checks.briefPreserved = isDeepStrictEqual(plan.brief, { ...original.brief, budget });
      checks.venueAndInputsPreserved = isDeepStrictEqual(plan.evidence, original.evidence) &&
        isDeepStrictEqual(plan.resources, original.resources) &&
        isDeepStrictEqual(plan.costs.filter((cost) => cost.commitment !== "uncommitted"), original.costs.filter((cost) => cost.commitment !== "uncommitted"));
      const menu = plan.costs.find((item) => item.id === "clinic-meals");
      const banner = plan.costs.find((item) => item.id === "welcome-banner");
      checks.enteredSelectionsOnly = !!menu && selectedOption(menu)?.id === "clinic-meals-alternative-1" &&
        selectedOption(menu)?.guestsCovered === original.brief.guests && banner?.selection === null && totals(plan).spend === 125_000;
      const bannerSlots = original.activities.filter((activity) => activity.active && activity.costId === "welcome-banner");
      checks.bannerScheduleCancelled = bannerSlots.length > 0 &&
        bannerSlots.every((before) => plan.activities.some((after) => before.id === after.id && !after.active));
      const bannerIds = new Set(["welcome-banner", ...bannerSlots.map((slot) => slot.id)]);
      const bannerTasks = original.tasks.filter((task) => task.status === "open" && task.linkedIds.some((id) => bannerIds.has(id)));
      checks.bannerTasksSuperseded = bannerTasks.length > 0 &&
        bannerTasks.every((before) => plan.tasks.some((after) => before.id === after.id && after.status === "superseded"));
      checks.retainedScheduleUnchanged = original.activities.filter((activity) => activity.active && activity.costId !== "welcome-banner")
        .every((before) => plan.activities.some((after) => isDeepStrictEqual(after, before)));
    }
  }
  return { passed: Object.values(checks).every(Boolean), checks, schemaSuccesses, attempts: run.attempts.length };
}
