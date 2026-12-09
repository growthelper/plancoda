# Run seven qualification

The frozen application uses the run-six Qwen4-35B-A3B-FP8 serving profile. The checkpoint is `4d35041fcd017a5608bd83bb65388757919d029c`. The profile uses vLLM `0.1.dev26393+gf247de72b`, XGrammar 0.2.9 with fixed JSON whitespace, the `qwen4` reasoning parser and a 32,768-token context. Mastermind and Devil’s Advocate use HIGH with 2,048 thinking tokens. Workhorse uses LOW with 768. Draft completion is capped at 8,192 tokens. Scope, correction and audit are capped at 4,096. The gateway streams answer diagnostics and final usage.

Use one isolated RTX PRO 6000 sandbox with the unchanged image, four CPU cores, 64 GiB RAM and the read-only staged checkpoint. The hard stops are 480 seconds and ten inference attempts, with no more than five attempts per operation. The public Sandbox compute rates and conservative 1.75 regional multiplier give a maximum estimate of **$1.28231040** inside the **$1.29 gross compute ceiling**. The launcher requires separate spending authorization and performs no automatic reruns. [Modal pricing](https://modal.com/pricing#modal-sandbox-pricing)

## Milestones and call reservation

The scenario creates the entered-catalog repair café at $1,750 and reduces its budget to $1,450 using the exact approved revision. The clean route takes seven calls. One correction in creation and one recovery retry raise the total to ten.

| Operation | Clean calls | Reserved path if correction is needed |
| --- | ---: | --- |
| Create and independently approve | 3 | 1 scope, 2 build, 3 audit, 4 targeted correction, 5 fresh exact-revision audit |
| Recover and independently verify | 4 | 1 scope, 2 disruption audit, 3 scoped patch, 4 correction retry if needed, 5 final exact-revision audit |

An audit needs a genuine model response ID, zero deterministic blockers and a passing exact-revision binding. The recovery uses the original audited result as its parent. The existing gates reject a correction whenever the remaining calls or time would prevent its follow-up audit. The five-call operation cap allows the correction paths above. A creation that requires both an extra field repair and a later substantive correction can still exhaust its operation cap.

Published stage windows reserve 138 seconds for clean creation and 145 for clean recovery, including their audits and local verification. The per-operation ceiling is 165 seconds. Two seconds are reserved for launcher handoff and 25 for teardown, yielding a latest readiness of 170 seconds. At run six’s observed stage latencies, a five-call creation with a second audit like the first would take about 100 seconds with local verification. Recovery retry latency has no live measurement. The maximum-token timing of every optional request can exceed the admitted operation window. [Timing profile](../scripts/focused-qualification.json)

## Preflight and evidence

```sh
python3 scripts/modal-eventiq-run.py --scope catalog-recovery --qwen-diagnostics --max-seconds 480 --gross-limit-usd 1.29 --describe
npm run test:integration
```

The first command prints the bounded profile locally. The second uses a labeled localhost fixture to rehearse the clean seven-call route, field repair, timing refusal, and the ten-call route with creation correction, recovery retry and both final audits. No GPU is used for either check.

Reserve `.eventiq-local/qualification-07-focused/` for the private live artifacts after explicit authorization. Retain the allocation and teardown record, sanitized attempt journal, streaming diagnostics and exact candidate assessment. Report the four milestones separately. This run excludes benchmarks, model comparisons and serving changes.
