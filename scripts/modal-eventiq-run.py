"""One already-authorized sandbox, verified weights read-only, teardown upon exit."""
import argparse
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
import json
import os
from pathlib import Path
import secrets
import subprocess
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
MODEL = "Qwen/Qwen4-35B-A3B-FP8"
REVISION = "4d35041fcd017a5608bd83bb65388757919d029c"
VOLUME = "qwen4-35b-a3b-fp8-4d35041"
IMAGE = "vllm/vllm-openai@sha256:5db74326d369be645e368454e81e0fd46e5bc0b383996254838bd776ebcd88ae"
APP = "eventiq-qwen4-qualification"
SECONDS = 900
PORT = 8080
FOCUSED_PROFILE = json.loads((ROOT / "scripts/focused-qualification.json").read_text())
TEARDOWN_SECONDS = FOCUSED_PROFILE["teardownSeconds"]
HANDOFF_SECONDS = FOCUSED_PROFILE["launcherHandoffSeconds"]
ROLE_LIMITS = {role: settings["tokens"] for role, settings in FOCUSED_PROFILE["stages"].items()}
STAGE_SECONDS = {role: settings["seconds"] for role, settings in FOCUSED_PROFILE["stages"].items()}
VERIFY_SECONDS = FOCUSED_PROFILE["localVerificationSeconds"]
CREATE_SECONDS = STAGE_SECONDS["mastermind"] + STAGE_SECONDS["draft"] + STAGE_SECONDS["devil"] + VERIFY_SECONDS
RECOVER_SECONDS = STAGE_SECONDS["mastermind"] + STAGE_SECONDS["repair"] + 2 * STAGE_SECONDS["devil"] + VERIFY_SECONDS


def private_json(path, data):
    raw = (json.dumps(data, indent=2) + "\n").encode()
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as file:
        file.write(raw)


def configure(path, values):
    lines = path.read_text().splitlines() if path.exists() else []
    kept = [line for line in lines if line.strip().partition("=")[0] not in values]
    content = "\n".join([*kept, *[f"{key}={value}" for key, value in values.items()]]) + "\n"
    temp = path.with_name(path.name + ".eventiq.tmp")
    with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as file:
        file.write(content)
    temp.replace(path)


def request(url, key=None, timeout=4):
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    with urlopen(Request(url, headers=headers), timeout=timeout) as response:
        return json.load(response)


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument("--authorized-900s-15-attempts", action="store_true")
    parser.add_argument("--execute-authorized", action="store_true")
    parser.add_argument("--describe", action="store_true")
    parser.add_argument("--scope", choices=("full", "catalog-recovery", "creation-only"), default="full")
    parser.add_argument("--max-seconds", type=int)
    parser.add_argument("--gross-limit-usd")
    parser.add_argument("--compact-reasoning", action="store_true")
    parser.add_argument("--qwen-diagnostics", action="store_true")
    parser.add_argument("--buffered", action="store_true", help="Use one complete JSON response per call in creation-only qualification.")
    parser.add_argument("--report-dir", type=Path)
    args = parser.parse_args()
    creation_only = args.scope == "creation-only"
    focused = args.scope != "full"
    buffered = args.buffered
    if buffered and not creation_only:
        raise SystemExit("Buffered qualification is restricted to creation-only scope.")
    if args.qwen_diagnostics and not focused:
        raise SystemExit("The diagnostics profile requires a focused qualification scope.")
    max_seconds = 360 if creation_only else 480 if focused else SECONDS
    limit = 5 if creation_only else 10 if focused else 15
    max_spend = Decimal("0.97" if creation_only else "1.29" if focused else "2.50")
    recovery_seconds = 0 if creation_only else RECOVER_SECONDS
    reserved_seconds = CREATE_SECONDS + recovery_seconds
    context_tokens = 32768 if focused else 16384
    completion_tokens = max(ROLE_LIMITS.values()) if focused else 6144
    backend = "xgrammar" if focused else "auto"
    workhorse_effort = "high" if creation_only else "low"
    workhorse_thinking = 1536 if creation_only else 768 if focused or args.compact_reasoning else 1024
    try:
        ceiling = Decimal(args.gross_limit_usd) if args.gross_limit_usd is not None else max_spend
    except InvalidOperation:
        raise SystemExit("Invalid total gross cost ceiling.") from None
    configured_seconds = args.max_seconds if args.max_seconds is not None else max_seconds
    worst_compute = (Decimal("3.3912") + 4 * Decimal("0.141912") + 64 * Decimal("0.024012")) * Decimal("1.75") * configured_seconds / 3600
    if not 300 <= configured_seconds <= max_seconds or not ceiling.is_finite() or not worst_compute <= ceiling <= max_spend:
        raise SystemExit("The resource bound is outside the stated qualification ceiling.")
    startup_limit = min(255, configured_seconds - TEARDOWN_SECONDS - HANDOFF_SECONDS - reserved_seconds) if focused else 255
    if args.describe:
        print(json.dumps({"scope": args.scope, "maximum_model_attempts": limit, "timeout_seconds": configured_seconds,
                          "conservative_compute_usd": str(worst_compute), "spending_ceiling_usd": str(ceiling),
                          "gpu": "RTX-PRO-6000", "cpu_cores": 4, "memory_gib": 64, "context_tokens": context_tokens,
                          "completion_tokens": completion_tokens, "structured_backend": backend,
                          "qwen_diagnostics": focused, "response_delivery": "buffered" if buffered or not focused else "streaming", "executed": False,
                          "workhorse_effort": workhorse_effort, "workhorse_thinking_tokens": workhorse_thinking,
                          **({"role_completion_tokens": ROLE_LIMITS, "stage_windows_seconds": STAGE_SECONDS,
                              "creation_seconds": CREATE_SECONDS, "recovery_seconds": recovery_seconds,
                              "operation_ceiling_seconds": FOCUSED_PROFILE["operationSeconds"],
                              "teardown_seconds": TEARDOWN_SECONDS, "handoff_seconds": HANDOFF_SECONDS,
                              "latest_readiness_seconds": startup_limit} if focused else {})}, indent=2))
        return 0
    if not (args.execute_authorized or (not focused and args.authorized_900s_15_attempts)) or args.report_dir is None:
        raise SystemExit("The bounded launcher requires separate spending authorization and a private report directory.")
    import modal
    directory = args.report_dir.resolve()
    directory.mkdir(mode=0o700, parents=True, exist_ok=False)
    report_path = directory / "allocation.json"
    env_file = ROOT / ".env.local"
    run_tag = f"eventiq-initial-{secrets.token_hex(5)}"
    stamp = lambda: datetime.now(timezone.utc).isoformat()
    properties = {
        "app": APP, "run_tag": run_tag, "model": MODEL, "timeout_seconds": configured_seconds,
        "model_attempt_ceiling": limit, "scope": args.scope, "gpu": "RTX-PRO-6000", "cpu_cores_limit": 4,
        "memory_gib_limit": 64, "gross_cost_ceiling_usd": str(ceiling), "conservative_compute_bound_usd": str(worst_compute), "paid_overage_limit_usd": "0",
        "context_tokens": context_tokens, "completion_tokens": completion_tokens, "structured_backend": backend,
        "started_at": stamp(), "metered_cost_usd": None,
        "response_delivery": "buffered" if buffered or not focused else "streaming",
        "workhorse_effort": workhorse_effort, "workhorse_thinking_tokens": workhorse_thinking,
    }
    private_json(report_path, properties)
    volume = modal.Volume.from_name(VOLUME, environment_name="main", version=2)
    seal = json.loads(b"".join(volume.read_file(f"{REVISION}/.verified.json")))
    if seal.get("revision") != REVISION:
        raise SystemExit("Cached checkpoint seal does not match.")
    if focused:
        model_config = json.loads(b"".join(volume.read_file(f"{REVISION}/config.json")))
        generation_config = json.loads(b"".join(volume.read_file(f"{REVISION}/generation_config.json")))
        if (model_config.get("text_config", model_config).get("max_position_embeddings", 0) < context_tokens or
                generation_config.get("max_new_tokens", completion_tokens) < completion_tokens):
            raise SystemExit("The sealed checkpoint configuration does not support the proposed context and completion limits.")
    # Modal's default image platform is linux/amd64, including from this ARM workstation.
    image = modal.Image.from_registry(IMAGE).entrypoint(["/usr/bin/env"])
    image = image.add_local_file(str(ROOT / "scripts/modal-eventiq-gateway.py"), "/opt/eventiq/gateway.py")
    key = secrets.token_urlsafe(40)
    started = time.monotonic()
    env_values = {
        "AI_PROVIDER": "openai-compatible", "AI_STREAM_OUTPUT": "true" if focused and not buffered else "false",
        "AI_BASE_URL": "", "AI_API_KEY": "", "AI_MODEL": MODEL, "AI_ENABLED": "false",
        "AI_MASTERMIND_EFFORT": "high", "AI_WORKHORSE_EFFORT": workhorse_effort, "AI_DEVIL_EFFORT": "high",
        "AI_REASONING_FIELD": "reasoning_effort", "AI_RESPONSE_FORMAT": "json_schema",
        "AI_MAX_COMPLETION_TOKENS": str(completion_tokens), "AI_MASTERMIND_REASONING_TOKENS": "3072",
        "AI_WORKHORSE_REASONING_TOKENS": str(workhorse_thinking), "AI_DEVIL_REASONING_TOKENS": "3072",
    }
    if focused or args.compact_reasoning:
        env_values.update(AI_MASTERMIND_REASONING_TOKENS="2048", AI_DEVIL_REASONING_TOKENS="2048")
    if focused:
        env_values.update({f"AI_{role.upper()}_MAX_COMPLETION_TOKENS": str(ROLE_LIMITS[role])
                           for role in ("mastermind", "draft", "repair", "devil")})
    app = modal.App(APP)
    sandbox = None
    child = None
    tunnel = None
    wrote_endpoint = False
    log_threads = []
    try:
        with app.run(environment_name="main"):
            try:
                sandbox = modal.Sandbox.create(
                    "python3", "-u", "/opt/eventiq/gateway.py", app=app, image=image, gpu="RTX-PRO-6000",
                    cpu=(4, 4), memory=(65536, 65536), timeout=configured_seconds, encrypted_ports=[PORT],
                    volumes={"/weights": volume.with_mount_options(read_only=True)},
                    secrets=[modal.Secret.from_dict({"EVENTIQ_GATEWAY_KEY": key, "EVENTIQ_GATEWAY_REQUEST_LIMIT": str(limit),
                                                    "EVENTIQ_GATEWAY_FOCUSED": "1" if focused else "0",
                                                    "PLANCODA_QWEN_DIAGNOSTICS": "1" if focused else "0",
                                                     "PLANCODA_BUFFERED_QUALIFICATION": "1" if buffered else "0"})],
                    tags={"workload": "eventiq-qualification", "eventiq_run": run_tag},
                )
                properties["sandbox_id"] = sandbox.object_id
                properties["app_id"] = app.app_id
                private_json(report_path, properties)
                print("Isolated Modal sandbox started.", flush=True)
                def drain(stream, name):
                    with os.fdopen(os.open(directory / name, os.O_WRONLY | os.O_CREAT, 0o600), "w") as file:
                        for line in stream:
                            file.write(line.replace(key, "[withheld]"))
                            file.flush()
                for stream, name in ((sandbox.stdout, "engine.stdout.log"), (sandbox.stderr, "engine.stderr.log")):
                    thread = threading.Thread(target=drain, args=(stream, name), daemon=True)
                    log_threads.append(thread)
                    thread.start()
                tunnel = sandbox.tunnels(timeout=75)[PORT].url.rstrip("/")
                ready = False
                while time.monotonic() - started < startup_limit:
                    if sandbox.poll() is not None:
                        raise RuntimeError("Sandbox ended before the model became ready.")
                    try:
                        model_list = request(tunnel + "/v1/models", key)
                        served = next((item for item in model_list.get("data", []) if item.get("id") == MODEL), None)
                        if served is not None and focused and served.get("max_model_len") != context_tokens:
                            properties["reported_context_tokens"] = served.get("max_model_len")
                            raise RuntimeError("The served model did not advertise the required context limit.")
                        ready = served is not None
                        if ready:
                            break
                    except (URLError, TimeoutError, ValueError):
                        pass
                    time.sleep(2)
                if not ready:
                    raise RuntimeError("The exact model did not become ready in time.")
                try:
                    request(tunnel + "/v1/models")
                except HTTPError as error:
                    if error.code != 401:
                        raise RuntimeError("The endpoint did not confirm bearer authentication.") from None
                else:
                    raise RuntimeError("The endpoint accepted an unauthenticated request.")
                properties["ready_after_seconds"] = round(time.monotonic() - started, 3)
                if focused:
                    profile = request(tunnel + "/qualification/status", key)["engine"]
                    properties["engine_ready_profile"] = profile
                    if profile.get("completionTokens") != completion_tokens or profile.get("structuredBackend") != backend:
                        raise RuntimeError("The serving profile did not match the focused qualification plan.")
                    if (profile.get("streams") is not (not buffered) or profile.get("deliveryMode") != ("buffered" if buffered else "streaming") or
                            profile.get("compactJson") is not True or
                            profile.get("roleCompletionTokens") != ROLE_LIMITS or profile.get("reasoningParser") != "qwen4"):
                        raise RuntimeError("The serving profile did not match response delivery, fixed JSON, reasoning parser and role limits.")
                auth_values = {**env_values, "AI_BASE_URL": tunnel + "/v1", "AI_API_KEY": key, "AI_ENABLED": "true"}
                if not focused:
                    configure(env_file, auth_values)
                    wrote_endpoint = True
                remaining_seconds = configured_seconds - TEARDOWN_SECONDS - (time.monotonic() - started)
                if remaining_seconds <= 0 or (focused and (time.monotonic() - started > startup_limit or
                                                           remaining_seconds < reserved_seconds + HANDOFF_SECONDS)):
                    properties["qualification_skipped"] = ("Insufficient runtime for independently audited creation." if creation_only
                                                          else "Insufficient runtime for both independently audited operations.")
                    raise RuntimeError(properties["qualification_skipped"])
                print("Verified the exact served model and bearer authentication. Starting qualification.", flush=True)
                child = subprocess.Popen(
                    ["node", "--import", "tsx", "scripts/modal-qualify.ts"], cwd=ROOT,
                    env={**os.environ, **auth_values, "EVENTIQ_MODAL_QUALIFICATION": "authorized-single-sandbox",
                         "AI_MODAL_PROXY_KEY": "", "AI_MODAL_PROXY_SECRET": "",
                         "EVENTIQ_QUALIFICATION_SCOPE": args.scope,
                          "EVENTIQ_QUALIFICATION_BUFFERED": "1" if buffered else "0",
                         "EVENTIQ_QUALIFICATION_MAX_SECONDS": str(max(1, int(remaining_seconds))),
                         "EVENTIQ_QUALIFICATION_DEADLINE_EPOCH_MS": str(int((time.time() + remaining_seconds) * 1000)),
                         "EVENTIQ_ASSESSMENT_PATH": str(directory / "assessment.json")},
                )
                properties["qualification_exit_code"] = child.wait(timeout=remaining_seconds + 2)
            finally:
                if child is not None and child.poll() is None:
                    child.terminate()
                    try:
                        child.wait(timeout=4)
                    except subprocess.TimeoutExpired:
                        child.kill()
                if tunnel:
                    try:
                        properties["gateway"] = request(tunnel + "/qualification/status", key, timeout=2)
                    except (URLError, TimeoutError, ValueError):
                        properties["gateway_status_unavailable"] = True
                if sandbox is not None:
                    try:
                        sandbox.terminate(wait=True)
                        properties["termination_confirmed"] = sandbox.poll() is not None
                        print("Modal sandbox terminated.", flush=True)
                    except Exception as error:
                        properties["termination_confirmed"] = False
                        properties["teardown_error_class"] = type(error).__name__
                if wrote_endpoint:
                    configured = dict(
                        line.strip().split("=", 1) for line in env_file.read_text().splitlines()
                        if "=" in line and not line.lstrip().startswith("#")
                    ) if env_file.exists() else {}
                    if configured.get("AI_API_KEY") == key:
                        configure(env_file, env_values)
                elif not focused and not env_file.exists():
                    configure(env_file, env_values)
                properties["finished_at"] = stamp()
                properties["observed_elapsed_seconds"] = round(time.monotonic() - started, 3)
                private_json(report_path, properties)
                for thread in log_threads:
                    thread.join(timeout=1)
    except Exception as error:
        print(f"Qualification launcher ended ({type(error).__name__}). Inspect the local allocation and engine records.", flush=True)
        return 1
    return int(properties.get("qualification_exit_code", 1))


if __name__ == "__main__":
    raise SystemExit(run())
