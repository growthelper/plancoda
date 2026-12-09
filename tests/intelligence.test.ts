import assert from "node:assert/strict";
import { test } from "node:test";
import { impactWalk } from "../src/domain/graph";
import { totals } from "../src/domain/money";
import { applyPatch, applyRecoverySelections, changeEventInputs, searchOptions, selectOptions } from "../src/domain/recovery";
import { analyseSchedule } from "../src/domain/schedule";
import { simulateDisruption } from "../src/domain/simulation";
import { runTraceSchema, type Activity, type Content, type Cost, type Option, type RunRequest, type WorkOrder } from "../src/domain/schema";
import { auditMatches, revision, saveReview, STORAGE_KEY } from "../src/domain/state";
import { validate } from "../src/domain/validate";
import { orchestrate } from "../src/server/orchestrate";
import { parseOutput, type AgentClient } from "../src/server/provider";

const NOW = "2026-12-09T07:00:00.000Z";
const blockers = (plan: Content) => validate(plan).filter((issue) => issue.severity === "blocker");

function makerShowcase(): Content {
  const price = (id: string, cents: number, guestsCovered: number | null = null, timing: Option["timing"] = []): Option => ({
    id, label: id, quantity: 1, allInUnitPrice: cents, additionalFees: 0, guestsCovered, timing,
    evidenceId: "organizer-catalog", followup: null,
  });
  const cost = (id: string, options: Option[], optional = false, locked = false): Cost => ({
    id, label: id, options, optional, commitment: locked ? "locked" : "uncommitted", selection: options[0].id,
    paid: locked ? 5000 : 0, changeBy: null,
  });
  const activity = (id: string, start: number, end: number, overrides: Partial<Activity> = {}): Activity => ({
    id, label: id, start, end, resourceIds: ["main-floor"], after: [], coversGuests: false, people: null,
    active: true, kind: "program", costId: null, required: true, ...overrides,
  });
  const activities = [
    activity("load-in", 540, 570, { kind: "setup", costId: "room-hire" }),
    activity("opening-demo", 600, 630, { costId: "room-hire", coversGuests: true, people: 46, after: [{ id: "load-in", buffer: 15 }] }),
    activity("serving", 650, 690, { costId: "refreshments", coversGuests: true, people: 44, after: [{ id: "opening-demo", buffer: 10 }] }),
    activity("hands-on", 700, 740, { resourceIds: ["workroom"], after: [{ id: "serving", buffer: 10 }] }),
    activity("craft-table", 740, 765, { resourceIds: ["workroom"], costId: "craft-supplies", required: false }),
    activity("pack-out", 800, 830, { kind: "teardown", costId: "room-hire", after: [{ id: "hands-on", buffer: 15 }] }),
  ];
  return {
    brief: {
      type: "Community pottery showcase", date: "2027-01-18", timezone: "Europe/Dublin", notes: "Full-group opening and refreshments. Local guild brings tools.",
      guests: 40, budget: 80_000, currency: "EUR", reserveBps: 1000, accessStart: 530, accessEnd: 850,
      requirements: [
        { id: "demo-earliest", kind: "start-after", targetId: "opening-demo", minute: 600 },
        { id: "demo-latest", kind: "start-by", targetId: "opening-demo", minute: 600 },
      ],
    },
    evidence: [{ id: "organizer-catalog", kind: "entered", source: "Council room and supplier sheet", detail: "Entered prices, venue limits and allowed serving times." }],
    resources: [
      { id: "main-floor", label: "Main floor", exclusive: true, capacity: { count: 65, scope: "all-persons", evidenceId: "organizer-catalog" } },
      { id: "workroom", label: "Workshop room", exclusive: true, capacity: null },
    ],
    costs: [
      cost("room-hire", [price("reserved-room", 30_000)], false, true),
      cost("refreshments", [
        price("standard-serving", 20_000, 40),
        price("expanded-buffet", 32_000, 55, [{ activityId: "serving", start: 660, end: 705 }]),
        price("expanded-boxes", 36_000, 60, [{ activityId: "serving", start: 650, end: 690 }]),
      ]),
      cost("craft-supplies", [price("demonstration-supplies", 10_000)], true),
      cost("print-signs", [price("full-color-signs", 8000)], true),
    ],
    assumptions: [], risks: [], activities,
    tasks: ["opening-demo", "serving", "hands-on", "craft-table"].map((id) => ({
      id: `prep-${id}`, label: `Prepare ${id}`, owner: "Showcase coordinator", due: 560, status: "open", linkedIds: [id],
      criterion: "Record supply and staffing confirmation before opening.",
    })),
  };
}

test("disruption previews honor locks, expose strategy alternatives and leave the original plan untouched", () => {
  const source = makerShowcase();
  const original = JSON.stringify(source);
  const delay = simulateDisruption(source, { kind: "activity-delay", activityId: "serving", minutes: 15 }, NOW);
  assert.equal(delay.status, "feasible");
  assert.ok(delay.moves.some((move) => move.id === "hands-on" && move.start === 715));
  assert.ok(delay.affectedIds.includes("pack-out"));
  assert.equal(simulateDisruption(source, { kind: "activity-delay", activityId: "opening-demo", minutes: 15 }, NOW).status, "blocked");
  assert.equal(simulateDisruption(source, { kind: "resource-unavailable", resourceId: "missing-resource" }, NOW).status, "unknown");
  const loss = simulateDisruption(source, { kind: "resource-unavailable", resourceId: "workroom" }, NOW);
  assert.equal(loss.status, "blocked");
  assert.ok(loss.affectedIds.includes("hands-on"));
  const guests = simulateDisruption(source, { kind: "guest-count", guests: 55 }, NOW);
  assert.equal(guests.status, "feasible");
  assert.equal(guests.alternatives.length, 2);
  assert.equal(JSON.stringify(source), original);
});

test("a downstream setup activity is not mistaken for the venue opening anchor", () => {
  const source = makerShowcase();
  source.activities.push({
    ...source.activities[0], id: "intermission-prep", label: "Prepare a later workshop", start: 530, end: 545,
    costId: null, after: [{ id: "opening-demo", buffer: 0 }],
  });
  const schedule = analyseSchedule(source, NOW);
  assert.equal(schedule.status, "ready");
  if (schedule.status === "ready") {
    assert.ok(schedule.moves.some((move) => move.id === "intermission-prep" && move.start >= 630));
  }
});

test("the scheduler reorders shared equipment around a protected start and reports the driving chain", () => {
  const plan = makerShowcase();
  plan.activities.push({
    id: "pottery-demo-prep", label: "Prepare the kiln demonstration", kind: "setup", resourceIds: ["main-floor"],
    start: 580, end: 640, after: [{ id: "load-in", buffer: 10 }], costId: null, required: false, active: true, coversGuests: false, people: null,
  });
  plan.activities.find(({ id }) => id === "serving")!.start = 708;
  plan.activities.find(({ id }) => id === "serving")!.end = 738;
  const solution = analyseSchedule(plan, NOW);
  assert.equal(solution.status, "ready");
  if (solution.status !== "ready") return;
  assert.ok(solution.ordersExamined > 1);
  assert.deepEqual(solution.slots.find(({ id }) => id === "opening-demo"), { id: "opening-demo", earliest: 600, latest: 600, slack: 0 });
  assert.ok(solution.resourceOrder.some(({ from, to }) => from === "opening-demo" && to === "pottery-demo-prep"));
  assert.ok(solution.criticalPath.includes("pack-out"));
  const byId = new Map(solution.moves.map((row) => [row.id, row]));
  plan.activities = plan.activities.map((row) => ({ ...row, ...byId.get(row.id) }));
  assert.deepEqual(blockers(plan), []);
});

test("a guest increase evaluates distinct budget strategies and solves downstream resource timing", () => {
  const original = makerShowcase();
  assert.deepEqual(blockers(original), []);
  const changed = changeEventInputs(original, 80_000, 55);
  const preferred = searchOptions(changed, NOW, { previousGuests: 40 });
  assert.equal(preferred.status, "candidate");
  if (preferred.status !== "candidate") return;
  assert.equal(preferred.candidates.length, 2);
  assert.equal(preferred.choices.refreshments, "expanded-buffet");
  assert.equal(preferred.choices["craft-supplies"], "demonstration-supplies");
  assert.equal(preferred.headroom, 0);
  assert.ok(preferred.explored > preferred.validated);
  assert.ok(preferred.scheduleMoves.some(({ id, start }) => id === "hands-on" && start === 715));
  const efficient = searchOptions(changed, NOW, { previousGuests: 40, strategy: "maximize-headroom" });
  assert.equal(efficient.status, "candidate");
  if (efficient.status !== "candidate") return;
  assert.equal(efficient.headroom, 10_000);
  assert.deepEqual(efficient.cancelledActivities, ["craft-table"]);
  const repaired = applyRecoverySelections(changed, preferred, NOW);
  assert.equal(repaired.brief.guests, 55);
  assert.equal(repaired.activities.find(({ id }) => id === "opening-demo")?.people, 61);
  assert.equal(repaired.activities.find(({ id }) => id === "hands-on")?.start, 715);
  assert.equal(repaired.activities.find(({ id }) => id === "craft-table")?.start, 755);
  assert.ok(repaired.tasks.some(({ id, label, status }) => id.startsWith("attendee-recheck-") && label.includes("55 guests") && status === "open"));
  assert.deepEqual(blockers(repaired), []);
  assert.equal(original.brief.guests, 40);
  const impact = impactWalk(repaired, ["refreshments"], analyseSchedule(repaired, NOW).status === "ready" ? [{ from: "hands-on", to: "craft-table" }] : []);
  assert.ok(impact.some((row) => row.id === "prep-hands-on" && row.from === "hands-on" && row.cause === "preparation"));
  assert.ok(impact.some((row) => row.id === "craft-table" && row.cause === "resource sequence"));
});

test("adversarial increases distinguish a locked quote, an impossible budget, missing occupancy, and a sourced capacity limit", () => {
  const original = makerShowcase();
  const increase = (budget: number, guests: number, plan = original) =>
    searchOptions(changeEventInputs(plan, budget, guests), NOW, { previousGuests: plan.brief.guests });
  const underfunded = increase(60_000, 55);
  assert.equal(underfunded.status, "known-floor");
  assert.equal(underfunded.floor, 62_000);
  const locked = structuredClone(original);
  locked.costs[1].commitment = "confirmed";
  const insufficient = increase(140_000, 55, locked);
  assert.equal(insufficient.status, "no-solution");
  assert.ok("affectedIds" in insufficient && insufficient.affectedIds?.includes("refreshments"));
  const unknown = structuredClone(original);
  unknown.activities.find(({ id }) => id === "opening-demo")!.people = null;
  assert.equal(increase(140_000, 55, unknown).status, "unknown");
  const limited = structuredClone(original);
  limited.resources[0].capacity!.count = 58;
  assert.equal(increase(140_000, 55, limited).status, "no-solution");
  const contradictory = structuredClone(original);
  contradictory.brief.requirements.push({ id: "must-be-later", kind: "start-after", targetId: "opening-demo", minute: 610 });
  assert.equal(analyseSchedule(contradictory, NOW).status, "inconclusive");
  original.activities[0].after.push({ id: "opening-demo", buffer: 0 });
  assert.match((analyseSchedule(original, NOW) as { reason: string }).reason, /cycle/);
});

test("a selected strategy is rechecked before model use, receives tools in the workflow, and needs a final exact audit", async () => {
  const original = revision(makerShowcase(), null, "edited");
  const draft = changeEventInputs(original, 80_000, 55);
  const preview = searchOptions(draft, NOW, { previousGuests: 40, strategy: "preserve-program" });
  assert.equal(preview.status, "candidate");
  if (preview.status !== "candidate") return;
  const calls: string[] = [];
  let rejectFirstRepair = false;
  const order: WorkOrder = {
    objective: "Expand refreshments and preserve the pottery demonstration", priorities: ["Keep the council venue"],
    immutableConstraints: ["Keep the timed opening"], affectedIds: ["refreshments", "hands-on"],
    packages: [
      { area: "schedule", assignment: "Recheck transition from serving to hands-on" },
      { area: "budget", assignment: "Use the entered expanded buffet tier" },
      { area: "checklist", assignment: "Verify preparation for 55 attendees" },
    ], acceptanceChecks: ["Protect the room reservation", "Keep the 10:00 demo", "Document revised attendance"],
  };
  const client: AgentClient = {
    model: "fixture-intelligence", source: "fixture",
    async invoke(stage, payload, _signal) {
      calls.push(stage);
      const input = payload as {
        baseRevision: string; requiredSelections?: { id: string; optionId: string | null }[];
        rejectedPatchChecks?: { ruleId: string; entityIds: string[] }[];
        planningTools?: { schedule: { status: string }; impact: { total: number } };
        event: Content;
      };
      assert.ok(input.planningTools && input.planningTools.impact.total > 0);
      if (stage === "devil" && calls.length > 2) {
        assert.equal(input.event.activities.find(({ id }) => id === "hands-on")?.start, 715);
        assert.deepEqual(blockers(input.event), []);
      }
      const operations: unknown[] = input.requiredSelections?.map((row) => ({ op: "select", ...row, reason: "Use the evaluated organizer option." })) ?? [];
      if (stage === "repair" && rejectFirstRepair) {
        if (calls.length === 3) {
          operations.push({ op: "put-task", reason: "Add a preparation check.", task: {
            id: "late-check", label: "Check pottery stations", owner: "Activity lead", due: 750, status: "open",
            linkedIds: ["hands-on"], criterion: "Confirm supplies at every station.",
          } });
        } else {
          assert.ok(input.rejectedPatchChecks?.some((item) => item.ruleId === "task-deadline" && item.entityIds.includes("late-check")));
        }
      }
      const reply = stage === "mastermind" ? order : stage === "repair" ? {
        baseRevision: input.baseRevision, addressedIssueIds: [], operations,
      } : { verdict: calls.length === 2 ? "revise" : "pass", issues: [], unresolvedAssumptions: [] };
      return { output: parseOutput(stage, reply), usage: { model: "fixture-intelligence", responseId: null, inputTokens: null, outputTokens: null, thinkingTokens: null } };
    },
  };
  const request: RunRequest = { mode: "recover", budget: 80_000, guests: 55, plan: original, strategy: "preserve-program", expectedOptionSet: preview.optionSet };
  const run = (candidate: RunRequest) => orchestrate({ request: candidate, client, now: () => NOW, signal: new AbortController().signal });
  const stale = await run({ ...request, expectedOptionSet: "expired-choice" });
  assert.equal(stale.status, "needs-attention");
  assert.deepEqual(calls, []);
  const result = await run(request);
  assert.deepEqual(calls, ["mastermind", "devil", "repair", "devil"]);
  assert.ok(result.plan && await auditMatches(result.plan));
  assert.equal(result.trace.source, "fixture");
  assert.equal(result.trace.entries.filter((entry) => entry.type === "tools").length, 2);
  assert.ok(result.trace.entries.some((entry) => entry.type === "recovery-search" && entry.alternatives.length === 2 && entry.selected === "preserve-program"));
  assert.ok(runTraceSchema.safeParse(result.trace).success);

  calls.length = 0;
  rejectFirstRepair = true;
  const retried = await run(request);
  assert.deepEqual(calls, ["mastermind", "devil", "repair", "repair", "devil"]);
  assert.ok(retried.plan && await auditMatches(retried.plan));
  assert.ok(retried.trace.entries.some((entry) => entry.type === "validation" && entry.checks.some((issue) => issue.entityIds.includes("late-check"))));
  assert.ok(runTraceSchema.safeParse(retried.trace).success);

  const old = structuredClone(original);
  old.costs.find(({ id }) => id === "craft-supplies")!.changeBy = "2020-01-01T00:00:00.000Z";
  const saved = new Map([[STORAGE_KEY, JSON.stringify({ current: old.revision, revisions: [old] })]]);
  await assert.rejects(saveReview({
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => { saved.set(key, value); },
  }, result.plan, old.revision, "revision"), /protected commitment or closed change deadline.*activity times/);
});

test("recovery cannot claim an unrelated risk ID by relinking the risk to affected work", () => {
  const source = makerShowcase();
  const unrelated = { id: "catalog-approval", label: "Council catalog approval", owner: "Council coordinator",
    response: "Keep the organizer’s written approval on file.", linkedIds: ["organizer-catalog"] };
  source.risks.push(unrelated);
  const changed = changeEventInputs(source, 80_000, 55);
  const supported = searchOptions(changed, NOW, { previousGuests: 40, strategy: "preserve-program" });
  assert.equal(supported.status, "candidate");
  if (supported.status !== "candidate") return;
  assert.ok(supported.affectedIds.includes("serving") && !supported.affectedIds.includes("organizer-catalog"));
  const baseRevision = crypto.randomUUID();
  const selections = changed.costs.filter((cost) => cost.selection !== supported.choices[cost.id]).map((cost) => ({
    op: "select" as const, id: cost.id, optionId: supported.choices[cost.id], reason: "Use the supported option.",
  }));
  assert.throws(() => applyPatch(changed, baseRevision, { baseRevision, addressedIssueIds: [], operations: [...selections, {
    op: "put-risk", risk: { ...unrelated, response: "Change the meal delivery owner.", linkedIds: ["serving"] }, reason: "Review the changed meal.",
  }] }, NOW, supported), /existing links must stay within the affected work/);
  assert.deepEqual(changed.risks, [unrelated]);
});

test("Workhorse can use a solver-proposed activity move, and Devil independently audits the changed revision", async () => {
  const source = makerShowcase();
  const craft = source.activities.find(({ id }) => id === "craft-table")!;
  craft.start = 722;
  craft.end = 747;
  const order: WorkOrder = {
    objective: "Fit the pottery showcase and follow-up craft table into the booked venue", priorities: ["Preserve the protected opening"],
    immutableConstraints: ["Keep the confirmed 10:00 start"], affectedIds: ["hands-on", craft.id],
    packages: [
      { area: "schedule", assignment: "Fit workshops around the fixed opening" },
      { area: "budget", assignment: "Hold the sourced council and food costs" },
      { area: "checklist", assignment: "Confirm the craft preparation handoff" },
    ], acceptanceChecks: ["Keep opening at 10:00", "Preserve all guests", "Resolve workshop overlap"],
  };
  const stages: string[] = [];
  const client: AgentClient = {
    model: "fixture-timing", source: "fixture",
    async invoke(stage, raw) {
      stages.push(stage);
      const payload = raw as {
        baseRevision: string; checks: ReturnType<typeof blockers>;
        planningTools?: { schedule: { status: string; moves: { id: string; start: number; end: number }[] } };
        event: Content;
      };
      const draft = {
        baseRevision: payload.baseRevision, estimates: [], assumptions: source.assumptions,
        activities: source.activities, tasks: source.tasks, risks: source.risks,
      };
      let reply: unknown = stage === "mastermind" ? order : stage === "draft" ? draft : {
        verdict: stages.length < 5 ? "revise" : "pass", issues: [], unresolvedAssumptions: [],
      };
      if (stage === "repair") {
        const suggestion = payload.planningTools?.schedule.moves.find(({ id }) => id === craft.id);
        assert.deepEqual(suggestion, { id: "craft-table", start: 740, end: 765 });
        reply = {
          baseRevision: payload.baseRevision,
          addressedIssueIds: payload.checks.filter((issue) => issue.ruleId === "resource-overlap").map(({ id }) => id),
          operations: [{ op: "put-activity", activity: { ...craft, ...suggestion }, reason: "Move to the next tool-verified free time." }],
        };
      }
      if (stage === "devil" && stages.length === 5) {
        assert.deepEqual(blockers(payload.event), []);
        assert.equal(payload.event.activities.find(({ id }) => id === craft.id)?.start, 740);
      }
      return { output: parseOutput(stage, reply), usage: { model: "fixture-timing", responseId: null, inputTokens: null, outputTokens: null, thinkingTokens: null } };
    },
  };
  const result = await orchestrate({
    request: { mode: "create", brief: source.brief, catalog: { evidence: source.evidence, resources: source.resources, costs: source.costs } },
    client, signal: new AbortController().signal, now: () => NOW,
  });
  assert.deepEqual(stages, ["mastermind", "draft", "devil", "repair", "devil"]);
  assert.ok(result.plan && await auditMatches(result.plan));
  assert.ok(result.trace.entries.some((entry) => entry.type === "tools" && entry.result.schedule.status === "ready" && entry.result.schedule.moves.length > 0));
});

test("creation can recover an over-budget entered catalog without changing the locked hire or accepting a partial meal tier", async () => {
  const source = makerShowcase();
  source.brief.budget = 65_000;
  source.costs[1].options.push({ ...source.costs[1].options[0], id: "half-group-snacks", allInUnitPrice: 3000, guestsCovered: 20 });
  const order: WorkOrder = {
    objective: "Protect the pottery program under the entered budget", priorities: ["Keep the venue and all attendees"],
    immutableConstraints: ["Keep the locked hire and opening start"], affectedIds: ["craft-supplies", "refreshments"],
    packages: [
      { area: "schedule", assignment: "Retain every required program activity" },
      { area: "budget", assignment: "Use sourced catalog options only" },
      { area: "checklist", assignment: "Check responsibilities after changes" },
    ], acceptanceChecks: ["Retain all 40 guests", "Keep the locked venue", "Stay within the reserve-adjusted budget"],
  };
  const stages: string[] = [];
  const client: AgentClient = {
    model: "fixture-catalog-repair", source: "fixture",
    async invoke(stage, raw) {
      stages.push(stage);
      const input = raw as { baseRevision: string; requiredSelections: { id: string; optionId: string | null }[] };
      const answer = stage === "mastermind" ? order : stage === "draft" ? {
        baseRevision: input.baseRevision, estimates: [], activities: source.activities, tasks: source.tasks, assumptions: [], risks: [],
      } : stage === "repair" ? {
        baseRevision: input.baseRevision, addressedIssueIds: [],
        operations: input.requiredSelections.map((row) => ({ op: "select", ...row, reason: "Keep full refreshments and remove the optional craft table." })),
      } : { verdict: stages.length < 5 ? "revise" : "pass", issues: [], unresolvedAssumptions: [] };
      return { output: parseOutput(stage, answer), usage: { model: "fixture-catalog-repair", responseId: null, inputTokens: null, outputTokens: null, thinkingTokens: null } };
    },
  };
  const result = await orchestrate({
    request: { mode: "create", brief: source.brief, catalog: { costs: source.costs, evidence: source.evidence, resources: source.resources } },
    client, now: () => NOW, signal: new AbortController().signal,
  });
  assert.deepEqual(stages, ["mastermind", "draft", "devil", "repair", "devil"]);
  assert.equal(result.search?.status, "candidate");
  assert.ok(result.plan && await auditMatches(result.plan));
  assert.deepEqual(result.plan.costs[0], source.costs[0]);
  assert.equal(result.plan.costs[1].selection, "standard-serving");
  assert.equal(result.plan.activities.find(({ id }) => id === "craft-table")?.active, false);
});

test("pruned rankings agree with exhaustive enumeration across unrelated prices and optional work", () => {
  let seed = 45921;
  function next(max: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  }
  for (let iteration = 0; iteration < 24; iteration += 1) {
    const plan = makerShowcase();
    plan.brief.budget = 54_000 + next(58_000);
    for (const cost of plan.costs.slice(1)) for (const option of cost.options) {
      option.allInUnitPrice = 2000 + next(25_000);
      option.timing = [];
    }
    const [refreshments, craft, print] = plan.costs.slice(1);
    const every = refreshments.options.flatMap((menu) => [craft.selection, null].flatMap((supplies) => [print.selection, null].map((signs) => {
      const choices = { refreshments: menu.id, "craft-supplies": supplies, "print-signs": signs };
      const candidate = selectOptions(plan, choices, NOW);
      const figures = totals(candidate);
      const dropped = supplies === null ? 1 : 0;
      const cuts = dropped + Number(signs === null);
      const switches = cuts + Number(menu.id !== refreshments.selection);
      return { valid: !blockers(candidate).length, dropped, cuts, switches, spend: figures.spend };
    }))).filter(({ valid }) => valid);
    for (const strategy of ["preserve-program", "preserve-commitments", "maximize-headroom"] as const) {
      const result = searchOptions(plan, NOW, { strategy });
      if (!every.length) {
        assert.equal(result.status, "known-floor");
        continue;
      }
      function rank(row: typeof every[number]) {
        if (strategy === "preserve-commitments") return [row.switches, row.dropped, row.cuts, row.spend];
        if (strategy === "maximize-headroom") return [row.spend, row.dropped, row.cuts, row.switches];
        return [row.dropped, row.cuts, row.switches, row.spend];
      }
      const expected = [...every].sort((left, right) => {
        const first = rank(left).findIndex((value, index) => value !== rank(right)[index]);
        return first === -1 ? 0 : rank(left)[first] - rank(right)[first];
      })[0];
      assert.equal(result.status, "candidate");
      if (result.status !== "candidate") continue;
      assert.deepEqual(rank({
        valid: true, dropped: result.cancelledActivities.length, cuts: result.cancelledCosts.length,
        switches: result.changedCosts.length, spend: result.spend,
      }), rank(expected));
    }
  }
});
