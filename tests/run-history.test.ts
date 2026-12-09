import assert from "node:assert/strict";
import { test } from "node:test";
import { importQualificationArchive, readRuns, readTraces, saveRun, saveTrace } from "../src/domain/run-history";
import type { Run, RunTrace } from "../src/domain/schema";

test("qualification archives preserve source, revision, and matching run identity without modifying execution outputs", () => {
  const id = crypto.randomUUID();
  const revision = crypto.randomUUID();
  const run: Run = {
    id, mode: "create", startedAt: "2026-12-09T05:00:00.000Z", status: "review", latencyMs: 10_000, attempts: [],
    actions: [],
  };
  const trace: RunTrace = {
    runId: id, eventName: "Qualification case", currency: "INR", source: "fixture",
    baseRevision: null, candidateRevision: revision, entries: [{ type: "validation", revision, checks: [] }],
  };
  const archive = (trace: RunTrace) => JSON.stringify({ observations: [{ result: { run, trace } }] });
  assert.throws(() => importQualificationArchive(archive({ ...trace, runId: crypto.randomUUID() })), /does not match/);
  const [imported] = importQualificationArchive(archive(trace));
  const state = new Map<string, string>();
  const storage = { getItem: (key: string) => state.get(key) ?? null, setItem: (key: string, value: string) => { state.set(key, value); } };
  saveRun(storage, imported.run);
  saveTrace(storage, imported.trace);
  assert.deepEqual(readRuns(storage), [run]);
  assert.deepEqual(readTraces(storage), [{ ...trace, imported: true }]);
});
