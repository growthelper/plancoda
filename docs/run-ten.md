# Run ten qualification handoff

Run ten used streaming for creation and independent audit using the entered-catalog repair café brief. The source freeze lives under `.eventiq-local/run-ten-prepared/` with its SHA-256 manifest. Run nine stopped before independent review, so live approval remains unverified. It stopped at Mastermind after 62.026 seconds. The gateway recorded HTTP 200, 1,154 prompt tokens and 2,536 completion tokens, including 2,048 reasoning tokens. The client received 2,340 chunks before its deadline. Workhorse and independent review never ran. The subsequent qualification uses buffered delivery. [Run-nine evidence](modal-qualification.md#run-nine-creation-only)

## Frozen profile

Use `Qwen/Qwen4-35B-A3B-FP8` checkpoint `4d35041fcd017a5608bd83bb65388757919d029c` with the pinned vLLM image, the verified read-only checkpoint, fixed-format XGrammar, and the 32,768-token context.

| Stage | Reasoning effort | Thinking tokens | Completion cap |
| --- | --- | ---: | ---: |
| Mastermind scope | HIGH | 2,048 | 4,096 |
| Workhorse draft | HIGH | 1,536 | 8,192 |
| Workhorse correction | HIGH | 1,536 | 4,096 |
| Devil’s Advocate | HIGH | 2,048 | 4,096 |

The proposed limit is one RTX PRO 6000 allocation, four CPU cores, 64 GiB memory, 360 seconds, five model requests and $0.97 gross compute with zero paid overage. The launcher’s conservative compute estimate is $0.96173280. There is no automatic retry of the allocation or transition to recovery. [Launcher](../scripts/modal-eventiq-run.py) · [Stage windows](../scripts/focused-qualification.json)

    python3 scripts/modal-eventiq-run.py --scope creation-only --max-seconds 360 --gross-limit-usd 0.97 --describe

`--describe` returns before importing Modal or allocating compute. It reports a 138-second minimum admission window for clean creation, a 165-second operation ceiling, 2 seconds of launcher handoff, 25 seconds of teardown and a latest readiness time of 195 seconds.

## Call and audit gates

Clean creation takes three calls. If the scheduler cannot fit the draft, one targeted Workhorse call can edit the plan using the computed resource load, duration floors, dependencies and permissible changes. A four-call correction path leaves room for a single earlier structured-field retry within the five-call cap. Enter the correction branch only with at least two calls and 74 seconds remaining. That window includes 35 seconds for correction, 36 seconds for independent audit and 3 seconds for local checks. The timing windows do not guarantee every admitted operation can take the correction branch.

The corrected revision must retain the original commitments and mandatory work and clear all deterministic blockers. Acceptance also requires an independent live pass and provider receipt bound to that exact revision and its hash. A skipped correction, infeasible result or nonpassing audit is a failed qualification. Record the attempt order, remaining stage windows, solver evidence, candidate revision, audit receipt, token usage, elapsed time, termination and metered charge when available. Keep `allocation.json`, `assessment.json` and `attempts.ndjson` private.

## Public deployment preparation

Use the verified source freeze and its checksum for the credential-free deployment handoff. It contains no private qualification journals or serving secrets. The production build can run with `AI_ENABLED=false`. Loopback integration uses labeled fixture responses. Public hosting needs the owner’s signed-in Vercel project. Live verification separately needs an authorized persistent Qwen endpoint and server-side credentials. Qualification credentials expire when its environment is torn down. [Deployment guide](deployment.md#persistent-public-inference) · [Verification](verification.md)
