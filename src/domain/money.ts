import { MAX_MONEY, type Content, type Cost, type Option } from "./schema";

export function protectedCost(cost: Cost, now: string) {
  return cost.commitment !== "uncommitted" || cost.paid > 0 || (cost.changeBy !== null && Date.parse(now) >= Date.parse(cost.changeBy));
}

export function lineTotal(option: Option) {
  const total = option.quantity * option.allInUnitPrice + (option.additionalFees ?? 0);
  return Number.isSafeInteger(total) && total >= 0 && total <= MAX_MONEY ? total : null;
}

export function reserve(budget: number, basisPoints: number) {
  return Number((BigInt(budget) * BigInt(basisPoints) + 9999n) / 10000n);
}

export function minimumBudget(spend: number, basisPoints: number) {
  const budget = (BigInt(spend) * 10000n + BigInt(9999 - basisPoints)) / BigInt(10000 - basisPoints);
  return budget <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(budget) : null;
}

export function selectedOption(cost: Content["costs"][number]) {
  return cost.options.find((option) => option.id === cost.selection);
}

export function totals(plan: Pick<Content, "brief" | "costs">) {
  const lines = plan.costs.flatMap((cost) => {
    const option = selectedOption(cost);
    return option ? [{ cost, option, total: lineTotal(option) }] : [];
  });
  const spend = lines.reduce((sum, row) => sum + (row.total ?? 0), 0);
  const held = reserve(plan.brief.budget, plan.brief.reserveBps);
  return {
    lines, spend, reserve: held, allowance: plan.brief.budget - held,
    headroom: plan.brief.budget - spend - held,
    unknown: lines.some((row) => row.option.additionalFees === null || row.total === null),
  };
}

export function formatMoney(minor: number, currency: string) {
  return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-US", {
    style: "currency", currency, minimumFractionDigits: minor % 100 === 0 ? 0 : 2,
  }).format(minor / 100);
}

export function readAmount(value: string) {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value.trim())) return null;
  const [units, fraction = ""] = value.trim().split(".");
  const minor = Number(units) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(minor) && minor <= MAX_MONEY ? minor : null;
}
