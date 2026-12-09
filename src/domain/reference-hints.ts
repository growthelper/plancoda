import type { z } from "zod";
import type { Content, Issue, planToolsSchema } from "./schema";

type Hint = NonNullable<z.infer<typeof planToolsSchema>["referenceHints"]>[number];

export function explainReferenceFailures(plan: Content, findings: Issue[]): Hint[] {
  const activities = new Map(plan.activities.filter((row) => row.active).map((row) => [row.id, row]));
  const tasks = new Map(plan.tasks.filter((row) => row.status !== "superseded").map((row) => [row.id, row]));
  const options = new Map(plan.costs.flatMap((cost) => cost.selection === null ? [] :
    cost.options.map((option) => [option.id, cost.id] as const)));
  const hints: Hint[] = [];
  for (const issue of findings) {
    const [from, target] = issue.entityIds;
    if (!from || !target) continue;
    if (issue.ruleId === "task-link" || issue.ruleId === "risk-link") {
      const owner = options.get(target);
      if (owner) hints.push({ issueId: issue.id, from, target, replacements: [owner],
        detail: "The reference identifies a catalog option. Its active parent cost line is an admissible link." });
    }
    if (issue.ruleId === "inactive-predecessor" && tasks.has(target)) {
      const subject = activities.get(from);
      const replacements = tasks.get(target)!.linkedIds.filter((id) => {
        const activity = activities.get(id);
        return subject && activity && id !== from && activity.end <= subject.start;
      });
      hints.push({ issueId: issue.id, from, target, replacements,
        detail: "The predecessor is a preparation task. Its deadline belongs in the checklist. Verify any linked earlier activity before adding it as a predecessor." });
    }
    if (hints.length >= 12) break;
  }
  return hints;
}
