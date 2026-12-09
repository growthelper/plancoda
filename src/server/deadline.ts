export const DEFAULT_PLAN_DEADLINE_MS = 165_000;
export const MAX_PLAN_DEADLINE_MS = 170_000;

export function planDeadline(value: string | undefined) {
  if (value === undefined || value === "") return DEFAULT_PLAN_DEADLINE_MS;
  const milliseconds = Number(value);
  return Number.isInteger(milliseconds) && milliseconds >= 5_000 && milliseconds <= MAX_PLAN_DEADLINE_MS ? milliseconds : DEFAULT_PLAN_DEADLINE_MS;
}
