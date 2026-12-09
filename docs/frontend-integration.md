# Plancoda frontend integration

Keep the planning service and event state in this project when integrating the Figma-generated components. Use the browser adapter in [`src/client/plancoda.ts`](../src/client/plancoda.ts). The current workspace uses the same adapter for creating, recovering and auditing plans.

| Interaction | Contract |
| --- | --- |
| Check availability | `getAvailability()` reads `GET /api/status`. The response carries only a `configured` boolean. |
| Generate | `runPlan({ mode: "create", brief, catalog }, options)` accepts organizer inputs and the optional entered options represented by the catalog. Pass empty arrays for an empty catalog. |
| Preview budget or attendance changes | `simulateDisruption(plan, scenario, now)` stays local and returns feasibility, affected IDs and trade-offs. For selectable previews, pass the output of `changeEventInputs` into `searchOptions` and retain the selected candidate’s `optionSet`. [Option search](../src/domain/recovery.ts) |
| Review live recovery | `runPlan({ mode: "recover", plan, budget, guests, strategy, expectedOptionSet }, options)` re-evaluates the selected options against the supplied base snapshot. |
| Request an independent audit | `runPlan({ mode: "audit", plan }, options)` reviews the exact snapshot in the request. |
| Compare and apply | `diff(base, candidate)` computes linked changes. `applyReview(candidate, expectedRevision, "new" or "revision")` applies only a valid candidate with a matching audit. It uses the existing workspace’s browser lock where supported and rejects stale base revisions. Listen for storage changes on `STORAGE_KEY` to clear any obsolete review in the UI. |

Pass an `AbortSignal` and use `onProgress` to render observed `stage`, `attempt` and `check` events. The adapter checks the shape of each same-origin NDJSON event and requires a single final result. It checks the run ID, operation and base revision, and verifies the returned candidate’s exact audit hash before it can be shown for review. Read `result.status` even when the HTTP response succeeded. Offer the live apply action for a `review` result with a candidate. For `needs-attention` or `blocked`, display returned checks and trace records. Fixture and archived traces carry their own provenance labels. [Current workspace](../src/components/workspace.tsx)

```ts
import { runPlan, simulateDisruption } from "@/client/plancoda";

const preview = simulateDisruption(plan, { kind: "activity-delay", activityId, minutes: 15 }, new Date().toISOString());
const result = await runPlan({ mode: "create", brief, catalog }, { signal, onProgress: renderProgress });
```

Keep money in integer minor units and activity times in local civil minutes. Stable IDs connect budget, schedule, checklist and trace records. `readWorkspace(localStorage)` retains compatibility with previously saved plans through the existing storage key. Render provider observations from the returned attempt and trace records. Provider credentials and configuration stay in the API process.

The service returns the same `EventPlan` and `RunResult` contracts with the decision-only provider protocol. The adapter also validates the recovery alternatives before handing them to the new UI. `trace.protocol === "decisions-v2"` identifies a run where the WorkOrder’s objective and event facts came from the engine. Priorities, assignments and findings remain agent decisions. Imported older traces may omit `protocol`. A field repair appears as a separate attempt with its own latency and token usage. [Decision contracts](decision-contracts.md)

For the hosted Modal profile, a readiness response can return HTTP 503 with `Retry-After` before any model attempt. The adapter exposes this as `PlanningWarmup`. Retain the original request for an explicit **Check again** action. The current workspace clears that pending action when the active revision changes or the run dialog closes. No polling or inference retry is triggered automatically. [Serving profile](deployment.md#persistent-public-inference)

Use the exported `PlanningProgress` and `StreamMetrics` types for streaming UI. The browser adapter forwards `provider-progress` only for the active attempt. It carries counters and timing for the first reasoning and visible chunks. Reset the display on each `stage` and `attempt`. A partial response remains private to the qualification journal. The returned result’s attempt record can show the diagnostics and failure reason without presenting an unfinished plan for apply. Render full Mastermind decisions with wrapping inside the assignment and review panels. [Qwen diagnostics](qwen-workhorse-investigation.md)
