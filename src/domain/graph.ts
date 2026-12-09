import type { Content } from "./schema";

export function findCycle(nodes: readonly string[], edges: ReadonlyMap<string, readonly string[]>) {
  const done = new Set<string>();
  const path = new Set<string>();
  const included = new Set(nodes);
  function visit(node: string): string[] | null {
    if (path.has(node)) return [...path].slice([...path].indexOf(node)).concat(node);
    if (done.has(node)) return null;
    path.add(node);
    for (const dependency of edges.get(node) ?? []) {
      if (!included.has(dependency)) continue;
      const cycle = visit(dependency);
      if (cycle) return cycle;
    }
    path.delete(node);
    done.add(node);
    return null;
  }
  for (const node of nodes) {
    const cycle = visit(node);
    if (cycle) return cycle;
  }
  return null;
}

export type ImpactCause = "cost" | "price source" | "catalog option" | "option timing" | "capacity source" |
  "resource" | "predecessor" | "resource sequence" | "preparation" | "execution" | "completion" | "mitigation" | "requirement";
export type ImpactStep = { id: string; from: string | null; cause: ImpactCause | null; distance: number };

export function scheduledResourceLinks(plan: Content) {
  const active = plan.activities.filter((row) => row.active).sort((left, right) => left.start - right.start);
  return plan.resources.filter((row) => row.exclusive).flatMap((resource) => {
    const uses = active.filter((row) => row.resourceIds.includes(resource.id));
    return uses.slice(1).map((row, index) => ({ from: uses[index].id, to: row.id }));
  });
}

export function impactWalk(plan: Content, changed: string[], order: readonly { from: string; to: string }[] = []): ImpactStep[] {
  const dependents = new Map<string, Map<string, ImpactCause>>();
  function link(from: string, to: string, cause: ImpactCause) {
    const links = dependents.get(from) ?? new Map<string, ImpactCause>();
    if (!links.has(to)) links.set(to, cause);
    dependents.set(from, links);
  }
  for (const row of plan.costs) {
    for (const option of row.options) {
      link(option.evidenceId, row.id, "price source");
      link(option.id, row.id, "catalog option");
      option.timing.forEach((timing) => link(row.id, timing.activityId, "option timing"));
    }
  }
  for (const row of plan.resources) if (row.capacity) link(row.capacity.evidenceId, row.id, "capacity source");
  for (const row of plan.activities) {
    if (row.costId) link(row.costId, row.id, "cost");
    for (const edge of row.after) link(edge.id, row.id, "predecessor");
    for (const resource of row.resourceIds) link(resource, row.id, "resource");
  }
  for (const edge of order) link(edge.from, edge.to, "resource sequence");
  for (const row of plan.tasks) row.linkedIds.forEach((id) => link(id, row.id,
    row.deadlineKind === "execute" ? "execution" : row.deadlineKind === "complete" ? "completion" : "preparation"));
  for (const row of plan.risks) row.linkedIds.forEach((id) => link(id, row.id, "mitigation"));
  for (const row of plan.brief.requirements) link(row.targetId, row.id, "requirement");
  const seen = new Set(changed);
  const queue: ImpactStep[] = [...seen].map((id) => ({ id, from: null, cause: null, distance: 0 }));
  for (const step of queue) {
    for (const [dependent, cause] of dependents.get(step.id) ?? []) {
      if (seen.has(dependent)) continue;
      seen.add(dependent);
      queue.push({ id: dependent, from: step.id, cause, distance: step.distance + 1 });
    }
  }
  return queue;
}

export function impact(plan: Content, changed: string[], order: readonly { from: string; to: string }[] = []) {
  return impactWalk(plan, changed, order).map((step) => step.id);
}
