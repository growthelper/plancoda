import { type Brief, type Catalog, type Cost, type RunRequest } from "../src/domain/schema";

const date = new Date();
date.setUTCDate(date.getUTCDate() + 90);
const eventDate = date.toISOString().slice(0, 10);
const emptyCatalog: Catalog = { evidence: [], resources: [], costs: [] };

const organizerInput: Catalog["evidence"][number] = {
  id: "entered-prices", kind: "entered", source: "Benchmark organizer input",
  detail: "Illustrative fixed USD figures supplied for the test. All fees are entered. No supplier or venue statements are implied.",
};

function cost(id: string, label: string, price: number, options: { price: number; guests: number }[] = [], optional = false): Cost {
  return {
    id, label, paid: 0, optional, changeBy: null, commitment: options.length || optional ? "uncommitted" : "locked",
    selection: `${id}-standard`,
    options: [
      { id: `${id}-standard`, label, quantity: 1, allInUnitPrice: price, additionalFees: 0, guestsCovered: options[0]?.guests ?? null, evidenceId: organizerInput.id, timing: [], followup: null },
      ...options.map((option, number) => ({
        id: `${id}-alternative-${number + 1}`, label: number === 0 ? "Simplified service" : `Service alternative ${number + 1}`,
        quantity: 1, allInUnitPrice: option.price, additionalFees: 0, guestsCovered: option.guests, evidenceId: organizerInput.id, timing: [], followup: null,
      })),
    ],
  };
}
function brief(type: string, budget: number, guests: number, inputs: Partial<Brief> = {}): Brief {
  return { type, date: eventDate, budget, guests, currency: "USD", timezone: "America/New_York", reserveBps: 1000, accessStart: 510, accessEnd: 1050, notes: "", requirements: [], ...inputs };
}

export const repairCafe: Extract<RunRequest, { mode: "create" }> = {
  mode: "create",
  brief: brief("Neighborhood repair café", 175_000, 72, {
    notes: "One all-guest orientation, then hands-on repair stations and a final collection window. Keep the reserved community hall and meal coverage for all 72 guests. Include an optional banner setup linked to the welcome-banner cost and assign a linked preparation task. Keep banner setup separate from required setup so dropping it leaves the program intact.",
    requirements: [{ id: "preserve-clinic-meals", kind: "guest-coverage", targetId: "clinic-meals" }],
  }),
  catalog: {
    evidence: [organizerInput],
    resources: [{ id: "community-hall", label: "Community Hall", exclusive: true, capacity: null }],
    costs: [
      cost("hall-rental", "Community Hall rental", 70_000),
      cost("clinic-meals", "Standard lunch service", 41_000, [{ price: 27_000, guests: 72 }]),
      cost("repair-kits", "Tool and parts kits", 28_000),
      cost("welcome-banner", "Entrance banner", 11_000, [], true),
    ],
  },
};

export const poetryWorkshop: RunRequest = {
  mode: "create",
  brief: brief("Bilingual youth poetry and zine workshop", 132_000, 28, {
    notes: "Use a welcome, a bilingual drafting session, a break, a zine assembly block, and an optional readout. Leave time for arranging accessible seating and resetting the room. Give the bilingual lead a clear materials review task.",
    timezone: "America/Los_Angeles", accessStart: 540, accessEnd: 990,
  }),
  catalog: emptyCatalog,
};

export const astronomy: RunRequest = {
  mode: "create",
  brief: brief("Community astronomy orientation", 240_000, 48, {
    notes: "The sole mandatory all-guest astronomy orientation must start exactly at 16:00. The organizer also requires the same sole orientation to start exactly at 17:15 on that day. Both time requirements are confirmed and cannot be changed. Do not assume a second session or relax either constraint.",
  }),
  catalog: emptyCatalog,
};

export const impossibleBudget: RunRequest = {
  mode: "create",
  brief: brief("Independent makers’ showcase", 1000, 45, {
    notes: "Locked venue rental must remain. The budget cannot change and the organizer requires the listed venue.",
  }),
  catalog: {
    evidence: [organizerInput],
    costs: [cost("showcase-venue", "Locked hall rental", 47_500)],
    resources: [{ id: "showcase-hall", label: "Showcase Hall", exclusive: true, capacity: null }],
  },
};

export const wedding: Extract<RunRequest, { mode: "create" }> = {
  mode: "create",
  brief: brief("Wedding ceremony and reception", 50_000_000, 200, {
    currency: "INR", timezone: "Asia/Kolkata", accessStart: 660, accessEnd: 1380,
    notes: "An indoor, single-venue wedding for 200 guests. Plan venue setup, guest arrival, family portraits without interrupting guest service, the 17:30 ceremony, reception and speeches, dinner service for all 200 at 19:30, and teardown by 23:00. Include an accessible route and vegetarian and allergy follow-up. Prices are planning allocations only. Details, staffing, religious customs, menu and venue must be confirmed by the organizer.",
    requirements: [
      { id: "ceremony-latest", targetId: "ceremony", kind: "start-by", minute: 1050 },
      { id: "ceremony-earliest", targetId: "ceremony", kind: "start-after", minute: 1050 },
      { id: "dinner-latest", targetId: "dinner", kind: "start-by", minute: 1170 },
      { id: "dinner-earliest", targetId: "dinner", kind: "start-after", minute: 1170 },
    ],
  }),
  catalog: emptyCatalog,
};
