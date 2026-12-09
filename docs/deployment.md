# Deployment and live inference

Plancoda’s primary model is Qwen4-35B-A3B-FP8. Use an explicitly authorized endpoint with the exact pinned model and server-side credentials. The investigation separates archived production behavior from the offline-tested profile. [Qwen Workhorse investigation](qwen-workhorse-investigation.md)

## Bench test the existing Modal endpoint

Use only the authorized endpoint, exact served model ID and an explicit attempt cap. The benchmark never provisions GPU resources or calls an endpoint unless `AI_ENABLED=true`, credentials are configured and `--execute-authorized` is present. The separate isolated Modal qualification launcher requires its own spending authorization. The provider itself may have independent time or usage limits.

For a separately authorized session on an existing endpoint, `npm run qualify:modal` supports a total cap of 10–15 attempts and a session time limit. It checks bearer authentication and the exact served model first, then prioritizes the entered-catalog plan and its recovery before the wedding. Reports go to the private local evidence directory. Use only the bounds approved for that session.

### Next qualification, creation and independent audit

Run ten timed out during streamed delivery of the Mastermind response. Run eleven received a complete buffered reply and rejected an unusable priority. Live approval remains pending. [Buffered outcome](modal-qualification.md#run-eleven-buffered-creation) These bounds document the runner. A new allocation requires fresh spending authorization. [Run-ten handoff](run-ten.md) · [Archive review](decision-contracts.md#nine-archived-runs)

```sh
python3 scripts/modal-eventiq-run.py --scope creation-only --buffered --describe
```

The command above describes the limits locally. This qualification uses one allocation, at most five requests and 360 seconds, with a conservative $0.96173280 compute estimate inside a $0.97 gross ceiling. The exact run-seven Qwen4 checkpoint and serving stack remain in use. Workhorse uses HIGH with 1,536 reasoning tokens in this scope. Mastermind and Devil’s Advocate retain HIGH with 2,048 reasoning tokens. Completion limits remain 8,192 for draft and 4,096 for scope, correction and audit. This scope reserves 138 seconds for creation and independent review, with a 165-second operation ceiling. It admits calls only after readiness, with 25 seconds left for teardown and 2 seconds for handoff. The latest readiness time is 195 seconds. The clean path uses three requests, and a substantive correction requires a fresh audit within the five-call ceiling.

Success requires an accepted plan that preserves the original entered brief and catalog, a successful provider receipt from each role, zero deterministic blockers, and an independent pass bound to the exact revision and hash. Recovery and its verification stay unrun. The proposed allocation requires fresh authorization. [Archive findings](decision-contracts.md#nine-archived-runs)

### Focused qualification

The focused run repeats the repair café brief with entered prices and checks an independently audited budget recovery from the exact created revision. The clean path uses seven calls. Each operation has a five-call ceiling and the gateway caps the session at ten. The run excludes the wedding and the Workhorse comparison. Mastermind and Devil’s Advocate request HIGH with 2,048 thinking tokens. Workhorse still requests the provisional LOW setting with 768 thinking tokens. The diagnostic profile requests up to 8,192 completion tokens for drafts and 4,096 for scope, correction and audit inside a 32,768-token vLLM context. The gateway requires strict JSON Schema on XGrammar. [Serving inspection](modal-qualification.md#prepared-serving-profile)

```sh
python3 scripts/modal-eventiq-run.py --scope catalog-recovery --qwen-diagnostics --describe
```

`--describe` computes the bounds locally. The clean path reserves 138 seconds for creation and its audit and 145 seconds for recovery and its two audit calls. Both fit their separate 165-second operation ceilings. Each operation includes 3 seconds for deterministic verification and saves time for the remaining stages before dispatching a call or retry. The stage estimates allow for the full 4,096- and 8,192-token caps at a planning rate of 145 tokens/s plus time for prefill and transport. Actual live recovery timing remains unmeasured. The overall admission gate reserves both operations, 2 seconds for launcher handoff and 25 seconds for teardown. Readiness must therefore finish within 170 seconds. At run five’s 162.731-second readiness, the planned lifecycle is about 473 seconds. A slower startup can leave too little time, in which case the sandbox is torn down without dispatching a model call. [Timing profile](../scripts/focused-qualification.json)

The provisioned timeout is eight minutes. One RTX PRO 6000, four CPU cores, 64 GiB of RAM and the previous conservative 1.75 regional multiplier give an eight-minute compute estimate of $1.28231040 inside the $1.29 gross ceiling. The launcher requires separate spending authorization. It starts one sandbox and performs no automatic restart. [Modal pricing](https://modal.com/pricing)

The [run-seven plan](run-seven.md) freezes this serving profile, lists the corrected five-plus-five call path, and provides the zero-GPU rehearsal.

The assessment records creation, creation audit, recovery and final verification separately. A final audit must identify the exact candidate and include a provider response ID. The runner checks the saved SHA-256 audit binding and reruns deterministic validation before counting it as passed. A skipped stage stays marked `not-run`.

The private `attempts.ndjson` journal records dispatches, stage time limits, sanitized completion text, provider errors, finish reasons and validation issues with their paths and codes. Workhorse visible text is saved on its first visible chunk and periodically while it streams. If the runner is forcibly stopped, the last checkpoint remains available. If the provider stops or the request ends, the journal records the full received partial with the observed HTTP status, finish reason, usage, and local stop category where available. Reasoning is represented by counters and timing. Provider data that never arrives remains unavailable. Metered spending comes from separate Modal billing records. [Decision contract review and replay](decision-contracts.md)

```sh
npm run qualify:modal -- --execute-authorized --scope catalog-recovery --attempt-limit 10 --max-seconds <approved-seconds>
```

```sh
BENCH_MAX_MODEL_ATTEMPTS=40 BENCH_WORKHORSE_EFFORTS=low,high npm run benchmark -- --execute-authorized
```

The example cap is illustrative. Use the number authorized for the run. The harness reserves the five-call bound for each scenario before dispatching it and stops dispatching when it cannot reserve that bound. It compares available Workhorse efforts on an unfamiliar entered-catalog event and a generative allocation brief. It then probes contradictory time requirements, an impossible entered budget and, if an accepted custom plan exists, viable and infeasible recoveries.

The report records schema success, elapsed time, response IDs, token usage, critic findings, returned plans and named quality checks. The custom recovery checks preserve sourced inputs and locked commitments, enforce full guest coverage, verify the exact entered selections, and check the resulting schedule and task changes. The astronomy case requires a critic finding that identifies both contradictory times. A recommendation requires a side-by-side comparison, successful results on both generation briefs, and passing conflict, budget floor and recovery checks. Candidates are ranked by schema adherence and then latency. Keep Mastermind and Devil’s Advocate at HIGH. The locally configured Workhorse setting remains provisional until qualified.

## Persistent public inference

The stable serving definition is [`scripts/modal-plancoda-server.py`](../scripts/modal-plancoda-server.py). It prepares a separate Modal App with a durable authenticated `modal.direct` URL, the existing pinned image and read-only checkpoint, and a buffered gateway that binds after vLLM reports the exact model and context. Set `AI_STREAM_OUTPUT=false` for this gateway. It allows one GPU container, scales to zero after idle time and rejects concurrent chat calls. Each replica has a defensive 15-call ceiling that resets on replacement. Control total spending through a separately authorized serving window and stop the Modal App at its end. The qualification sandbox's credentials and URL expire with that sandbox. [Modal Servers](https://modal.com/docs/guide/servers)

Modal Server requests can return 503 immediately when they trigger a cold start. Ordinary Modal Web Functions also impose a 150-second HTTP boundary, so the production client should use the **Server** profile. Set `AI_BASE_URL` to the stable HTTPS Server URL plus `/v1`, then configure the gateway bearer and Modal proxy credentials in the Vercel server environment. `PLANCODA_LIVE_UNTIL` is the authorized UTC cutoff. The API returns a short warmup response before any agent is dispatched. The organizer can check again with the original inputs. An operator can separately verify authenticated readiness before starting the public review window. The 165-second planning clock starts after readiness succeeds, and the app admits a run only if that full window fits before cutoff. No attempt is automatically repeated. [Server cold-start routing](https://modal.com/docs/guide/servers#zero-to-one-scaling) · [Modal Web Function timeouts](https://modal.com/docs/guide/webhook-timeouts)

| Configuration | Hosted setting |
| --- | --- |
| Modal Server authentication | Create a programmatic Proxy Token scoped to the serving environment. Set its ID and secret in the Vercel server-only `AI_MODAL_PROXY_KEY` and `AI_MODAL_PROXY_SECRET` variables. |
| Gateway authentication | Create a named Modal Secret `plancoda-public-gateway` with `EVENTIQ_GATEWAY_KEY`. Use the same random value for Vercel's server-only `AI_API_KEY`. |
| Model and decoding | Keep the exact model ID, `json_schema`, `reasoning_effort`, HIGH for all roles, and 2,048/1,536/2,048 thinking caps. Set `AI_MAX_COMPLETION_TOKENS=8192` and select buffered delivery. The app requests 8,192 tokens for draft and 4,096 for scope, correction and audit. |
| Public serving window | Set `PLANCODA_LIVE_UNTIL` as an ISO UTC timestamp and set `AI_ENABLED=true` only for the separately approved window. Disable inference and stop the serving App afterward. |

The definition can be imported without allocating compute. The deployment command for a separately authorized serving window is `modal deploy scripts/modal-plancoda-server.py`. Use the generated Server URL, wait for an authenticated `GET /v1/models` to return the exact model and context, and then run the public creation check. An authenticated readiness request can allocate compute. The source supports local sample and planning tools with `AI_ENABLED=false`, so a public build can be prepared independently from inference activation. A signed-in owner account is required for the durable Vercel project. [Environment reference](../.env.example) · [Modal proxy tokens](https://modal.com/docs/guide/webhook-proxy-auth)

## Vercel

Use Node.js 22 and Fluid Compute on the Hobby project. Build with `npm ci` and `npm run build`. The planning route uses a 180-second limit, including a short provider readiness check and the 165-second audited operation. Stream keep-alives carry no fabricated progress. Vercel documents up to 300 seconds on Hobby with Fluid Compute. [Vercel function duration](https://vercel.com/docs/functions/configuring-functions/duration)

Once deployed and authorized, verify creation and independent approval. The check can use up to five model attempts.

```sh
EVENTIQ_DEPLOYED_URL="https://your-deployment.example" npm run check:deployed -- --execute-authorized
```

The script checks live exact-model evidence, audit binding, guest count and headroom. It records observed latency and execution metadata in the private local evidence directory. Add `--include-recovery` for the separately authorized subsequent milestone, with up to ten combined model attempts. To measure a genuinely cold request, wait for the authorized endpoint to scale down and corroborate the first request with provider logs. The first HTTP request from the script alone establishes no infrastructure cold-start state.

Record the deployed URL, model setting, cold-start evidence and live results before calling the submission complete.

[Vercel Hobby documentation](https://vercel.com/docs/plans/hobby) · [Vercel function duration](https://vercel.com/docs/functions/configuring-functions/duration)
