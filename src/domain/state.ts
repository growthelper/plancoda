import { totals } from "./money";
import { protectedCost } from "./recovery";
import { contentSchema, planSchema, type Content, type EventPlan } from "./schema";
import { validateCandidate } from "./plan-facts";

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function candidateHash(plan: EventPlan) {
  const data = new TextEncoder().encode(canonical({ revision: plan.revision, content: contentSchema.parse(plan) }));
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, "0")).join("");
}

export async function auditMatches(plan: EventPlan) {
  return Boolean(plan.audit && plan.audit.revision === plan.revision && plan.audit.result.verdict === "pass" &&
    !plan.audit.result.issues.some((issue) => issue.severity === "blocker") && plan.audit.hash === await candidateHash(plan));
}

export function revision(content: Content, parent: EventPlan | null, source: EventPlan["source"]): EventPlan {
  return {
    ...contentSchema.parse(content), schemaVersion: 1, revision: crypto.randomUUID(), parentRevision: parent?.revision ?? null,
    createdAt: new Date().toISOString(), source, origin: parent?.origin ?? (source === "sample" ? "sample" : "custom"), validation: validateCandidate(content), audit: null, runs: parent?.runs ?? [],
  };
}

export const STORAGE_KEY = "eventiq.workspace.v1";
const MAX_REVISIONS = 15;
export type Workspace = { current: string | null; revisions: EventPlan[] };

export function readWorkspace(storage: Pick<Storage, "getItem">): Workspace {
  const item = storage.getItem(STORAGE_KEY);
  if (!item) return { current: null, revisions: [] };
  const raw = JSON.parse(item);
  if (!raw || !Array.isArray(raw.revisions) || raw.revisions.length > MAX_REVISIONS ||
      !(raw.current === null || typeof raw.current === "string")) throw new Error("Saved plan data could not be read.");
  const revisions = raw.revisions.map((plan: unknown) => planSchema.parse(plan));
  if (raw.current && !revisions.some((row: EventPlan) => row.revision === raw.current)) throw new Error("The saved revision no longer exists.");
  return { current: raw.current, revisions };
}

export async function saveReview(storage: Pick<Storage, "getItem" | "setItem">, candidate: EventPlan, expected: string | null, mode: "new" | "revision" | "sample" | "inputs") {
  const plan = planSchema.parse(candidate);
  const root = mode === "new" || mode === "sample";
  if ((root ? plan.parentRevision !== null : plan.parentRevision !== expected) || (mode === "revision" && expected === null)) throw new Error("Review this change against the current plan.");
  if (mode === "new" || mode === "revision") {
    if (validateCandidate(plan).some((issue) => issue.severity === "blocker")) throw new Error("Resolve deterministic blockers before applying.");
    if (plan.source !== "replay" && !await auditMatches(plan)) throw new Error("The audit does not apply to this candidate.");
    if (plan.source === "replay" && mode !== "revision") throw new Error("Replay is available only for a sample revision.");
  }
  // No asynchronous boundary between rereading the base revision and writing the new one.
  const old = readWorkspace(storage);
  if (old.current !== expected || old.revisions.some((row) => row.revision === plan.revision)) throw new Error("The saved plan changed. Reopen the current revision and run the change again.");
  if (plan.source === "replay" && !old.revisions.some((row) => row.revision === expected && row.origin === "sample")) throw new Error("Replay requires a sample base.");
  if (mode === "revision") {
    const base = old.revisions.find((row) => row.revision === expected);
    const now = new Date().toISOString();
    if (base?.costs.some((cost) => protectedCost(cost, now) && plan.costs.find((row) => row.id === cost.id)?.selection !== cost.selection)) {
      throw new Error("A protected commitment or closed change deadline prevents applying this selection.");
    }
    const lockedCosts = new Set(base?.costs.filter((cost) => protectedCost(cost, now)).map((cost) => cost.id));
    if (base?.activities.some((row) => {
      if (!row.costId || !lockedCosts.has(row.costId)) return false;
      const candidate = plan.activities.find((item) => item.id === row.id);
      return !candidate || candidate.active !== row.active || candidate.start !== row.start || candidate.end !== row.end;
    })) throw new Error("A protected commitment or closed change deadline prevents applying these activity times.");
  }
  const workspace = { current: plan.revision, revisions: [plan, ...old.revisions].slice(0, MAX_REVISIONS) };
  storage.setItem(STORAGE_KEY, JSON.stringify(workspace));
  return workspace;
}

export function diff(before: Content, after: Content) {
  function rows<T extends { id: string; label: string }>(previous: T[], next: T[]) {
    const old = new Map(previous.map((row) => [row.id, row]));
    return next.flatMap((row) => {
      const prior = old.get(row.id);
      return canonical(prior ?? null) !== canonical(row) ? [{ id: row.id, label: row.label, before: prior, after: row }] : [];
    });
  }
  return { before: totals(before), after: totals(after), costs: rows(before.costs, after.costs), activities: rows(before.activities, after.activities), tasks: rows(before.tasks, after.tasks) };
}

export function timeLabel(minute: number) {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

export function dateLabel(date: string, options: Intl.DateTimeFormatOptions = { weekday: "long", month: "long", day: "numeric", year: "numeric" }) {
  return new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`));
}

export function deadlineLabel(date: string, offset: number) {
  const end = new Date(Date.parse(`${date}T00:00:00Z`) + offset * 60_000).toISOString();
  return `${dateLabel(end.slice(0, 10), { month: "short", day: "numeric" })} · ${end.slice(11, 16)}`;
}
