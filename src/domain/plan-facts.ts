import { totals } from "./money";
import type { Content, Issue } from "./schema";
import { validate } from "./validate";

export const budgetMetrics = ["spend", "reserve", "allowance", "headroom", "fee-capacity"] as const;
export type BudgetMetric = typeof budgetMetrics[number];

export function budgetValues(plan: Pick<Content, "brief" | "costs">): Record<BudgetMetric, number> {
  const { spend, reserve, allowance, headroom } = totals(plan);
  return { spend, reserve, allowance, headroom, "fee-capacity": Math.max(0, headroom) };
}

const currentBudgetPhrases: [BudgetMetric, RegExp][] = [
  ["headroom", /(?:^|[.!?]\s+)(?:the )?(?:current |known )?headroom is (-?(?:\d{1,3}(?:,\d{3})+|\d+))(?![\d%]|[.,]\d)(?!\s*(?:k|thousand|million|dollars?|rupees?|euros?)\b)/gi],
  ["fee-capacity", /(?:^|[.!?]\s+)(?:the )?maximum absorbable (?:added |additional )?fees? (?:is|are) (\d{1,3}(?:,\d{3})+|\d+)(?![\d%]|[.,]\d)(?!\s*(?:k|thousand|million|dollars?|rupees?|euros?)\b)/gi],
];

export function budgetClaimConflicts(text: string, values: Record<BudgetMetric, number>) {
  return currentBudgetPhrases.flatMap(([metric, pattern]) => [...text.matchAll(pattern)].flatMap((match) => {
    const amount = Number(match[1].replaceAll(",", ""));
    return Number.isSafeInteger(amount) && amount !== values[metric] ? [{ metric, amount, expected: values[metric] }] : [];
  }));
}

// Option search operates on budget and scheduling facts. Narrative checks run on the integrated revision.
export function validateCandidate(plan: Content) {
  const checks = validate(plan);
  if (checks.some((issue) => issue.ruleId === "schema")) return checks;
  const values = budgetValues(plan);
  const responses = [...plan.risks.map(({ id, response }) => ({ id, text: response })),
    ...plan.tasks.filter((task) => task.status === "open").map(({ id, criterion }) => ({ id, text: criterion })),
    ...plan.assumptions.map((text) => ({ id: null, text }))];
  const budgetChecks: Issue[] = responses.flatMap(({ id, text }) => budgetClaimConflicts(text, values).map(({ metric, amount, expected }) => ({
    id: "", ruleId: "incorrect-budget-claim", kind: "budget", severity: "blocker", entityIds: id ? [id] : [],
    observed: `The plan states ${metric} is ${amount} ${plan.brief.currency} minor units.`,
    required: `The current revision computes ${expected} ${plan.brief.currency} minor units.`,
    repair: "Update the statement to the computed value or explicitly label an alternate scenario and its inputs.",
  })));
  const combined = [...checks, ...budgetChecks.map((issue, index) => ({ ...issue, id: `fact-${index + 1}` }))];
  return combined.length <= 350 ? combined : [...combined.filter((issue) => issue.severity === "blocker"),
    ...combined.filter((issue) => issue.severity === "warning")].slice(0, 350);
}
