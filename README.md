# Plancoda — Plans that survive change.

Plancoda coordinates the schedule, budget, and checklist for a one-day, single-venue event. When the budget changes, organizers can review the supported alternatives and their effect on scheduled work and preparation tasks before applying a new revision.

## Run locally

Requires Node.js 22 and npm.

```sh
npm ci
npm run dev
```

Open [localhost:3000](http://localhost:3000). **Explore a sample event** opens the Northstar Product Summit. Change the budget to ₹85,000 to review a viable repair, or ₹70,000 to see the spending floor. Sample replay is labeled in the interface and uses zero model calls.

```sh
npm run check
npm test
npm run build
npm run test:integration
npm run test:browser
```

The integration test starts a labeled loopback fixture for the OpenAI-compatible API. The browser test uses installed Chrome on macOS, a path supplied as `CHROME_EXECUTABLE`, or Playwright Chromium elsewhere. Both start a production build on localhost. Screenshots are written to `docs/screenshots`.

## Connect Qwen on Modal

Copy [.env.example](.env.example) to `.env.local` and set the following values for an existing, authorized endpoint.

| Server variable | Value |
| --- | --- |
| `AI_BASE_URL` | OpenAI-compatible HTTPS API base including `/v1` |
| `AI_API_KEY` | Endpoint bearer credential |
| `AI_MODEL` | Exact served model ID for Qwen4-35B-A3B-FP8 |
| `AI_ENABLED` | `true` when live requests are authorized |
| `AI_MASTERMIND_EFFORT` | `high` by default |
| `AI_WORKHORSE_EFFORT` | `high` in the buffered Qwen profile |
| `AI_DEVIL_EFFORT` | `high` by default |
| `AI_REASONING_FIELD` | `reasoning_effort` or `chat_template_kwargs`, according to the served adapter |
| `AI_RESPONSE_FORMAT` | `json_schema` by default, or `json_object` with an explicit schema in the prompt and the same Zod validation |
| `AI_MAX_COMPLETION_TOKENS` | Qwen defaults to 8,192, including reasoning tokens reported by vLLM |
| `AI_MASTERMIND_MAX_COMPLETION_TOKENS`, `AI_DRAFT_MAX_COMPLETION_TOKENS`, `AI_REPAIR_MAX_COMPLETION_TOKENS`, `AI_DEVIL_MAX_COMPLETION_TOKENS` | Qwen defaults are 4,096 for scope, 8,192 for draft, 4,096 for correction and 4,096 for audit |
| `AI_STREAM_OUTPUT` | Set to `false` for a complete JSON response per call. The UI still receives role progress events. |
| `AI_MASTERMIND_REASONING_TOKENS`, `AI_WORKHORSE_REASONING_TOKENS`, `AI_DEVIL_REASONING_TOKENS` | Set to 2,048 / 1,536 / 2,048 for the buffered profile. Leave at least 1,024 tokens for the final structured answer. |
| `PLAN_DEADLINE_MS` | 165,000 by default, with a supported range of 5,000–170,000 ms below the 180-second route limit |

The application uses one OpenAI-compatible endpoint and disables SDK retries. It records provider response IDs, reported token usage, elapsed times and concise stage findings. The endpoint receives the organizer’s brief and applicable plan state. Keep endpoint credentials in server environment variables.

## Create and recover an event

Enter the event name or type, date, budget and guest count. Under **Assumptions and constraints**, adjust local venue access, timezone and reserve. Free-text requirements are passed to all relevant roles. For deterministic enforcement, add a typed requirement that refers to a stable activity or cost ID. Supported requirements include retaining a cost or activity, requiring full guest coverage from a cost option, and setting earliest or latest activity starts.

With no catalog, Workhorse can propose allocation estimates. Unknown charges remain visible and keep sum totals provisional. Import a JSON catalog containing `evidence`, `resources`, and `costs` to supply the options, price sources, commitments and known fees. Use the [illustrative catalog](docs/sample-catalog.json) to see the shape. Option quantities and prices use integer minor units. Set `additionalFees` to `0` only when zero extra fees are documented and to `null` when fees are unknown. Option records can include explicit timing effects and a replacement owner, deadline and completion criterion for a follow-up task. After generation, use the Budget inspector to append a supplied alternative to an uncommitted line.

**Change budget** accepts a revised budget, guest count, or both. **Compare options** runs the bounded search without inference and compares the feasible strategies. The selected live strategy receives independent review before **Apply changes** saves it. Review shows cost and occupancy changes, linked activity moves, and updated tasks. Guest increases require documented capacity and coverage where the catalog specifies them. The Schedule panel exposes the critical path and timing slack, and lets you simulate an activity delay before changing the plan. History compares a saved revision with its parent.

## Design

- [Domain contracts](src/domain/schema.ts) describe the bounded EventPlan, evidence, audit and supported edits. Local dates use a calendar date and IANA timezone. Activity and task times are civil-minute offsets.
- [Validation](src/domain/validate.ts), [money](src/domain/money.ts) and [dependencies](src/domain/graph.ts) check sourced limits, locks, scheduling and linked responsibilities. The [scheduler](src/domain/schedule.ts) solves precedence and timing constraints over a bounded search of resource orders. [Recovery](src/domain/recovery.ts) prunes catalog branches by affordability and ranking bounds and compares program retention, selection changes and headroom. It fully checks each retained candidate and reports whether the available evidence supports a result.
- The [orchestrator](src/server/orchestrate.ts) separates Mastermind, Workhorse and Devil’s Advocate using independent [prompts](src/server/prompts.ts) and Zod contracts. Revision-bound tools supply calculated budgets, candidate times and dependency paths to the roles, with measured outputs in the AI Operations Center. Clean creation uses three calls. Targeted correction uses five. Successful recovery uses four, with room for one scoped repair retry. Each audit binds to a SHA-256 digest of the exact candidate revision. Apply rechecks the current base revision and protected commitments.
- The [workspace](src/components/workspace.tsx) uses browser-local storage for up to 15 revisions and 20 run records. Browser locks coordinate tabs where supported. Storage change events invalidate pending reviews. There are no accounts, database or cross-device edits. The JSON export includes revisions and run history. Print produces schedule, budget, checklist and open checks.

One venue may contain additional resources, but separate sites, multi-day schedules, procurement, safety certifications and live vendor availability are outside scope. Unknown capacity must be confirmed, and all-persons capacity checks need the actual inclusive headcount. Price amounts and sources come from the organizer or are clearly labeled estimates or sample figures.

## Evidence and deployment

- [Verification report](docs/verification.md)
- [Execution architecture and qualification](docs/execution-audit.md)
- [Recorded Modal qualification results](docs/modal-qualification.md)
- [Frontend integration contract](docs/frontend-integration.md)
- [Qwen Workhorse stall investigation](docs/qwen-workhorse-investigation.md)
- [Decision contract review and archive replay](docs/decision-contracts.md)
- [Creation and independent approval qualification](docs/deployment.md#next-qualification-creation-and-independent-audit)
- [Competition judging and submission review](docs/competition-review.md)
- [Vercel preparation and live benchmark](docs/deployment.md)
- [25-second sample walkthrough](docs/media/plancoda-sample.mp4) and [three-minute demo script](docs/demo-script.md)
- [Submission draft](docs/submission.md)
- [Prompt refinements](docs/prompt-notes.md)
