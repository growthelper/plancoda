import { applyRecoverySelections, changeEventInputs, searchOptions } from "./recovery";
import { revision } from "./state";
import type { Activity, Content, Cost, EventPlan, Option, Task } from "./schema";

const SAMPLE_DATE = "2027-05-21";
const CUTOFF = "2027-05-19T12:00:00.000Z";
const venue = "forum-hall";
const evidenceId = "sample-catalog";
const money = (major: number) => major * 100;

function option(id: string, label: string, price: number, quantity = 1, guestsCovered: number | null = null): Option {
  return { id, label, quantity, allInUnitPrice: money(price), additionalFees: 0, guestsCovered, evidenceId, timing: [], followup: null };
}
function line(id: string, label: string, options: Option[], commitment: Cost["commitment"], optional = false, paid = 0): Cost {
  return { id, label, options, selection: options[0].id, commitment, optional, paid: money(paid), changeBy: optional || id === "catering" ? CUTOFF : null };
}
function slot(id: string, label: string, start: number, end: number, kind: Activity["kind"], costId: string | null, after: Activity["after"], coversGuests = false, required = true): Activity {
  return { id, label, start, end, kind, costId, after, coversGuests, required, active: true, resourceIds: [venue], people: null };
}
function task(id: string, label: string, owner: string, due: number, criterion: string, linkedIds: string[]): Task {
  return { id, label, owner, due, criterion, linkedIds, status: "open" };
}
const standardMenu = option("standard-menu", "Standard lunch service", 200, 180, 180);
const essentialMenu = {
  ...option("essential-menu", "Essential lunch service", 150, 180, 180),
  followup: { owner: "Food & beverage lead", due: -2220, criterion: "Confirm the 180-guest essential menu, dietary counts and unchanged lunch service time with catering." },
};

export const sampleContent: Content = {
  brief: {
    type: "Northstar Product Summit", date: SAMPLE_DATE, budget: money(100_000), guests: 180, currency: "INR",
    timezone: "Asia/Kolkata", reserveBps: 1000, accessStart: 480, accessEnd: 1140,
    notes: "One-day product conference. Preserve all 180 guests, the lunch time and the confirmed venue, AV, staffing and transport.",
    requirements: [
      { id: "lunch-all-guests", kind: "guest-coverage", targetId: "catering" },
      { id: "lunch-start-latest", kind: "start-by", targetId: "lunch", minute: 750 },
      { id: "lunch-start-earliest", kind: "start-after", targetId: "lunch", minute: 750 },
    ],
  },
  assumptions: ["Illustrative tax-inclusive catalog. Supplier terms and availability are unverified.", "Crew meals are included in staffing.", "Venue access is 08:00–19:00 local time."],
  evidence: [
    { id: evidenceId, kind: "sample", source: "Illustrative summit catalog", detail: "Sample rates are tax-inclusive. Confirmed and locked statuses represent demo commitments. No figures are live supplier quotes." },
    { id: "sample-venue-limit", kind: "sample", source: "Illustrative venue capacity", detail: "Sample guest-only layout limit of 200 seated guests. Staff are counted separately in this fixture." },
  ],
  resources: [{ id: venue, label: "Forum Hall", exclusive: true, capacity: { count: 200, scope: "guests-only", evidenceId: "sample-venue-limit" } }],
  costs: [
    line("venue", "Venue hire", [option("forum-rental", "Forum Hall · full day", 25_000)], "confirmed", false, 5_000),
    line("catering", "Guest catering", [standardMenu, essentialMenu], "uncommitted"),
    line("av", "Audio & visual", [option("av-package", "Stage, projection and audio", 12_000)], "locked"),
    line("staffing", "Event staffing", [option("crew-package", "Floor crew, including crew meals", 6000)], "confirmed"),
    line("decor", "Decor package", [option("floral-package", "Lobby florals and accents", 6000)], "uncommitted", true),
    line("printing", "Printed materials", [option("program-print", "Badges and programs", 3000)], "uncommitted", true),
    line("transport", "Equipment transport", [option("van-transfer", "Equipment transfer and return", 2000)], "locked"),
  ],
  activities: [
    slot("venue-setup", "Venue setup & soundcheck", 480, 540, "setup", "av", []),
    slot("decor-install", "Decor installation", 540, 570, "setup", "decor", [{ id: "venue-setup", buffer: 0 }], false, false),
    slot("check-in", "Doors open & guest check-in", 585, 630, "program", "staffing", [{ id: "venue-setup", buffer: 15 }], true),
    slot("keynote", "Opening keynote", 645, 715, "program", "av", [{ id: "check-in", buffer: 15 }], true),
    slot("lunch", "Lunch & networking", 750, 810, "program", "catering", [{ id: "keynote", buffer: 15 }], true),
    slot("workshops", "Product labs & Q&A", 825, 960, "program", null, [{ id: "lunch", buffer: 15 }], true),
    slot("venue-reset", "Pack-down & venue handback", 990, 1080, "teardown", "transport", [{ id: "workshops", buffer: 15 }]),
  ],
  tasks: [
    task("venue-access", "Verify load-in and handback", "Venue coordinator", -2880, "Venue contact confirms access and return conditions in writing.", ["venue", venue]),
    task("decor-request", "Release decor installation request", "Experiential lead", -2520, "Receive supplier confirmation for decor access and installation timing.", ["decor", "decor-install"]),
    task("catering-confirmation", "Confirm menu and headcount", "Event coordinator", -1860, "Confirm the 180-guest standard menu and request written dietary arrangements.", ["catering"]),
    task("meal-service", "Align the lunch service run sheet", "Service captain", 700, "Catering captain confirms service stations and dietary signage.", ["lunch"]),
    task("check-in-roster", "Brief the check-in crew", "Registration lead", 555, "Share guest list, staffing roles and escalation contact.", ["check-in"]),
    task("keynote-check", "Collect slides and run soundcheck", "AV lead", 520, "Confirm speaker files load and each microphone is tested.", ["keynote", "av"]),
    task("lab-brief", "Finalise facilitation notes", "Program lead", 760, "Workshop leads acknowledge materials and timing.", ["workshops"]),
    task("dispatch-confirmation", "Verify return collection", "Logistics lead", 950, "Confirm the driver, loading contact and collection window.", ["transport", "venue-reset"]),
  ],
  risks: [
    { id: "dietary-confirmation", label: "Dietary counts pending", response: "Collect attendee requirements and confirm handling directly with catering before releasing the menu.", owner: "Food & beverage lead", linkedIds: ["catering", "lunch"] },
  ],
};

export function openSample() {
  return revision(sampleContent, null, "sample");
}

export function replaySample(plan: EventPlan, budget: number, now = new Date().toISOString(), guests = plan.brief.guests, strategy?: NonNullable<Parameters<typeof searchOptions>[2]>["strategy"]) {
  if (plan.origin !== "sample") throw new Error("Fixture replay is only available on a sample revision.");
  const disrupted = changeEventInputs(plan, budget, guests);
  const search = searchOptions(disrupted, now, { strategy, previousGuests: plan.brief.guests });
  if (search.status !== "candidate") return { search, plan: null };
  return { search, plan: revision(applyRecoverySelections(disrupted, search, now), plan, "replay") };
}
