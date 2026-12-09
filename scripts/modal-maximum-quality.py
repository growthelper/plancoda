"""Start one separately authorized sandbox and test it through the real localhost brief form."""
import argparse
from datetime import datetime, timezone
from decimal import Decimal
from hashlib import sha256
from http.client import HTTPException
import json
import os
from pathlib import Path
import secrets
import signal
import subprocess
import threading
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
PROFILE = json.loads((ROOT / "scripts/maximum-quality.json").read_text())
REVISION = PROFILE["checkpointRevision"]
VOLUME = "qwen4-35b-a3b-fp8-4d35041"
IMAGE = "vllm/vllm-openai@sha256:5db74326d369be645e368454e81e0fd46e5bc0b383996254838bd776ebcd88ae"
GPU = "RTX-PRO-6000"
CPU_CORES, RAM_GIB = 4, 64
SESSION = PROFILE["sessionSeconds"]
MIN_OPERATION = SESSION - sum(PROFILE[key] for key in ("startupSeconds", "handoffSeconds", "teardownSeconds", "localVerificationSeconds"))
COMPUTE = SESSION * (Decimal("0.000942") + CPU_CORES * Decimal("0.00003942") + RAM_GIB * Decimal("0.00000667"))
GROSS_LIMIT = Decimal("2.50")
# Published files at the exact pinned revision, compared against the cached volume.
METADATA = {
    "config.json": "fd8c8182b75563f52bec557fabaa54b451dbb2a34ae80e2d641cf1c3ea51e70f",
    "generation_config.json": "fd7aeda4b1c5c23c80381ab32a06bde66a1da9a0266a3ae75eff7395c83a09fc",
    "tokenizer_config.json": "905ca410d792e6ac350c8b3047f49ea51ab5e9a2e83f054226a68cf458112d15",
    "tokenization_qwen4.py": "ce4252e2cbc736892abbb28b20270c3aa72246c42699367d926de1128e6eaa18",
}


def write_report(path, report):
    tmp = path.with_suffix(".tmp")
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as file:
        json.dump(report, file, indent=2)
        file.write("\n")
    tmp.replace(path)


def get(tunnel, path, key=None):
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    with urlopen(Request(tunnel + path, headers=headers), timeout=4) as response:
        return json.load(response)


def browser_env(base, key, cutoff, journal):
    env = {
        "AI_PROVIDER": "openai-compatible", "AI_MODEL": PROFILE["model"], "AI_ENABLED": "true",
        "AI_BASE_URL": base, "AI_API_KEY": key, "AI_EVIDENCE_SOURCE": "", "AI_MODAL_PROXY_KEY": "", "AI_MODAL_PROXY_SECRET": "",
        "AI_STREAM_OUTPUT": "false", "AI_REASONING_FIELD": "chat_template_kwargs", "AI_RESPONSE_FORMAT": "json_schema",
        "AI_MAX_COMPLETION_TOKENS": str(PROFILE["completionTokens"]), "PLAN_DEADLINE_MS": "",
        "PLANCODA_INFERENCE_PROFILE": "maximum-quality", "PLANCODA_MODEL_EVIDENCE_PATH": str(journal),
        "PLANCODA_LIVE_UNTIL": cutoff, "NEXT_TELEMETRY_DISABLED": "1",
    }
    for role in ("MASTERMIND", "WORKHORSE", "DEVIL"):
        env[f"AI_{role}_EFFORT"] = PROFILE["effort"]
        env[f"AI_{role}_REASONING_TOKENS"] = str(PROFILE["thinkingTokens"])
    for stage in ("MASTERMIND", "DRAFT", "REPAIR", "DEVIL"):
        env[f"AI_{stage}_MAX_COMPLETION_TOKENS"] = str(PROFILE["completionTokens"])
    return {**os.environ, **env}


def run_browser(command, timeout, env=None):
    child = subprocess.Popen(command, cwd=ROOT, env=env, start_new_session=True)
    try:
        return child.wait(timeout=timeout)
    finally:
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGTERM)
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()


def summarize_gpu(log):
    samples = []
    if log.exists():
        with log.open() as lines:
            for line in lines:
                columns = [column.strip() for column in line.split(",")]
                if len(columns) == 6 and columns[1].startswith("NVIDIA") and all(value.isdecimal() for value in columns[2:5]):
                    samples.append(tuple(map(int, columns[2:5])))
    if not samples:
        return None
    return {"sampleCount": len(samples), "totalMiB": samples[0][0], "peakUsedMiB": max(row[1] for row in samples),
            "peakUtilizationPct": max(row[2] for row in samples)}


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--describe", action="store_true")
    action.add_argument("--execute-authorized", action="store_true")
    parser.add_argument("--gross-limit-usd", type=Decimal)
    parser.add_argument("--brief", type=Path)
    parser.add_argument("--report-dir", type=Path)
    args = parser.parse_args()
    proposal = {
        "profile": PROFILE, "gpu": GPU, "allocations": 1, "allocationRetries": 0,
        "browserSubmissions": 1, "browserReruns": 0,
        "cpuCores": CPU_CORES, "ramGiB": RAM_GIB, "minimumOperationSeconds": MIN_OPERATION, "sandboxSeconds": SESSION,
        "maxComputeUsdAtPublishedRates": str(COMPUTE), "grossAuthorizationUsd": str(GROSS_LIMIT),
        "egressRateUsdPerGiB": "0.04", "existingCheckpointStorage": True,
        "sizing": {
            "run12StartupSeconds": 155.803,
            "run12ShortDecodeTokensPerSecond": [134.6, 149.4],
            "threeFullCompletionsSecondsAtRun12Rate": [round(3 * PROFILE["completionTokens"] / tps, 1) for tps in (149.4, 134.6)],
            "usesSharedDeadline": True,
            "run12DeviceGiB": 95.03, "run12BaseAndPeakGiB": 36.49 + 1.07 + 0.08,
            "estimatedSingleSequenceKvGiB": round(42.41 * PROFILE["contextTokens"] / 4_841_472, 2),
            "vllmGpuMemoryUtilizationTarget": 0.85,
        },
    }
    if args.describe:
        print(json.dumps(proposal, indent=2))
        return 0
    if args.gross_limit_usd != GROSS_LIMIT or not args.brief or not args.report_dir:
        parser.error("Execution requires explicit approval of the $2.50 gross ceiling, the held-out brief and a new private report directory.")
    if COMPUTE + Decimal("0.01") >= GROSS_LIMIT:
        parser.error("The estimate exceeds the approved ceiling.")
    directory = args.report_dir.resolve()
    if not directory.is_relative_to(ROOT / ".eventiq-local"):
        parser.error("Put live evidence in the repository's ignored .eventiq-local directory.")
    directory.mkdir(parents=True, mode=0o700, exist_ok=False)
    brief = args.brief.resolve(strict=True)
    browser = ["node", "--import", "tsx", "scripts/maximum-quality-browser.ts", str(brief), str(directory)]
    if run_browser(browser + ["--prepare"], timeout=90):
        raise RuntimeError("The localhost browser preflight did not pass.")
    import modal
    volume = modal.Volume.from_name(VOLUME, environment_name="main", version=2)
    read = lambda name: b"".join(volume.read_file(f"{REVISION}/{name}"))
    if json.loads(read(".verified.json")).get("revision") != REVISION:
        raise RuntimeError("The exact cached checkpoint is unavailable.")
    for name, digest in METADATA.items():
        if sha256(read(name)).hexdigest() != digest:
            raise RuntimeError(f"Cached {name} differs from the published revision.")
    app = modal.App("plancoda-maximum-quality")
    image = modal.Image.from_registry(IMAGE).entrypoint(["/usr/bin/env"])
    image = image.add_local_file(str(ROOT / "scripts/modal-eventiq-gateway.py"), "/opt/eventiq/gateway.py")
    image = image.add_local_file(str(ROOT / "scripts/maximum-quality.json"), "/opt/eventiq/maximum-quality.json")
    key = secrets.token_urlsafe(40)
    env = {"EVENTIQ_GATEWAY_KEY": key, "EVENTIQ_GATEWAY_REQUEST_LIMIT": str(PROFILE["attempts"]),
           "PLANCODA_BUFFERED_QUALIFICATION": "1", "PLANCODA_INFERENCE_PROFILE": "maximum-quality"}
    sandbox = tunnel = None
    threads = []
    report = {**proposal, "startedAt": datetime.now(timezone.utc).isoformat(), "meteredCostUsd": None}
    allocation = directory / "allocation.json"
    status_path = "/qualification/status"
    def interrupt(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, interrupt)

    def drain(stream, path):
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as file:
            for line in stream:
                file.write(line.replace(key, "[redacted]"))
                file.flush()

    with app.run(environment_name="main"):
        start = time.monotonic()
        cutoff = datetime.fromtimestamp(time.time() + SESSION - PROFILE["teardownSeconds"], timezone.utc).isoformat()
        try:
            sandbox = modal.Sandbox.create("python3", "-u", "/opt/eventiq/gateway.py", app=app, image=image,
                gpu=GPU, timeout=SESSION, cpu=(CPU_CORES, CPU_CORES), memory=(RAM_GIB * 1024, RAM_GIB * 1024),
                encrypted_ports=[8080], volumes={"/weights": volume.with_mount_options(read_only=True)},
                secrets=[modal.Secret.from_dict(env)], tags={"workload": "plancoda-maximum-quality"})
            report["sandboxId"] = sandbox.object_id
            write_report(allocation, report)
            for stream, name in ((sandbox.stdout, "engine-gpu.stdout.log"), (sandbox.stderr, "engine.stderr.log")):
                thread = threading.Thread(target=drain, args=(stream, directory / name), daemon=True)
                thread.start()
                threads.append(thread)
            tunnel = sandbox.tunnels(timeout=75)[8080].url.rstrip("/")
            while time.monotonic() - start < PROFILE["startupSeconds"]:
                if sandbox.poll() is not None:
                    raise RuntimeError("The serving sandbox ended before it passed startup verification.")
                try:
                    status = get(tunnel, status_path, key)
                    if status["engine"]["ready"]:
                        report["engine"] = status["engine"]
                        break
                except (OSError, HTTPException):
                    pass
                time.sleep(2)
            else:
                raise RuntimeError("The maximum-quality engine did not pass verification within the startup window.")
            try:
                get(tunnel, status_path)
            except HTTPError as error:
                if error.code != 401:
                    raise RuntimeError("The gateway did not confirm bearer authentication.") from None
            else:
                raise RuntimeError("The gateway exposed an unauthenticated endpoint.")
            report["readyAfterSeconds"] = round(time.monotonic() - start, 3)
            write_report(allocation, report)
            remaining = SESSION - PROFILE["teardownSeconds"] - (time.monotonic() - start)
            if remaining < MIN_OPERATION + PROFILE["localVerificationSeconds"] + PROFILE["handoffSeconds"]:
                raise RuntimeError("The session cannot fit the minimum shared browser operation window.")
            report["browserExitCode"] = run_browser(browser, timeout=remaining,
                env=browser_env(tunnel + "/v1", key, cutoff, directory / "attempts.ndjson"))
        except (Exception, KeyboardInterrupt) as error:
            message = str(error).replace(key, "[redacted]")
            if tunnel:
                message = message.replace(tunnel, "[redacted endpoint]")
            report["launchFailure"] = {"type": type(error).__name__, "message": message}
        finally:
            try:
                if tunnel:
                    try:
                        report["gateway"] = get(tunnel, status_path, key)
                    except (OSError, HTTPException, ValueError):
                        report["gatewayUnavailableAtTeardown"] = True
            finally:
                if sandbox:
                    try:
                        if sandbox.poll() is None:
                            sandbox.terminate(wait=True)
                        report["terminationConfirmed"] = sandbox.poll() is not None
                    except Exception as error:
                        report["terminationConfirmed"] = False
                        report["teardownError"] = type(error).__name__
                report["finishedAt"] = datetime.now(timezone.utc).isoformat()
                report["elapsedSeconds"] = round(time.monotonic() - start, 3)
                for thread in threads:
                    thread.join(timeout=2)
                report["gpuSamples"] = summarize_gpu(directory / "engine-gpu.stdout.log")
                write_report(allocation, report)
    return 0 if report.get("browserExitCode") == 0 and report.get("terminationConfirmed") and report["gpuSamples"] else 1


if __name__ == "__main__":
    raise SystemExit(run())
