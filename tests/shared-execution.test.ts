import assert from "node:assert/strict";
import { test } from "node:test";
import { scheduleDraft } from "../src/domain/schedule";
import { validate } from "../src/domain/validate";
import { sampleContent } from "../src/domain/sample";
import type { Activity, Content, Draft, Task } from "../src/domain/schema";

const NOW = "2026-12-09T00:00:00Z";
const blocks = (plan: Content) => validate(plan).filter((row) => row.severity === "blocker");
const activity = (id: string, kind: Activity["kind"], start: number, end: number, room: string, coversGuests = false): Activity => ({
  id, label: id, kind, start, end, resourceIds: [room], costId: null, after: [], active: true, required: true, coversGuests, people: null,
});
const task = (id: string, linkedIds: string[], deadlineKind: Task["deadlineKind"]): Task => ({
  id, label: id, owner: "Team lead", due: 500, criterion: "Confirm readiness and record the result.", linkedIds, deadlineKind, status: "open",
});
function fixture(): Content {
  const p = structuredClone(sampleContent);
  p.brief.requirements = [];
  p.brief.notes = "Two workshops in separate rooms with one shared execution checkpoint.";
  p.costs = []; p.risks = [];
  p.resources = [{ id: "hall", label: "Hall", exclusive: true, capacity: null }, { id: "annex", label: "Annex", exclusive: true, capacity: null }];
  p.activities = [activity("setup", "setup", 480, 510, "hall"), activity("workshop-a", "program", 540, 600, "hall", true),
    activity("workshop-b", "program", 660, 720, "annex"), activity("teardown", "teardown", 750, 780, "hall")];
  p.tasks = [task("prep-a", ["workshop-a"], "prepare"), task("prep-b", ["workshop-b"], "prepare"),
    task("shared-check", ["workshop-a", "workshop-b"], "execute")];
  return p;
}
function timing(p: Content): NonNullable<Draft["timing"]> {
  return { resources: [], deadlines: p.tasks.map(({ id }) => ({ id, leadMinutes: 0 })) };
}
function pin(p: Content, targetId: string, minute: number) {
  p.brief.requirements.push({ id: `${targetId}-min`, kind: "start-after", targetId, minute },
    { id: `${targetId}-max`, kind: "start-by", targetId, minute });
}
function assertShared(plan: Content, taskId = "shared-check") {
  const checkpoint = plan.tasks.find(({ id }) => id === taskId)!;
  for (const id of checkpoint.linkedIds) {
    const row = plan.activities.find((a) => a.id === id)!;
    assert.ok(row.start <= checkpoint.due && checkpoint.due <= row.end);
  }
}
test("relative execution checkpoint aligns separate rooms without changing durations or mutating input", () => {
  const p = fixture();
  const before = JSON.stringify(p);
  const result = scheduleDraft(p, timing(p), NOW);
  assert.equal(result.failure, undefined);
  assert.deepEqual(blocks(result.content), []);
  assertShared(result.content);
  assert.deepEqual(result.content.activities.map((a) => a.end - a.start), p.activities.map((a) => a.end - a.start));
  assert.equal(JSON.stringify(p), before);
});
test("shared execution moves flexible activity toward a pinned one", () => {
  const p = fixture();
  pin(p, "workshop-a", 540);
  const result = scheduleDraft(p, timing(p), NOW);
  assert.equal(result.failure, undefined);
  assert.deepEqual(blocks(result.content), []);
  assert.equal(result.content.activities.find((a) => a.id === "workshop-a")!.start, 540);
  assertShared(result.content);
});
test("disjoint pinned shared execution windows stay blocked", () => {
  const p = fixture();
  pin(p, "workshop-a", 540);
  pin(p, "workshop-b", 660);
  const result = scheduleDraft(p, timing(p), NOW);
  assert.equal(result.failure?.status, "inconclusive");
  assert.ok(blocks(result.content).some((row) => row.ruleId === "task-execution-window"));
  assert.equal(result.content.activities.find((a) => a.id === "workshop-a")!.start, 540);
  assert.equal(result.content.activities.find((a) => a.id === "workshop-b")!.start, 660);
});
test("shared execution does not override a positive predecessor buffer", () => {
  const p = fixture();
  p.activities.find((a) => a.id === "workshop-b")!.after = [{ id: "workshop-a", buffer: 10 }];
  const result = scheduleDraft(p, timing(p), NOW);
  assert.equal(result.failure?.status, "inconclusive");
});
test("fixed execution deadline semantics remain unchanged", () => {
  const p = fixture();
  p.tasks.find((t) => t.id === "shared-check")!.due = 590;
  const t = timing(p);
  t.deadlines = t.deadlines.filter((row) => row.id !== "shared-check");
  const result = scheduleDraft(p, t, NOW);
  assert.deepEqual(blocks(result.content), []);
  assert.equal(result.content.tasks.find((row) => row.id === "shared-check")!.due, 590);
  assertShared(result.content);
});
test("overlapping shared-task groups propagate constraints through three rooms", () => {
  const p = fixture();
  p.resources.push({ id: "third-room", label: "Third room", exclusive: true, capacity: null });
  p.activities.splice(3, 0, activity("workshop-c", "program", 720, 740, "third-room"));
  p.tasks.push(task("prep-c", ["workshop-c"], "prepare"), task("second-check", ["workshop-b", "workshop-c"], "execute"));
  pin(p, "workshop-a", 540);
  const result = scheduleDraft(p, timing(p), NOW);
  assert.deepEqual(blocks(result.content), []);
  assertShared(result.content);
  assertShared(result.content, "second-check");
});
