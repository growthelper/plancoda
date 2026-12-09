import { z } from "zod";
import { runSchema, runTraceSchema, type Run, type RunTrace } from "./schema";

export const RUN_KEY = "eventiq.runs.v1";
export const TRACE_KEY = "eventiq.traces.v1";
const MAX_TRACE_RECORDS = 12;
const MAX_TRACE_CHARS = 700_000;

type LocalRead = Pick<Storage, "getItem">;
type LocalWrite = Pick<Storage, "getItem" | "setItem">;

export function readRuns(storage: LocalRead) {
  const records = JSON.parse(storage.getItem(RUN_KEY) ?? "[]");
  if (!Array.isArray(records)) return [];
  return records.flatMap((entry) => {
    const run = runSchema.safeParse(entry);
    return run.success ? [run.data] : [];
  }).slice(0, 20);
}

export function readTraces(storage: LocalRead) {
  const stored = storage.getItem(TRACE_KEY);
  if (!stored || stored.length > MAX_TRACE_CHARS) return [];
  const records = JSON.parse(stored);
  if (!Array.isArray(records)) return [];
  return records.flatMap((entry) => {
    const trace = runTraceSchema.safeParse(entry);
    return trace.success ? [trace.data] : [];
  }).slice(0, MAX_TRACE_RECORDS);
}

export function saveRun(storage: LocalWrite, run: Run) {
  const next = [run, ...readRuns(storage).filter((entry) => entry.id !== run.id)].slice(0, 20);
  storage.setItem(RUN_KEY, JSON.stringify(next));
  return next;
}

export function saveTrace(storage: LocalWrite, trace: RunTrace) {
  const next = [runTraceSchema.parse(trace), ...readTraces(storage).filter((entry) => entry.runId !== trace.runId)].slice(0, MAX_TRACE_RECORDS);
  while (next.length > 1 && JSON.stringify(next).length > MAX_TRACE_CHARS) next.pop();
  const serialized = JSON.stringify(next);
  if (serialized.length > MAX_TRACE_CHARS) throw new Error("This trace exceeds the device archive limit.");
  storage.setItem(TRACE_KEY, serialized);
  return next;
}

const qualificationArchive = z.object({
  observations: z.array(z.object({
    result: z.object({ run: runSchema, trace: runTraceSchema }),
  })).min(1).max(12),
});

export function importQualificationArchive(contents: string) {
  const report = qualificationArchive.parse(JSON.parse(contents));
  return report.observations.map(({ result }) => {
    if (result.run.id !== result.trace.runId) throw new Error("A run does not match its execution trace.");
    return { run: result.run, trace: { ...result.trace, imported: true as const } };
  });
}
