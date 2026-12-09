# Decisions-v2 prompts

The production provider uses the `decisionPrompts` export in [`src/server/prompts.ts`](../src/server/prompts.ts). [`planning-contracts.ts`](../src/server/planning-contracts.ts) defines the model-facing shapes. The older prompt set remains available for historical regression checks.

| Role | Actual instruction and response contract |
| --- | --- |
| Mastermind | Decide the event’s major planning trade-offs. Return `priorities`, `schedule`, `budget`, `checklist`, `reviewChecks` and optional `toolQueries`. The brief supplies the objective and facts. The role identifies what matters and can request concrete disruption simulations. |
| Workhorse draft | Fit proposed work and buffers to the supplied exclusive-resource time budgets. Use a positive `duration` or an acceptable `durationRange` for flexible work where no entered slot applies. State dependencies and owners. Only `prepare` accepts `leadMinutes`. The engine rejects self-links and computes exact starts, ends and deadlines. |
| Workhorse repair | Return `addresses` and `changes`. Combine all updates to one entity. In constructive creation, propose duration, resource, dependency or deadline-intent changes. The engine recalculates timing and verifies the integrated result. A `create-*` operation may declare a `key` for a `local:<key>` reference. Recovery keeps solver-selected options and permits scoped task and risk edits. |
| Devil’s Advocate | Return `verdict`, `findings` and optional `uncertainties`. Findings may include a typed `basis` for an exact budget value, missing preparation, an access violation, overlap, or an unscheduled cost. The candidate packet identifies which required guest-coverage costs are linked to active activities. The critic independently decides whether a particular service needs timed work. The engine checks factual assertions against the candidate. |

A field-repair prompt carries the original task and precise replacements grouped by entity. A deadline repair replaces the phase and lead as a compatible pair while preserving the task’s other fields. The engine admits one such response only when the estimated complexity and time leave room for the required subsequent stages. Strict JSON Schema carries deadline variants and field-specific reference allowlists. The [Modal qualification report](modal-qualification.md) records observed model behavior.

If constructive scheduling cannot fit, one pre-audit Workhorse call receives exclusive-resource overloads, mandatory duration floors under the current draft, fixed intervals, dependencies and shared execution windows. Its contract limits changes to the timing and allowed resource choices of existing unsourced activities. A corrected candidate must clear deterministic verification and get its own independent audit. [Run-ten handoff](run-ten.md)

The buffered Mastermind contract presents the three assignments before asking which trade-off takes precedence. Its prompt uses the engine’s budget calculations. Punctuation-only decisions produce a replacement request for the exact field, subject to the remaining audit budget. [Run-eleven evidence](modal-qualification.md#run-eleven-buffered-creation)
