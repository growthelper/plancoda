import assert from "node:assert/strict";
import { test } from "node:test";
import { impact } from "../src/domain/graph";
import { lineTotal, minimumBudget, readAmount, reserve, totals } from "../src/domain/money";
import { applyPatch, searchOptions, selectOptions } from "../src/domain/recovery";
import { openSample, replaySample, sampleContent } from "../src/domain/sample";
import { briefSchema, type Content, type EventPlan, type Patch } from "../src/domain/schema";
import { auditMatches, candidateHash, dateLabel, deadlineLabel, readWorkspace, revision, saveReview, STORAGE_KEY } from "../src/domain/state";
import { inputConflicts, validate } from "../src/domain/validate";

const NOW = "2027-05-10T12:00:00.000Z";
const clone = () => structuredClone(sampleContent);
const blockers = (plan: Content) => validate(plan).filter((issue) => issue.severity === "blocker");
const budget = (major: number) => {
  const plan = clone();
  plan.brief.budget = major * 100;
  return plan;
};

test("sample baseline spends ₹90,000, holds ₹10,000, and never adds the paid deposit again", () => {
  const plan = openSample();
  assert.equal(blockers(plan).length, 0);
  assert.equal(plan.audit, null);
  const figures = totals(plan);
  assert.equal(figures.spend, 9_000_000);
  assert.equal(figures.reserve, 1_000_000);
  assert.equal(figures.headroom, 0);
  assert.equal(figures.unknown, false);
});

test("₹85,000 enumerates all eight combinations and coordinates schedule, budget and checklist", () => {
  const original = openSample();
  const { search, plan } = replaySample(original, 8_500_000, NOW);
  assert.equal(search.status, "candidate");
  assert.equal(search.explored, 8);
  assert.equal(search.combinations, 8);
  assert.ok(plan);
  assert.equal(plan.source, "replay");
  assert.deepEqual(plan.runs, []);
  assert.equal(plan.audit, null);
  assert.equal(blockers(plan).length, 0);
  assert.equal(totals(plan).spend, 7_500_000);
  assert.equal(totals(plan).reserve, 850_000);
  assert.equal(totals(plan).headroom, 150_000);
  assert.equal(plan.brief.guests, 180);
  assert.equal(plan.costs.find((cost) => cost.id === "printing")?.selection, "program-print");
  assert.equal(plan.costs.find((cost) => cost.id === "decor")?.selection, null);
  assert.equal(plan.costs.find((cost) => cost.id === "catering")?.selection, "essential-menu");
  assert.equal(plan.activities.find((activity) => activity.id === "decor-install")?.active, false);
  assert.equal(plan.activities.find((activity) => activity.id === "lunch")?.start, 750);
  assert.equal(plan.tasks.find((task) => task.id === "decor-request")?.status, "superseded");
  const task = plan.tasks.find((task) => task.id === "catering-confirmation");
  assert.equal(task?.owner, "Food & beverage lead");
  assert.equal(task?.due, -2220);
  for (const id of ["venue", "av", "staffing", "transport"]) {
    assert.deepEqual(original.costs.find((cost) => cost.id === id), plan.costs.find((cost) => cost.id === id));
  }
});

test("₹70,000 reports a ₹72,000 entered floor, ₹9,000 gap and ₹80,000 total minimum", () => {
  const result = searchOptions(budget(70_000), NOW);
  assert.equal(result.status, "known-floor");
  assert.equal(result.floor, 7_200_000);
  assert.equal(result.allowance, 6_300_000);
  assert.equal(result.gap, 900_000);
  assert.equal(result.minimumBudget, 8_000_000);
});

test("precision, reserve ceiling, and smallest supported inclusive budget are exact", () => {
  assert.equal(readAmount("0.01"), 1);
  assert.equal(readAmount("325.90"), 32590);
  assert.equal(readAmount("1.325"), null);
  assert.equal(readAmount("1e6"), null);
  assert.equal(reserve(101, 1000), 11);
  for (const rate of [0, 179, 1000, 3333, 9999]) {
    const exact = minimumBudget(991, rate);
    assert.ok(exact !== null);
    assert.ok(exact - reserve(exact, rate) >= 991);
    assert.ok(exact - 1 - reserve(exact - 1, rate) < 991);
  }
  assert.equal(lineTotal({ ...sampleContent.costs[0].options[0], quantity: 100_000, allInUnitPrice: 1_000_000_000_000 }), null);
});

test("patches cannot invent discounts, change locked fields, or cancel after the change cutoff", () => {
  const plan = openSample();
  assert.throws(() => selectOptions(plan, { catering: "fabricated-discount" }, NOW), /Unsupported option/);
  assert.throws(() => selectOptions(plan, { venue: null }, NOW), /Protected commitment/);
  assert.throws(() => selectOptions(plan, { decor: null }, "2027-05-19T12:00:00.000Z"), /Protected commitment/);
  const patch: Patch = {
    baseRevision: plan.revision, addressedIssueIds: [], operations: [{
      op: "put-activity", activity: { ...plan.activities.find((row) => row.id === "keynote")!, start: 657 }, reason: "Move keynote",
    }],
  };
  assert.throws(() => applyPatch(plan, plan.revision, patch, NOW), /protected commitment/);
  assert.throws(() => applyPatch(plan, crypto.randomUUID(), patch, NOW), /stale revision/);
});

test("graph checks catch cycles, overlaps, invalid active predecessors, and unsafe task deadlines", () => {
  const plan = clone();
  const lunch = plan.activities.find((row) => row.id === "lunch")!;
  lunch.start = 690;
  lunch.after.push({ id: "workshops", buffer: 5 });
  const decor = plan.activities.find((row) => row.id === "decor-install")!;
  decor.active = false;
  lunch.after.push({ id: decor.id, buffer: 0 });
  const failures = new Set(blockers(plan).map((row) => row.ruleId));
  for (const rule of ["dependency-cycle", "resource-overlap", "inactive-predecessor", "task-deadline", "task-link"]) assert.ok(failures.has(rule), rule);
  assert.ok(impact(plan, ["catering"]).includes("venue-reset"));
});

test("unknown capacity requires confirmation while a sourced limit keeps its counting scope", () => {
  const plan = clone();
  plan.resources[0].capacity = null;
  assert.equal(blockers(plan).length, 0);
  assert.ok(validate(plan).some((row) => row.ruleId === "unverified-capacity"));
  plan.resources[0].capacity = { count: 170, scope: "guests-only", evidenceId: "sample-venue-limit" };
  assert.ok(blockers(plan).some((row) => row.ruleId === "capacity-limit"));
  plan.resources[0].capacity = { count: 200, scope: "all-persons", evidenceId: "sample-venue-limit" };
  assert.ok(validate(plan).some((row) => row.ruleId === "unverified-occupancy"));
  plan.activities.find((row) => row.id === "lunch")!.people = 201;
  assert.ok(blockers(plan).some((row) => row.ruleId === "capacity-limit"));
});

test("arbitrary names, options and dependencies use the same bounded search", () => {
  const plan = budget(85_000);
  plan.brief.type = "Robotics scrimmage";
  const catering = plan.costs.find((row) => row.id === "catering")!;
  catering.label = "Pit lunch";
  const lunch = plan.activities.find((row) => row.id === "lunch")!;
  lunch.label = "Pit lunch service";
  plan.brief.requirements = plan.brief.requirements.filter((row) => row.kind === "guest-coverage");
  catering.options[1].timing.push({ activityId: lunch.id, start: 760, end: 810 });
  const result = searchOptions(plan, NOW);
  assert.equal(result.status, "candidate");
  if (result.status !== "candidate") return;
  const repaired = selectOptions(plan, result.choices, NOW);
  assert.equal(repaired.activities.find((row) => row.id === lunch.id)?.start, 760);
  catering.options[1].guestsCovered = 170;
  assert.equal(searchOptions(plan, NOW).status, "known-floor");
});

test("unknown fees, structural impossibility and contradiction have distinct results", () => {
  const plan = budget(85_000);
  plan.costs.find((row) => row.id === "catering")!.options[1].additionalFees = null;
  assert.equal(searchOptions(plan, NOW).status, "unknown");
  const broken = budget(85_000);
  broken.activities.find((row) => row.id === "keynote")!.start = 590;
  assert.equal(searchOptions(broken, NOW).status, "no-solution");
  broken.brief.requirements.push({ id: "late-lunch", kind: "start-after", targetId: "lunch", minute: 900 });
  assert.match(inputConflicts(broken.brief)[0], /conflict/);
});

test("civil dates round trip unchanged across timezones and deadlines use local event offsets", () => {
  const json = JSON.stringify({ ...sampleContent.brief, date: "2028-02-29", timezone: "Pacific/Auckland" });
  const brief = briefSchema.parse(JSON.parse(json));
  assert.equal(brief.date, "2028-02-29");
  assert.match(dateLabel(brief.date), /February 29, 2028/);
  assert.equal(deadlineLabel(brief.date, -60), "Feb 28 · 23:00");
  assert.equal(briefSchema.safeParse({ ...brief, date: "2027-02-29" }).success, false);
});

function memoryStorage() {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value) };
}
async function addAudit(plan: EventPlan) {
  plan.audit = { revision: plan.revision, hash: await candidateHash(plan), result: { verdict: "pass", issues: [], unresolvedAssumptions: [] } };
  return plan;
}

test("audit hashes tie the exact revision, substantive edits invalidate, and stale or duplicate Apply cannot write", async () => {
  const storage = memoryStorage();
  const sample = openSample();
  await saveReview(storage, sample, null, "sample");
  const candidate = await addAudit(revision(sample, sample, "live"));
  assert.ok(await auditMatches(candidate));
  const edited = { ...candidate, brief: { ...candidate.brief, notes: "Changed scope" } };
  await assert.rejects(saveReview(storage, edited, sample.revision, "revision"), /audit does not apply/);
  const older = await addAudit(revision(sample, sample, "live"));
  await saveReview(storage, candidate, sample.revision, "revision");
  await assert.rejects(saveReview(storage, candidate, sample.revision, "revision"), /saved plan changed/);
  await assert.rejects(saveReview(storage, older, sample.revision, "revision"), /saved plan changed/);
  const changed = revision(candidate, candidate, "edited");
  assert.equal(changed.audit, null);
  await saveReview(storage, changed, candidate.revision, "inputs");
  assert.equal(readWorkspace(storage).current, changed.revision);
  assert.ok(storage.getItem(STORAGE_KEY));
});

test("a valid audit cannot override deterministic failures", async () => {
  const bad = budget(1);
  const candidate = await addAudit(revision(bad, null, "live"));
  assert.ok(await auditMatches(candidate));
  await assert.rejects(saveReview(memoryStorage(), candidate, null, "new"), /deterministic blockers/);
});

test("the counting scope and selected option follow-up are checked independently", () => {
  const base = budget(85_000);
  const recovered = selectOptions(base, { catering: "essential-menu", decor: null }, NOW);
  const workshop = recovered.activities.find((row) => row.id === "workshops")!;
  workshop.coversGuests = false;
  workshop.people = 220;
  assert.ok(!blockers(recovered).some((row) => row.ruleId === "capacity-limit"));
  assert.ok(validate(recovered).some((row) => row.ruleId === "unverified-occupancy" && row.entityIds.includes(workshop.id)));
  recovered.tasks.find((row) => row.id === "catering-confirmation")!.due += 30;
  assert.ok(blockers(recovered).some((row) => row.ruleId === "catalog-followup"));
});

test("large catalogs are bounded and their search cap does not imply infeasibility", () => {
  const plan = clone();
  for (let index = 0; index < 16; index += 1) {
    const id = `optional-${index}`;
    plan.costs.push({
      id, label: id, optional: true, paid: 0, commitment: "uncommitted", selection: null, changeBy: null,
      options: [{ ...plan.costs[0].options[0], id: `choice-${index}`, allInUnitPrice: 0 }],
    });
  }
  const result = searchOptions(plan, NOW);
  assert.equal(result.status, "unknown");
  assert.ok(result.combinations > 16_384);
  for (const cost of plan.costs.filter(({ id }) => id.startsWith("optional-"))) cost.options[0].allInUnitPrice = 10_000_001;
  const pruned = searchOptions(plan, NOW);
  assert.equal(pruned.status, "candidate");
  assert.equal(pruned.explored, result.combinations);
  assert.ok(pruned.validated <= 8);
});

test("a risk can link a real mitigation task while an invented task reference stays blocked", () => {
  const plan = clone();
  const target = plan.tasks[0];
  const risk = {
    id: "mitigation-reference", label: "Organizer follow-up remains open", response: "Use the associated task as the mitigation plan.",
    owner: "Venue lead", linkedIds: [target.id],
  };
  plan.risks.push(risk);
  assert.ok(!blockers(plan).some((issue) => issue.ruleId === "risk-link" && issue.entityIds.includes(risk.id)));
  risk.linkedIds = ["invented-task"];
  assert.ok(blockers(plan).some((issue) => issue.ruleId === "risk-link" && issue.entityIds.includes(risk.id)));
});

test("maximum supported budgets keep exact contingency and affordability at adverse reserve rates", () => {
  for (const gross of [999_999_999_997, 999_999_999_999, 1_000_000_000_000]) {
    for (const bps of [0, 9010, 9250, 9333, 9900, 9999]) {
      const expected = Number((BigInt(gross) * BigInt(bps) + 9999n) / 10_000n);
      const held = reserve(gross, bps);
      assert.equal(held, expected);
      const minimum = minimumBudget(gross - held, bps);
      assert.ok(minimum !== null && minimum <= gross);
      assert.ok(minimum - reserve(minimum, bps) >= gross - held);
      assert.ok(minimum === 0 || minimum - 1 - reserve(minimum - 1, bps) < gross - held);
    }
  }
});

test("an expired change window remains locked across equivalent ISO timestamp spellings", () => {
  const plan = clone();
  const optional = plan.costs.find((item) => item.id === "decor")!;
  optional.changeBy = "2027-05-10T12:00:00Z";
  assert.throws(() => selectOptions(plan, { decor: null }, "2027-05-10T12:00:00.000Z"), /Protected commitment/);
  assert.doesNotThrow(() => selectOptions(plan, { decor: null }, "2027-05-10T11:59:59.999Z"));
});
