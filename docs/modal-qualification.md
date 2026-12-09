# Modal qualification

The three recordings below were made before the rebrand to Plancoda. They reached the same Qwen4-35B-A3B-FP8 checkpoint. None accepted a custom plan or reached live disruption recovery.

The recorded runs used the OpenAI-compatible chat route with structured JSON on one GPU. The serving recipe pins the FP8 checkpoint, Qwen4 reasoning parser, a 16,384-token context, and a 6,144-token completion ceiling. Runs one and two requested HIGH for Mastermind and Devil’s Advocate and LOW for Workhorse, without a separate thinking-token cap. No calls reached Workhorse or the critic in run one.

## First isolated run

The authenticated Modal inventory showed that the two existing Qwen benchmark apps had zero active tasks and no deployed Functions or Servers. The only active entry in the endpoint inventory was for a different model. The existing FP8 checkpoint volume and its revision seal were available for read-only mounting.

The first authorized sandbox served `Qwen/Qwen4-35B-A3B-FP8` from the sealed snapshot. The model list matched the exact served ID, and the endpoint rejected a request without its bearer credential. Startup and authentication took 167.94 seconds. The vLLM access log recorded HTTP 400 on both chat requests before any structured output.

| Requested case | Outcome | Application-observed request time |
| --- | --- | ---: |
| Wedding for 200 guests at ₹500,000 | Mastermind request rejected. No candidate. | 925 ms |
| Neighborhood repair café with entered catalog | Mastermind request rejected. No candidate. | 876 ms |
| Recovery after a budget reduction | No accepted custom plan was available for recovery. | Unavailable |

The timings measure rejected requests. Modal returned no response IDs or token usage for those requests. The gateway confirmed two attempts and the launcher confirmed teardown after 175.11 seconds of observed runtime. The qualification script returned exit code 0 despite both failed operations. The current script exits unsuccessfully when a required quality check fails.

The authenticated rates were $3.39 per GPU hour, $0.14190 per sandbox CPU-core hour and $0.024 per sandbox GiB-hour. At 4 cores and 64 GiB, the observed elapsed time gives an estimated gross compute upper bound of about $0.47 using the largest published region multiplier, or about $0.27 at the standard listed rates. That estimate includes local lifecycle time and is separate from the metered amount. The first billing report had no row for the qualification tag.

The allocation and structured attempt records are stored locally in `.eventiq-local/initial-qualification/`. [Modal pricing](https://modal.com/pricing)

## Compatibility correction

The original outgoing Mastermind schema combined a regular expression with minimum and maximum length keywords on ID strings. The documented vLLM XGrammar validator rejects that combination. The outbound schema now uses a bounded expression and omits the redundant length keywords on patterned strings, while the independent Zod parser still applies the full contract. The provider exposes allowlisted error categories instead of copying arbitrary response bodies to logs. The original 400 bodies were not retained, so the exact cause of those responses could not be confirmed after teardown.

[Compatibility regression](../tests/orchestration.test.ts) · [vLLM schema validator](https://github.com/vllm-project/vllm/blob/main/vllm/v1/structured_output/backend_xgrammar.py)

A later CPU preflight with XGrammar 0.2.9 found that wire string-length keywords also rejected valid escaped text. Plancoda now checks decoded text lengths in Zod while the wire grammar retains exact revision, ID, and catalog constraints. Seven schemas passed 40 raw and escaped JSON checks locally. The sealed Modal image's XGrammar version was absent from the captured records. [XGrammar JSON-schema API](https://xgrammar.mlc.ai/docs/latest/api/python/grammar.html)

## Second isolated run

The corrected wire schema enabled constrained output from the same FP8 checkpoint. The exact model and bearer authentication passed again. Readiness took 171.23 seconds. The sandbox’s gateway counted six chat attempts and the launcher confirmed teardown after 367.19 seconds. The initial assessment contains five attempts. A separate continuation record contains the interrupted NONE comparison. The temporary URL and bearer credential were removed from the private local environment file.

| Case / stage | Requested effort | Outcome | Time | Input | Completion | Reasoning |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| Wedding scope | HIGH | Parsed WorkOrder, but needed semantic review | 37.61 s | 496 | 5,172 | 4,331 |
| Wedding draft | LOW | Token allowance exhausted. No final output. | 42.67 s | 1,343 | 6,144 | 6,144 |
| Repair café scope | HIGH | Parsed a placeholder WorkOrder. Failed semantic review. | 31.22 s | 868 | 4,421 | 4,272 |
| Repair café draft | LOW | Parsed an event-specific draft with twenty deterministic blockers. | 31.62 s | 1,057 | 4,537 | 646 |
| Repair café audit | HIGH | Token allowance exhausted. No final verdict. | 42.87 s | 4,962 | 6,144 | 6,144 |
| Wedding draft comparison | NONE | Endpoint ended without a complete response during teardown. | 23.51 s observed | — | — | — |

The café generation attempt took 105.74 seconds even without an accepted plan. That exceeded the former 52-second application deadline. The local API now uses a 165-second default beneath a 180-second route limit. Stream keep-alives contain no fabricated progress.

### Response assessment

- The **wedding WorkOrder** recognized the 200 guests, access window, fixed ceremony and dinner, organizer confirmations and dietary needs. It also mislabeled paise as rupees in its acceptance checks, introduced four 50-person dinner waves and an unsupplied portrait bay, and mentioned a venue-only recovery edit in an initial generation request. These were proposals or errors rather than organizer constraints. The Workhorse returned no final wedding draft for review.
- The **café WorkOrder** literally returned “placeholder” as its objective, repeated the same short instruction for each work package, and used placeholder acceptance checks. Passing the structural contract did not make it a usable work order.
- The **café draft** proposed repair stations, tagging, collection, allergy follow-up, isolated banner work and venue handback. It used the entered price catalog with $1,500 planned spend and $175 reserve against the $1,750 ceiling. The twenty historical blockers were six occupancy errors, one exclusive-room overlap, six late task deadlines and seven risk-link errors. Six of those seven links pointed to real mitigation tasks. The validator now recognizes that link type and still rejects the nonexistent task. The draft also supplied staffing counts and attendee-owner names without evidence.
- The **café critic** produced no final verdict. The accepted-plan boundary prevented recovery from starting. No model or reasoning setting qualified for promotion.
- The **paired wedding continuation** produced no data for judging the alternative setting. Its observed time includes waiting for the running endpoint, and it has no reported token counts.

### Follow-up corrections

The client separates vLLM’s per-role thinking allowance from its 6,144-token completion ceiling. The first follow-up profile was 3,072 reasoning tokens for Mastermind and Devil’s Advocate and 1,024 for Workhorse. The third run and focused follow-up use 2,048 and 768 respectively. The prompts spell out minor units, exact target IDs, inclusive occupancy, preparation deadlines and sourcing. The orchestrator quarantines generic or repeated work orders and requests a bounded replacement before proceeding.

Both Modal sandboxes were terminated. The second run’s timed compute ceiling is about $0.98 using the highest published regional multiplier. The attributable billing rows for both runs were still unavailable on the subsequent tagged query.

The allocation record, live trace and interrupted wedding comparison are stored locally in `.eventiq-local/qualification-02/`. [vLLM thinking budget](https://docs.vllm.ai/en/latest/features/reasoning_outputs/#thinking-budget-control)

## Third isolated run

The shorter sandbox launched with HIGH requested and a 2,048 reasoning-token cap for Mastermind and Devil’s Advocate, and LOW requested with a 768-token cap for Workhorse. Reported reasoning counts exactly matched the requested caps on the recorded calls and each role returned a structured response in the wedding case. Both end-to-end cases still needed attention.

| Case / stage | Result | Time | Input | Completion | Reasoning |
| --- | --- | ---: | ---: | ---: | ---: |
| Wedding scope | Event-specific work order | 25.70 s | 551 | 3,368 | 2,048 |
| Wedding draft | Parsed proposal with incorrect totals and broken references | 49.18 s | 2,026 | 5,818 | 768 |
| Wedding audit | Critic found the real budget violation, but its output cited an expected yet unscheduled identifier | 21.90 s | 6,817 | 2,945 | 2,048 |
| Repair café scope | Event-specific work order and correct entered-cost arithmetic | 23.08 s | 923 | 3,298 | 2,048 |
| Repair café draft | Rejected before materialization because it duplicated entered costs as generated allocations | 31.99 s | 2,184 | 4,565 | 768 |
| Wedding draft, exploratory HIGH comparison | Faster and within the provisional budget, with more structural blockers | 37.50 s | 2,026 | 5,388 | 768 |

### Output review and fixes

- The wedding scope correctly pinned 17:30 and 19:30, used minor units, and held the ₹50,000 reserve. It still turned a dedicated portrait space into a requirement and cut off long work-package prose mid-sentence. Prompts now separate advisor suggestions from organizer constraints and ask for short, complete assignments.
- The LOW wedding draft budgeted ₹685,000 against a ₹450,000 spending allowance and counted a contingency expense in addition to the organizer’s reserve. Its 23 blockers were one budget overrun, six activity predecessor links to preparation tasks, twelve broken task links, two late deadlines and two required start checks that failed because the draft named the dinner `dinner-service` instead of `dinner`. The critic correctly calculated the ₹235,000 shortfall and spotted the missing portrait slot. Its citation `portraits` came from the WorkOrder, but the old gate only accepted entities in the materialized draft and discarded the entire `blocked` verdict. The current gate accepts documented expected IDs and still rejects unrelated references.
- The café scope correctly calculated $1,500 with the banner, $175 reserve and $75 headroom, and preserved all 72 meals. The draft was specific about intake, repair stations, collection and optional banner setup, but copied the entered lines as four estimates and tried to link tasks to option IDs and a synthetic budget ID. The new request schema enforces an empty estimates array for catalog-backed drafts, and prompts state the allowed reference types. If a catalog-backed draft still returns estimates, its bounded replacement must preserve the supplied catalog and undergo independent audit.
- An overspent estimate-only draft now receives the engine’s exact spending allowance and cited blockers in a bounded re-draft, if two attempts remain. A fresh audit of the new revision is required. A model-proposed reduction cannot rewrite organizer-entered prices.
- The exploratory HIGH Workhorse allocated ₹390,000 and was 11.68 seconds faster in this pair. Its 28 structural blockers exceeded LOW’s 23. It received the same brief, catalog and WorkOrder, but the comparison harness omitted the computed allowance and required activity IDs. The harness now reuses the original request payload exactly. The observed pair cannot select a reasoning setting. No live disruption recovery ran because neither custom plan was accepted.
- Mastermind, Workhorse and the critic now receive calculation results directly from the deterministic engine. Mastermind can request up to two simulations. The trace records the actual result against its candidate revision before Workhorse or the critic consumes it. The correction prompt gets typed hints for invalid links without rewriting them automatically. These changes have local evidence only.

The gateway counted six attempts. Modal teardown was confirmed after 308.96 seconds of observed time. At the authenticated rates and maximum published regional multiplier, the time-based compute estimate is at most $0.83. The three observed lifetimes give a combined conservative estimate of about $2.27. These are estimates pending tagged provider billing, not charges from an invoice.

The allocation record and structured outputs are stored locally in `.eventiq-local/qualification-03/`. [Regression tests](../tests/orchestration.test.ts)

The captured vLLM logs for runs two and three also warn about special token `248058`. The warning appeared alongside both usable and unusable outputs. It does not establish the cause of either failure.

## Prepared serving profile

The pinned revision `4d35041fcd017a5608bd83bb65388757919d029c` declares 1,048,576 positions and has no `max_new_tokens` in its generation config. Its compatibility template accepts `low`, `high`, `xhigh` and `off`. The previous Modal startup advertised vLLM `0.1.dev26393+gf247de72b`, the `qwen4` reasoning parser, automatic structured backend selection and a 16,384-token prompt-plus-output context. The gateway separately capped completions at 6,144. Run three recorded successful `reasoning_effort` calls with `thinking_token_budget` values of 2,048 for HIGH and 768 for LOW. [Pinned model config](https://huggingface.co/Qwen/Qwen4-35B-A3B-FP8/resolve/4d35041fcd017a5608bd83bb65388757919d029c/config.json) · [Pinned generation config](https://huggingface.co/Qwen/Qwen4-35B-A3B-FP8/resolve/4d35041fcd017a5608bd83bb65388757919d029c/generation_config.json) · [Pinned template](https://huggingface.co/Qwen/Qwen4-35B-A3B-FP8/resolve/4d35041fcd017a5608bd83bb65388757919d029c/tokenizer-compat/chat_template.jinja)

The focused profile uses a 32,768-token context, a 16,384-token completion ceiling and explicit XGrammar. This leaves room for both the structured response and prompts. For example, the largest prompt recorded in the previous runs was 6,817 tokens, which would occupy 23,201 tokens at the new completion ceiling. The launcher checks the sealed checkpoint metadata and confirms the exact model and effective context before chat dispatch. The environment and endpoint are scoped to the qualification process. CPU gate and fixture tests exercised the new ceiling, capped reasoning, strict output handling and elapsed-time admission before the live run below. [vLLM context limit](https://docs.vllm.ai/en/latest/api/vllm/config/model/) · [vLLM reasoning controls](https://docs.vllm.ai/en/latest/features/reasoning_outputs/) · [vLLM structured outputs](https://docs.vllm.ai/en/latest/features/structured_outputs/)

## Focused live run

The local launcher first stopped before creating a sandbox because Modal SDK 1.5.4 rejected the explicit `platform` argument. The launcher switched to the documented AMD64 default and made one GPU allocation. Startup took 170.053 seconds. The exact checkpoint advertised 32,768 context tokens. The gateway configured XGrammar 0.2.9 with vLLM `0.1.dev26393+gf247de72b` and the `qwen4` reasoning parser. Both chat requests requested a 16,384-token completion ceiling and HIGH with a 2,048-token thinking limit. [Modal image platform](https://modal.com/docs/guide/images#choose-the-image-platform)

| Attempt | Role | HTTP | Time | Input tokens | Completion tokens | Reasoning tokens | Outcome |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | Mastermind scope | 200 | 25.958 s | 1,120 | 3,083 | 2,048 | Parsed. Rejected at the semantic gate because the objective was `WorkOrder`. |
| 2 | Mastermind retry | 200 | 24.397 s | 1,141 | 3,430 | 2,048 | Failed local schema checks on all three package assignments. The capture records field paths and usage. It does not preserve those rejected field values. |

The first response correctly retained 72 meals, the locked hall and kit prices, the optional banner, and the $1,575 spending allowance after reserve. It proposed a guest-count simulation at the current attendance. The engine runs these queries against a materialized candidate, so this query was not executed. With no valid WorkOrder, Workhorse was never dispatched. There was no draft, deterministic plan validation, independent audit, recovery or final candidate. None of the four qualification milestones was reached. Both calls produced reasoning and structured response content within their separate token budgets. The second call failed the assignment contract before any successor could run.

Modal confirmed sandbox teardown. The launcher observed 229.271 seconds through teardown and reported two of ten calls. At the planned conservative rate this is about $0.61 in elapsed compute. The metered receipt is unreported. No additional GPU allocation followed. The private archive is under `.eventiq-local/qualification-04-focused-live/`. [Modal pricing](https://modal.com/pricing)

When only the objective fails, the updated orchestrator now asks Mastermind for that single field, keeps the other scoped fields, and reapplies the complete WorkOrder gate before moving on. Other invalid work orders still take the bounded full-replacement path. Rejected structured outputs now record the schema error code with the field path. The local replay used the exact captured first response and a clearly labeled fixture objective. It reached the draft boundary with all other fields intact and stopped there before creating a candidate. The objective-only schema also passed local XGrammar 0.2.9 checks.

## Decisions-v2 live qualification

The isolated RTX PRO 6000 sandbox reached readiness in 162.731 seconds. It verified the exact model `Qwen/Qwen4-35B-A3B-FP8`, checkpoint revision `4d35041fcd017a5608bd83bb65388757919d029c`, vLLM `0.1.dev26393+gf247de72b`, XGrammar 0.2.9 and the 32,768-token context. The session requested up to 16,384 completion tokens. All durations below come from the provider-call journal.

| Attempt | Role and reasoning | HTTP | Latency | Input | Completion | Reasoning | Outcome |
| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | Mastermind HIGH | 200 | 24.554 s | 935 | 3,046 | 2,048 | Scope returned. The schedule, budget and checklist decisions had 424, 469 and 418 characters, respectively, above the 400-character contract. |
| 2 | Mastermind HIGH | 200 | 11.804 s | 1,841 | 1,599 | 1,228 | The field-only repair supplied 332, 304 and 322 characters. The merged scope passed, preserving the original priorities, review checks and queries. |
| 3 | Workhorse LOW | No completed response | 97.643 s | — | — | — | The call hit its own deadline, with time held back for independent review. No draft was materialized. |

The engine bound the factual event objective and calculated the allowance before dispatch. The scope asked to simulate the existing budget and guest count. Both no-op requests were discarded by the contract. The engine had no candidate for the scheduler, option search or plan validation, and no practical audit findings were returned. vLLM logs showed an active generation near 149 tokens per second until shutdown. The interrupted request has no provider usage record or completion text. The trace cannot determine whether the model was generating useful draft content or spending tokens on repetition, padding or another pattern.

Creation remained incomplete. The creation audit, recovery, and final verification were never dispatched. The launcher stopped after three of ten attempts and confirmed GPU teardown at 308.636 seconds of observed lifecycle time. Applying the conservative rate to that observed time gives approximately $0.82 gross. The metered receipt is unreported. The sanitized journal, assessment and allocation record are preserved under `.eventiq-local/qualification-05-decisions/`. No additional allocation followed. [Modal pricing](https://modal.com/pricing)

## Run eight, creation only

The isolated RTX PRO 6000 loaded the pinned Qwen4-35B-A3B-FP8 checkpoint in 158.475 seconds. The model served a 32,768-token context through vLLM and fixed-format XGrammar 0.2.9. All four calls returned HTTP 200 and stopped normally. The orchestrator processed the same entered-catalog repair café brief used in run seven.

| Call | Latency | Input tokens | Completion tokens | Reasoning tokens | Outcome |
| --- | ---: | ---: | ---: | ---: | --- |
| Mastermind | 24.138 s | 1,106 | 3,169 | 2,048 | Scope accepted. |
| Workhorse draft | 17.311 s | 2,714 | 2,371 | 1,536 | Six activities and five tasks materialized, including timed lunch. |
| Devil’s Advocate | 23.818 s | 4,541 | 3,298 | 2,048 | Independent `revise` on the exact draft revision. |
| Workhorse correction | 14.582 s | 5,944 | 1,955 | 1,536 | Transaction rejected at `changes.2`, `changes.5`, and `changes.6` for duplicate activity updates. |

The deterministic engine found six blockers on the draft. Setup and banner work overlapped in the exclusive hall, teardown was absent, and four preparation deadlines were late. Schedule, impact, simulation and reference checks ran before review. A local diagnostic removed the three duplicate no-op edits and applied the remaining archived edits to a copy. That copy still failed nine deterministic checks. The proposed edits introduced overlaps around lunch, the station readiness checkpoint and teardown, and left the late deadlines unchanged.

Workhorse used the full 1,536-token reasoning allowance on both calls and completed both structured bodies below the completion ceilings. The run demonstrated adequate transport and completion space. The draft and proposed correction did not demonstrate adequate planning quality for approval. Prompt, reference-contract and reasoning changes occurred together, so this run cannot isolate the effect of reasoning effort.

Modal confirmed termination after 247.147 seconds of observed lifecycle time and four of five attempts. The conservative elapsed compute estimate is $0.66 gross. The tagged billing query had no metered row for the run at verification time. The independent audit requested changes, so no plan or final approval hash was returned. The remaining attempt could not cover both a correction retry and its mandatory fresh audit. Recovery remained unrun. Sanitized evidence is preserved in the private run-eight archive. [Modal pricing](https://modal.com/pricing)

## Run nine, creation only

The exact Qwen4-35B-A3B-FP8 checkpoint became ready in 157.570 seconds. The gateway recorded three HTTP 200 responses with normal stop reasons. The allocation record confirms termination after 224.423 seconds. It has no metered cost.

| Call | Latency | Input tokens | Completion tokens | Reasoning tokens | Outcome |
| --- | ---: | ---: | ---: | ---: | --- |
| Mastermind | 22.492 s | 1,106 | 2,739 | 2,048 | Scope accepted. |
| Workhorse draft | 21.233 s | 2,181 | 2,940 | 1,536 | The decoder rejected seven positive preparation leads on tasks marked `complete`. |
| Workhorse field repair | 12.013 s | 3,454 | 1,596 | 1,536 | The request targeted lead values alone. The model returned seven positive numbers and all seven incompatible deadlines remained. |

The live flow stopped before materialization, scheduling or independent audit. Both archived Workhorse responses are replayed offline. The new deadline contract also rejects the eighth completion task’s unnecessary zero lead. The draft’s setup activity names itself as its predecessor.

An offline diagnostic copy relabels seven clearly preparatory tasks, drops the zero lead from the last completion task, and removes only the self-edge. It retains all seven activities, all eight tasks, every duration, and all required and optional flags. The exclusive hall would need 635 activity minutes in a 540-minute window, including 615 minutes of required work. The candidate still fails the venue setup window, misses two predecessor constraints, double-books the hall twice and places teardown outside venue access. No recovery or independent audit ran. [Executable archive replay](../scripts/replay-qualification-archives.ts)

## Run eleven, buffered creation

One authenticated RTX PRO 6000 allocation served the pinned Qwen4 FP8 checkpoint. All roles were configured HIGH. Mastermind was the only role dispatched. The gateway returned HTTP 200, normal stop, 1,154 input tokens and 2,399 completion tokens including 2,025 reasoning tokens. The complete response arrived in 19.074 seconds. Readiness took 155.307 seconds. The launcher confirmed teardown at 183.815 seconds elapsed. The authorized ceiling was $0.97 gross. The provider did not report a metered charge in the run evidence.

Mastermind supplied three assignments, five review checks and one tool query. Its single priority consisted of a comma. The application rejected the work order before Workhorse and the independent audit. There was no created or accepted revision. Recovery was outside this qualification.

Offline replay of the saved completion now identifies `priorities[0]` at the model-response boundary. The existing field repair preserves the remaining decisions and reserves attempts and time for drafting and independent review. A separate fixture exercised both a successful replacement and a second invalid value that stopped before drafting. A punctuation-only priority still fails. This correction has only been exercised offline.
