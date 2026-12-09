import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { applyFieldCorrection, correctionPacket, createFieldCorrection } from "../src/server/field-correction";

const preparation = z.strictObject({ owner: z.string(), deadlineKind: z.literal("prepare"), leadMinutes: z.number().int().min(0).max(525_600).optional() });
const execution = z.strictObject({ owner: z.string(), deadlineKind: z.literal("execute") });
const completion = z.strictObject({ owner: z.string(), deadlineKind: z.literal("complete") });
const task = z.discriminatedUnion("deadlineKind", [preparation, execution, completion]);
const lead = ["deadlineKind", "leadMinutes"];
const taskIssue = { path: ["tasks", 0], code: "deadline-fields", message: "Choose a compatible deadline and lead time.", repairFields: lead };
const schemas = {
  draft: z.toJSONSchema(z.strictObject({ tasks: z.array(task) })),
  correction: z.toJSONSchema(z.strictObject({
    changes: z.array(z.discriminatedUnion("op", [
      z.strictObject({ op: z.literal("update-task"), target: z.string(), change: z.union([task, z.strictObject({ owner: z.string() })]) }),
      z.strictObject({ op: z.literal("update-activity"), target: z.string(), change: z.strictObject({ duration: z.number() }) }),
    ])),
  })),
};

test("a deadline replacement switches the compatible fields together while preserving correct task data", () => {
  const response = { tasks: [{ owner: "Operations", deadlineKind: "execute", leadMinutes: 50 }] };
  const correction = createFieldCorrection(response, [taskIssue], schemas.draft);
  assert.ok(correction);
  const packet = correctionPacket(correction, schemas.draft);
  assert.deepEqual(packet.targets[0].repairFields, lead);
  const projected = packet.targets[0].schema.anyOf as { properties: object }[];
  assert.deepEqual(projected.map(({ properties }) => Object.keys(properties)), [lead, ["deadlineKind"], ["deadlineKind"]]);
  const keepExecution = applyFieldCorrection(correction, packet.targets, { replacement1: { deadlineKind: "execute" } });
  assert.deepEqual(keepExecution, { tasks: [{ owner: "Operations", deadlineKind: "execute" }] });
  assert.ok(task.safeParse(keepExecution.tasks[0]).success);
  const switchToPreparation = applyFieldCorrection(correction, packet.targets, { replacement1: { deadlineKind: "prepare", leadMinutes: 50 } });
  assert.deepEqual(switchToPreparation, { tasks: [{ deadlineKind: "prepare", leadMinutes: 50, owner: "Operations" }] });
  assert.deepEqual(response.tasks[0], { owner: "Operations", deadlineKind: "execute", leadMinutes: 50 });
  assert.throws(() => applyFieldCorrection(correction, packet.targets, { replacement1: { owner: "Reassigned", deadlineKind: "execute" } }));
  assert.throws(() => applyFieldCorrection(correction, packet.targets, { replacement1: { deadlineKind: "execute", leadMinutes: 50 } }));
});

test("nested deadline repair preserves a separate field correction on the same row", () => {
  const response = { changes: [{ op: "update-task", target: "handover", change: { owner: 42, deadlineKind: "complete", leadMinutes: 20 } }] };
  const path = ["changes", 0, "change"];
  const issues = [{ ...taskIssue, path }, { path: [...path, "owner"], code: "invalid_type", message: "Name an owner." }];
  const correction = createFieldCorrection(response, issues, schemas.correction);
  assert.ok(correction);
  const packet = correctionPacket(correction, schemas.correction);
  assert.throws(() => applyFieldCorrection(correction, packet.targets, { replacement1: { field1: {}, field2: "Venue staff" } }));
  const updated = applyFieldCorrection(correction, packet.targets, { replacement1: {
    field1: { deadlineKind: "complete" }, field2: "Venue staff",
  } });
  assert.deepEqual(updated, { changes: [{ op: "update-task", target: "handover", change: { owner: "Venue staff", deadlineKind: "complete" } }] });
});

test("a previously supplied optional field can be cleared when the group is not a union", () => {
  const schema = z.toJSONSchema(z.strictObject({
    activities: z.array(z.strictObject({ label: z.string(), durationRange: z.strictObject({ min: z.number(), max: z.number() }).optional() })),
  }));
  const response = { activities: [{ label: "Sourced workshop", durationRange: { min: 40, max: 60 } }] };
  const correction = createFieldCorrection(response, [{
    path: ["activities", 0], code: "duration-pinned", message: "Keep the fixed interval.", repairFields: ["durationRange"],
  }], schema);
  assert.ok(correction);
  assert.deepEqual(applyFieldCorrection(correction, correctionPacket(correction, schema).targets, { replacement1: {} }),
    { activities: [{ label: "Sourced workshop" }] });
});

test("a lead time alone cannot be repaired under an execution-only schema branch", () => {
  const badLeaf = { path: ["tasks", 0, "leadMinutes"], code: "deadline-fields", message: "Correct the lead time." };
  const response = { tasks: [{ owner: "Operations", deadlineKind: "execute", leadMinutes: 50 }] };
  assert.equal(createFieldCorrection(response, [badLeaf], schemas.draft), undefined);
  const preparationResponse = { tasks: [{ owner: "Operations", deadlineKind: "prepare", leadMinutes: -1 }] };
  const correction = createFieldCorrection(preparationResponse, [badLeaf], schemas.draft);
  assert.ok(correction);
  assert.equal(correctionPacket(correction, schemas.draft).targets[0].schema.minimum, 0);
});
