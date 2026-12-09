"""Authenticated text-only OpenAI facade for the isolated qualification sandbox."""
import hmac
import http.client
import json
import os
from pathlib import Path
import signal
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.metadata import PackageNotFoundError, version

MODEL = "Qwen/Qwen4-35B-A3B-FP8"
REVISION = "4d35041fcd017a5608bd83bb65388757919d029c"
FOCUSED = os.environ.get("EVENTIQ_GATEWAY_FOCUSED") == "1"
HOSTED = os.environ.get("PLANCODA_HOSTED_GATEWAY") == "1"
DIAGNOSTICS = os.environ.get("PLANCODA_QWEN_DIAGNOSTICS") == "1"
BUFFERED = os.environ.get("PLANCODA_BUFFERED_QUALIFICATION") == "1"
CONTEXT_LIMIT = 32768 if FOCUSED else 16384
STRUCTURED_BACKEND = "xgrammar" if FOCUSED or DIAGNOSTICS else "auto"
ROLE_TOKEN_LIMITS = {"mastermind": 4096, "draft": 8192, "repair": 4096, "devil": 4096, "scope-objective": 4096}
TOKEN_LIMIT = max(ROLE_TOKEN_LIMITS.values()) if DIAGNOSTICS else 16384 if FOCUSED else 6144
REQUEST_LIMIT = int(os.environ.get("EVENTIQ_GATEWAY_REQUEST_LIMIT", "15"))
if REQUEST_LIMIT not in (5, 10, 15):
    raise RuntimeError("Invalid isolated qualification request limit.")
KEY = os.environ.pop("EVENTIQ_GATEWAY_KEY")
WEIGHTS = Path("/weights") / REVISION
COUNTER = threading.Lock()
GENERATION = threading.Lock()
metrics = {
    "attempts": 0, "upstreamResponses": 0, "transportFailures": 0,
    "upstreamStatuses": {}, "tokenUsageReports": 0, "reasoningTokenReports": 0,
    "promptTokens": 0, "completionTokens": 0, "reasoningTokens": 0,
}


def installed_version(package):
    try:
        return version(package)
    except PackageNotFoundError:
        return None


ENGINE = {
    "model": MODEL, "checkpointRevision": REVISION,
    "vllmVersion": installed_version("vllm"), "xgrammarVersion": installed_version("xgrammar"),
    "contextTokens": CONTEXT_LIMIT, "completionTokens": TOKEN_LIMIT, "structuredBackend": STRUCTURED_BACKEND,
    "reasoningParser": "qwen4", "reasoningField": "reasoning_effort", "thinkingField": "thinking_token_budget",
    "streams": DIAGNOSTICS and not BUFFERED, "compactJson": DIAGNOSTICS,
    "deliveryMode": "buffered" if BUFFERED else "streaming" if DIAGNOSTICS else "buffered",
    "roleCompletionTokens": ROLE_TOKEN_LIMITS if DIAGNOSTICS else None,
}


def validate_request(body):
    if not isinstance(body, dict) or body.get("model") != MODEL or type(body.get("stream", False)) is not bool or body.get("n", 1) != 1:
        raise ValueError()
    streaming = body.get("stream", False)
    if FOCUSED and DIAGNOSTICS and (BUFFERED or not HOSTED) and streaming == BUFFERED:
        raise ValueError()
    if streaming and (not DIAGNOSTICS or body.get("stream_options") != {"include_usage": True}):
        raise ValueError()
    if not streaming and "stream_options" in body:
        raise ValueError()
    messages = body.get("messages")
    if not isinstance(messages, list) or not messages or any(not isinstance(item, dict) or not isinstance(item.get("content"), str) for item in messages):
        raise ValueError()
    cap = body.get("max_completion_tokens")
    if type(cap) is not int or not 1 <= cap <= TOKEN_LIMIT or "max_tokens" in body or "min_tokens" in body:
        raise ValueError()
    effort = body.get("reasoning_effort")
    if effort not in ("none", "low", "high", "xhigh"):
        raise ValueError()
    thinking = body.get("thinking_token_budget")
    if thinking is not None and (type(thinking) is not int or not 256 <= thinking <= cap - 1024):
        raise ValueError()
    if any(key in body for key in ("tools", "chat_template", "chat_template_kwargs", "media_io_kwargs", "structured_outputs")):
        raise ValueError()
    if FOCUSED or DIAGNOSTICS:
        response_format = body.get("response_format")
        schema = response_format.get("json_schema") if isinstance(response_format, dict) and response_format.get("type") == "json_schema" else None
        if not isinstance(schema, dict) or schema.get("strict") is not True or not isinstance(schema.get("schema"), dict):
            raise ValueError()
        if DIAGNOSTICS:
            name = schema.get("name")
            role = name.removeprefix("plancoda_").removesuffix("_fields") if isinstance(name, str) and name.startswith("plancoda_") else ""
            role_limit = ROLE_TOKEN_LIMITS.get(role)
            if role_limit is None or cap > role_limit:
                raise ValueError()
            if role in ("draft", "repair"):
                if effort not in ("low", "high") or thinking not in (768, 1024, 1536, 2048):
                    raise ValueError()
            elif effort != "high" or thinking != 2048:
                raise ValueError()
        else:
            expected_budget = {"high": 2048, "low": 768}.get(effort)
            if expected_budget is None or thinking != expected_budget:
                raise ValueError()
    return streaming


def record_upstream(status, data):
    usage = None
    if 200 <= status < 300 and data:
        try:
            upstream_body = json.loads(data)
            usage = upstream_body.get("usage") if isinstance(upstream_body, dict) else None
        except ValueError:
            pass
    with COUNTER:
        metrics["upstreamResponses"] += 1
        statuses = metrics["upstreamStatuses"]
        statuses[str(status)] = statuses.get(str(status), 0) + 1
        if not isinstance(usage, dict):
            return
        prompt = usage.get("prompt_tokens")
        completion = usage.get("completion_tokens")
        if type(prompt) is int and prompt >= 0 and type(completion) is int and completion >= 0:
            metrics["tokenUsageReports"] += 1
            metrics["promptTokens"] += prompt
            metrics["completionTokens"] += completion
        details = usage.get("completion_tokens_details")
        reasoning = details.get("reasoning_tokens") if isinstance(details, dict) else None
        if type(reasoning) is int and reasoning >= 0:
            metrics["reasoningTokenReports"] += 1
            metrics["reasoningTokens"] += reasoning


class Gateway(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def json(self, status, body):
        self.reply(status, json.dumps(body).encode())

    def reply(self, status, data):
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def authenticate(self):
        if hmac.compare_digest(self.headers.get("Authorization", ""), f"Bearer {KEY}"):
            return True
        self.json(401, {"error": {"message": "Authorization required"}})
        return False

    def stream_response(self, response):
        self.send_response(response.status)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache, no-transform")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        usage = None
        sent = 0
        try:
            while line := response.readline(65_537):
                sent += len(line)
                # Streaming envelopes repeat IDs and metadata for each generated token.
                if len(line) > 65_536 or sent > 16_777_216:
                    return
                if line.startswith(b"data:") and b'"usage"' in line:
                    try:
                        frame = json.loads(line[5:])
                        if isinstance(frame, dict) and isinstance(frame.get("usage"), dict):
                            usage = frame["usage"]
                    except ValueError:
                        pass
                self.wfile.write(line)
                self.wfile.flush()
        except (OSError, http.client.HTTPException):
            with COUNTER:
                metrics["transportFailures"] += 1
        finally:
            record_upstream(response.status, json.dumps({"usage": usage}) if usage is not None else None)

    def upstream(self, method, path, body=None, streaming=False):
        client = http.client.HTTPConnection("127.0.0.1", 8081, timeout=(95 if HOSTED else 160) if body else 3)
        try:
            client.request(method, path, body=body, headers={"Content-Type": "application/json", "Accept": "text/event-stream" if streaming else "application/json"})
            response = client.getresponse()
            if streaming and 200 <= response.status < 300 and response.getheader("Content-Type", "").startswith("text/event-stream"):
                self.stream_response(response)
                return
            data = response.read(1_000_001)
            if method == "POST":
                record_upstream(response.status, data if len(data) <= 1_000_000 else None)
            if len(data) > 1_000_000:
                self.json(502, {"error": {"message": "Response exceeded the qualification limit"}})
            else:
                if BUFFERED and method == "POST" and 200 <= response.status < 300:
                    # Return a single native JSON envelope; never forward private reasoning text.
                    try:
                        packet = json.loads(data)
                        for choice in packet.get("choices", []):
                            message = choice.get("message", {})
                            message.pop("reasoning", None)
                            message.pop("reasoning_content", None)
                        data = json.dumps(packet, separators=(",", ":")).encode()
                    except (ValueError, TypeError, AttributeError):
                        self.json(502, {"error": {"message": "Invalid buffered model response"}})
                        return
                self.reply(response.status, data)
        except (OSError, http.client.HTTPException):
            if method == "POST":
                with COUNTER:
                    metrics["transportFailures"] += 1
            self.json(503, {"error": {"message": "The model server is not ready"}})
        finally:
            client.close()

    def do_GET(self):
        if not self.authenticate():
            return
        if self.path == "/v1/models":
            self.upstream("GET", self.path)
        elif self.path == "/qualification/status":
            with COUNTER:
                snapshot = {**metrics, "limit": REQUEST_LIMIT, "engine": ENGINE, "upstreamStatuses": dict(metrics["upstreamStatuses"])}
            self.json(200, snapshot)
        else:
            self.json(404, {"error": {"message": "Route unavailable"}})

    def do_POST(self):
        if not self.authenticate():
            return
        if self.path != "/v1/chat/completions":
            self.json(404, {"error": {"message": "Route unavailable"}})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 1 <= length <= 170_000:
                raise ValueError()
            data = self.rfile.read(length)
            streaming = validate_request(json.loads(data))
        except (ValueError, TypeError):
            self.json(400, {"error": {"message": "Use the pinned model, text input, supported effort, and bounded completion tokens"}})
            return
        if HOSTED and not GENERATION.acquire(blocking=False):
            self.json(429, {"error": {"message": "The planning engine is busy"}})
            return
        try:
            with COUNTER:
                if metrics["attempts"] >= REQUEST_LIMIT:
                    self.json(429, {"error": {"message": "The container attempt ceiling has been reached"}})
                    return
                metrics["attempts"] += 1
            self.upstream("POST", self.path, data, streaming)
        finally:
            if HOSTED:
                GENERATION.release()


def wait_for_engine(engine):
    stop_at = time.monotonic() + 225
    while time.monotonic() < stop_at and engine.poll() is None:
        connection = http.client.HTTPConnection("127.0.0.1", 8081, timeout=2)
        try:
            connection.request("GET", "/v1/models")
            response = connection.getresponse()
            if response.status == 200 and any(row.get("id") == MODEL and row.get("max_model_len") == CONTEXT_LIMIT
                                               for row in json.loads(response.read()).get("data", [])):
                return
        except (OSError, ValueError, http.client.HTTPException):
            pass
        finally:
            connection.close()
        time.sleep(2)
    raise RuntimeError("The model did not reach readiness before the hosted startup timeout.")


def main():
    marker = json.loads((WEIGHTS / ".verified.json").read_text())
    if marker.get("revision") != REVISION or not (WEIGHTS / "config.json").is_file():
        raise SystemExit("Checkpoint verification marker does not match the pinned weights.")
    structured_flags = ["--structured-outputs-config", json.dumps({"backend": "xgrammar", "disable_any_whitespace": True})] if DIAGNOSTICS else ["--structured-outputs-config.backend", STRUCTURED_BACKEND]
    engine = subprocess.Popen([
        "vllm", "serve", str(WEIGHTS), "--host", "127.0.0.1", "--port", "8081",
        "--served-model-name", MODEL, "--trust-remote-code", "--reasoning-parser", "qwen4",
        "--reasoning-config", '{"reasoning_start_str":"<think>","reasoning_end_str":"</think>"}',
        "--tensor-parallel-size", "1", "--max-model-len", str(CONTEXT_LIMIT), "--max-num-seqs", "1",
        *structured_flags,
        "--gpu-memory-utilization", "0.85", "--disable-flashinfer-autotune",
        "--attention-config.indexer_kv_dtype", "fp8", "--kv-cache-dtype", "nvfp4",
        "--no-enable-prefix-caching", "--limit-mm-per-prompt", '{"image":0,"video":0}',
    ])
    signal.signal(signal.SIGTERM, lambda *_: exit(0))
    try:
        if HOSTED:
            wait_for_engine(engine)
        with ThreadingHTTPServer(("0.0.0.0", 8080), Gateway) as gateway:
            def watchdog():
                engine.wait()
                gateway.shutdown()
            threading.Thread(target=watchdog, daemon=True).start()
            gateway.serve_forever()
    finally:
        if engine.poll() is None:
            engine.terminate()
            try:
                engine.wait(timeout=5)
            except subprocess.TimeoutExpired:
                engine.kill()
                engine.wait()


if __name__ == "__main__":
    main()
