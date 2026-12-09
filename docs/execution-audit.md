# Plancoda execution architecture

## Decisions-v2

One configured provider serves all three roles with separate prompts, output schemas and thinking settings. The OpenAI-compatible Qwen transport and native Gemini transport share the same contract and orchestration layer. The model returns decisions. The engine converts those decisions to the typed `WorkOrder`, `PlanDraft`, `PlanPatch` and `Audit` records used by the application, evidence viewers and archived reports. Organizer metadata, factual objectives, entity and revision IDs, entered prices, and calculation results are assigned by the engine.

| Stage | Model decisions | Server binding and verification |
| --- | --- | --- |
| Mastermind | Priorities, one decision each for schedule, budget and checklist, distinct acceptance checks, and up to two optional what-if queries | Builds the factual objective from the validated brief. Copies protected constraints, calculated reserve and affected IDs from authoritative state. Rejects placeholders and repeated decisions. |
| Workhorse draft | Ordered activities, timing and buffers, resource and cost references, tasks, risks and provisional allocations when a catalog does not supply costs | Assigns entity IDs and binds organizer targets. Resolves typed links, applies entered option timing and follow-up, initializes status and materializes the unchanged brief and catalog. |
| Devil’s Advocate | Independent verdict, distinct findings with entity references, and uncertainties | Assigns finding IDs, checks reference scope and verdict consistency, and preserves all deterministic blockers. |
| Workhorse repair | Numbered findings addressed and exact field edits that resolve them | Binds the patch to the supplied revision. Applies the solver’s catalog selections and timing effects directly. Validates allowed edits and protects entered prices, commitments and unaffected work. |
| Final Devil’s Advocate | Independent verdict on the repaired candidate | Requires a passing audit and zero deterministic blockers. Attaches the audit to the new candidate’s revision and SHA-256 hash. Apply rechecks the parent revision, constraints and commitments. |

When a complete response contains up to four identifiable bad fields, the orchestrator can ask the same role to replace just those values. It preserves the other values and revalidates the merged response. It reserves the independent audit before allowing any retry. A malformed or incomplete response cannot advance to another role.

[Actual prompts](../src/server/prompts.ts) · [Decision schemas](../src/server/planning-contracts.ts) · [Orchestrator](../src/server/orchestrate.ts) · [Contract review and historical replay](decision-contracts.md)

## State and constraints

- Clean creation uses three model calls. An actionable draft failure can add one repair and a fresh audit. Recovery runs the bounded option search first, then uses Mastermind, an audit of the disruption, Workhorse and a final independent audit. Each operation allows up to five attempts, including any scoped retry.
- The engine calculates spend in integer minor units, rounds reserve up and keeps unknown fees visible. Its catalog search compares viable choices by program retained, supplier switches and headroom. Protected or partly paid commitments and required guest coverage constrain the search.
- Scheduling checks access, changeover buffers, resource occupancy, fixed starts and dependencies. The scheduler computes critical path and slack. The options solver propagates entered timing, cancellations and follow-up into schedule, budget and checklist. The full candidate is validated after every substantive change.
- Apply checks the candidate hash and current parent revision and re-runs deterministic validation. Organizer edits clear an earlier audit. Browser locks coordinate tabs where supported. The local digest binds a revision to its audit and is not a cross-user signature.

[Validation](../src/domain/validate.ts) · [Schedule](../src/domain/schedule.ts) · [Recovery](../src/domain/recovery.ts) · [Revision state](../src/domain/state.ts)

## Execution evidence

The Operations Center shows validated role outputs, revision-bound tool calls, findings, attempted repairs and the exact review boundary. It separates application elapsed time from provider-reported token usage and labels fixture and imported records. The private qualification journal also retains sanitized completion text, finish reasons, all schema error paths and provider rejections. Credentials and private reasoning are excluded. Metered cost requires a provider billing record.

[Trace schema](../src/domain/schema.ts) · [Operations Center](../src/components/operations-center.tsx) · [Frontend integration](frontend-integration.md)

## Qualification and public inference

The focused qualification binds the exact Qwen4 FP8 checkpoint to a single sandbox. It checks the advertised 32,768-token context, requests up to 16,384 completion tokens, and separates HIGH reasoning with a 2,048-token cap from Workhorse LOW with a 768-token cap. Ten attempts, eight minutes and $1.29 gross are the session ceilings. Its four milestones are creation, the creation audit, recovery from that exact revision and final verification. The sandbox terminates at exit.

For an OpenAI-compatible Modal deployment, the public profile uses a durable Modal Server and checks readiness before starting the audited operation clock. A Gemini deployment calls the managed service directly and keeps the same request deadline and audit gates. No public release depends on the temporary qualification tunnel.

[Managed inference](managed-inference.md) · [Deployment profile](deployment.md) · [Historical live results](modal-qualification.md)
