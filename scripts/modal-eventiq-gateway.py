"""Authenticated text-only OpenAI facade for the isolated qualification sandbox."""
import hmac
import http.client
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import signal
import socket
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
MAXIMUM = os.environ.get("PLANCODA_INFERENCE_PROFILE") == "maximum-quality"
PROFILE = json.loads(Path(__file__).with_name("maximum-quality.json").read_text()) if MAXIMUM else None
CONTEXT_LIMIT = PROFILE["contextTokens"] if MAXIMUM else 32768 if FOCUSED else 16384
STRUCTURED_BACKEND = "xgrammar" if MAXIMUM or FOCUSED or DIAGNOSTICS else "auto"
ROLE_TOKEN_LIMITS = {"mastermind": 4096, "draft": 8192, "repair": 4096, "devil": 4096, "scope-objective": 4096}
TOKEN_LIMIT = PROFILE["completionTokens"] if MAXIMUM else max(ROLE_TOKEN_LIMITS.values()) if DIAGNOSTICS else 16384 if FOCUSED else 6144
REQUEST_LIMIT = int(os.environ.get("EVENTIQ_GATEWAY_REQUEST_LIMIT", "15"))
if REQUEST_LIMIT not in (5, 10, 15):
    raise RuntimeError("Invalid isolated qualification request limit.")
KEY = os.environ.pop("EVENTIQ_GATEWAY_KEY")
JOB_PATH = re.compile(r"/qualification/jobs/[0-9a-f-]{36}")
JOBS = {}
MAX_RESPONSE_BYTES = 32 * 1024 * 1024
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
if MAXIMUM:
    if REQUEST_LIMIT != PROFILE["attempts"] or not BUFFERED:
        raise RuntimeError("Maximum-quality requires the authorized buffered attempt limit.")
    ENGINE.update(deliveryMode="buffered-job", streams=False, compactJson=True, reasoningField="chat_template_kwargs",
                  thinkingTokens=PROFILE["thinkingTokens"], sessionSeconds=PROFILE["sessionSeconds"],
                  roleCompletionTokens=dict.fromkeys(ROLE_TOKEN_LIMITS, TOKEN_LIMIT), ready=False)


def validate_maximum_request(body):
    allowed = {"model", "stream", "max_completion_tokens", "thinking_token_budget",
               "chat_template_kwargs", "messages", "response_format"}
    if not isinstance(body, dict) or set(body) != allowed or body["model"] != MODEL or body["stream"] is not False:
        raise ValueError("Use the pinned model and buffered delivery with only the maximum-quality request fields.")
    for field, expected in (("max_completion_tokens", TOKEN_LIMIT), ("thinking_token_budget", PROFILE["thinkingTokens"])):
        if type(body[field]) is not int or body[field] != expected:
            raise ValueError(f"{field} must be exactly {expected}.")
    if body["chat_template_kwargs"] != {"reasoning_effort": PROFILE["effort"], "enable_thinking": True}:
        raise ValueError("Use the pinned XHIGH native chat template settings.")
    messages = body["messages"]
    if (not isinstance(messages, list) or len(messages) != 2 or
        any(not isinstance(item, dict) or set(item) != {"role", "content"} or item["role"] != role or
            not isinstance(item["content"], str) for role, item in zip(("system", "user"), messages))):
        raise ValueError("Send exactly one text system message and one text user message.")
    fmt = body["response_format"]
    schema = fmt.get("json_schema") if isinstance(fmt, dict) and fmt.get("type") == "json_schema" else None
    role = schema.get("name") if isinstance(schema, dict) else None
    if (not isinstance(role, str) or role.removeprefix("plancoda_").removesuffix("_fields") not in ROLE_TOKEN_LIMITS or
        not role.startswith("plancoda_") or schema.get("strict") is not True or not isinstance(schema.get("schema"), dict)):
        raise ValueError("Use a strict Plancoda role JSON Schema.")


def error_packet(message):
    return {"error": {"message": message}}


def local_json(path, body=None, *, timeout=15, connection=None):
    conn = connection or http.client.HTTPConnection("127.0.0.1", 8081, timeout=timeout)
    try:
        conn.request("GET" if body is None else "POST", path, body=None if body is None else json.dumps(body).encode(),
                     headers={"Content-Type": "application/json", "Accept": "application/json"})
        response = conn.getresponse()
        raw = response.read(MAX_RESPONSE_BYTES + 1)
        if len(raw) > MAX_RESPONSE_BYTES:
            raise ValueError("The vLLM envelope exceeded the gateway byte limit.")
        packet = json.loads(raw)
        if not isinstance(packet, dict):
            raise ValueError("The vLLM envelope was not an object.")
        return response.status, packet
    finally:
        conn.close()


def prompt_tokens(messages, kwargs):
    code, packet = local_json("/tokenize", {"model": MODEL, "messages": messages, "chat_template_kwargs": kwargs})
    tokens = packet.get("tokens")
    if code != 200 or not isinstance(tokens, list) or packet.get("count") != len(tokens) or packet.get("max_model_len") != CONTEXT_LIMIT:
        raise ValueError("vLLM did not verify the rendered prompt tokens.")
    return tokens


def clean_completion(packet):
    choice, = packet["choices"]
    message = choice["message"]
    content = message.get("content")
    if isinstance(content, str):
        content = re.sub(r"<think>[\s\S]*?(?:</think>|$)", "[redacted reasoning]", content, flags=re.I).replace(KEY, "[redacted]")
    usage = packet["usage"]
    prompt, completion = usage["prompt_tokens"], usage["completion_tokens"]
    reasoning = usage["completion_tokens_details"]["reasoning_tokens"]
    if (not all(type(n) is int for n in (prompt, completion, reasoning)) or not 0 <= reasoning <= completion <= TOKEN_LIMIT or
        reasoning > PROFILE["thinkingTokens"] or
        prompt < 0 or prompt + TOKEN_LIMIT > CONTEXT_LIMIT or not isinstance(packet.get("id"), str)):
        raise ValueError("vLLM did not report valid token accounting for the maximum-quality request.")
    return {"id": packet["id"], "model": packet["model"],
            "choices": [{"finish_reason": choice.get("finish_reason"), "message": {"content": content}}],
            "usage": {"prompt_tokens": prompt, "completion_tokens": completion, "completion_tokens_details": {"reasoning_tokens": reasoning}}}


def execute_job(job, body):
    result = (502, error_packet("The vLLM response failed gateway verification."))
    try:
        count = len(prompt_tokens(body["messages"], body["chat_template_kwargs"]))
        if count + TOKEN_LIMIT > CONTEXT_LIMIT:
            result = (422, error_packet(f"The prompt requires {count} tokens and leaves no room for the full {TOKEN_LIMIT} completion tokens in the {CONTEXT_LIMIT}-token context."))
            return
        with COUNTER:
            if job["cancelled"]:
                return
            conn = http.client.HTTPConnection("127.0.0.1", 8081, timeout=PROFILE["sessionSeconds"])
            conn.connect()
            job["connection"] = conn
        status, packet = local_json("/v1/chat/completions", body, connection=conn)
        if status == 200:
            record_upstream(status, json.dumps({"usage": packet.get("usage")}))
            clean = clean_completion(packet)
            if clean["usage"]["prompt_tokens"] != count:
                raise ValueError("The rendered prompt token count differs between the tokenizer and the completion.")
            result = (status, clean)
        else:
            record_upstream(status, None)
            message = str(packet.get("error", packet).get("message", "vLLM rejected the request."))
            message = re.sub(r"<think>[\s\S]*?(?:</think>|$)", "[redacted reasoning]", message, flags=re.I).replace(KEY, "[redacted]")
            result = (status, error_packet(message))
    except (OSError, http.client.HTTPException):
        with COUNTER:
            metrics["transportFailures"] += 1
        result = (504, error_packet("The buffered vLLM call ended before a final response was received."))
    except (KeyError, TypeError, AttributeError, ValueError) as error:
        if type(error) is ValueError and not isinstance(error, json.JSONDecodeError):
            result = (502, error_packet(str(error)))
    finally:
        with COUNTER:
            job.update(result=result, connection=None)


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

    def reply(self, status, data, *, job_result=False):
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            if job_result:
                self.send_header("X-Plancoda-Job-Result", "1")
                self.send_header("Cache-Control", "no-store")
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
        elif MAXIMUM and JOB_PATH.fullmatch(self.path):
            with COUNTER:
                job = JOBS.get(self.path)
                result = job["result"] if job else None
            if job is None:
                self.json(404, error_packet("Unknown inference job."))
            elif result is None:
                self.json(202, {"status": "pending"})
            else:
                status, body = result
                self.reply(status, json.dumps(body, ensure_ascii=False).encode(), job_result=True)
        elif self.path == "/qualification/status":
            with COUNTER:
                snapshot = {**metrics, "limit": REQUEST_LIMIT, "engine": ENGINE, "upstreamStatuses": dict(metrics["upstreamStatuses"])}
            self.json(200, snapshot)
        else:
            self.json(404, {"error": {"message": "Route unavailable"}})

    def do_POST(self):
        if not self.authenticate():
            return
        if MAXIMUM:
            return self.submit_job()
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

    def submit_job(self):
        if not JOB_PATH.fullmatch(self.path):
            return self.json(404, error_packet("Use the maximum-quality buffered job endpoint."))
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 1 <= length <= 4 * 1024 * 1024:
                return self.json(413, error_packet("The request exceeds the maximum-quality gateway byte limit."))
            self.connection.settimeout(15)
            body = json.loads(self.rfile.read(length))
            validate_maximum_request(body)
        except (ValueError, OSError) as error:
            message = str(error) if type(error) is ValueError else "Invalid buffered job request."
            return self.json(400, error_packet(message))
        with COUNTER:
            if self.path in JOBS:
                return self.json(202, {"status": "accepted"})
            if not ENGINE["ready"]:
                return self.json(503, error_packet("The maximum-quality engine has not passed readiness checks."))
            if metrics["attempts"] >= REQUEST_LIMIT or any(job["result"] is None for job in JOBS.values()):
                return self.json(429, error_packet("The gateway is busy or its model attempt ceiling has been reached."))
            metrics["attempts"] += 1
            job = JOBS[self.path] = {"result": None, "connection": None, "cancelled": False}
        threading.Thread(target=execute_job, args=(job, body), daemon=True).start()
        self.json(202, {"status": "accepted"})

    def do_DELETE(self):
        if not self.authenticate():
            return
        if not MAXIMUM or not JOB_PATH.fullmatch(self.path):
            return self.json(404, error_packet("Route unavailable."))
        with COUNTER:
            job = JOBS.get(self.path)
            if job:
                job["cancelled"] = True
                conn = job["connection"]
                sock = conn.sock if conn else None
                if sock:
                    try:
                        sock.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
        self.json(200, {"status": "cancelled"})


def wait_for_engine(engine):
    stop_at = time.monotonic() + (PROFILE["startupSeconds"] if MAXIMUM else 225)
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


def inspect_maximum_engine():
    import inspect
    from vllm.entrypoints.openai.chat_completion.protocol import ChatCompletionRequest
    from vllm.entrypoints.serve.utils.api_utils import get_max_tokens
    from vllm.reasoning import ReasoningParserManager

    for field in ("model", "checkpointRevision", "vllmVersion", "xgrammarVersion", "reasoningParser"):
        if ENGINE[field] != PROFILE[field]:
            raise RuntimeError(f"The installed maximum-quality engine does not match {field}.")
    config = json.loads((WEIGHTS / "config.json").read_text())
    generation = json.loads((WEIGHTS / "generation_config.json").read_text())
    tokenizer = json.loads((WEIGHTS / "tokenizer_config.json").read_text())
    if (config["text_config"]["max_position_embeddings"] < CONTEXT_LIMIT or
        config["quantization_config"]["quant_method"] != "fp8" or tokenizer["tokenizer_class"] != "Qwen4Tokenizer" or
        generation.get("max_new_tokens", TOKEN_LIMIT) < TOKEN_LIMIT):
        raise RuntimeError("Cached checkpoint metadata is incompatible with maximum-quality serving.")
    parser = ReasoningParserManager.get_reasoning_parser("qwen4")
    messages = [{"role": "system", "content": "Return one JSON object."}, {"role": "user", "content": "Plan an event."}]
    kwargs = {"reasoning_effort": PROFILE["effort"], "enable_thinking": True}
    request = ChatCompletionRequest.model_validate({
        "model": MODEL, "messages": messages, "stream": False, "max_completion_tokens": TOKEN_LIMIT,
        "thinking_token_budget": PROFILE["thinkingTokens"], "chat_template_kwargs": kwargs,
        "response_format": {"type": "json_schema", "json_schema": {
            "name": "plancoda_mastermind", "strict": True,
            "schema": {"type": "object", "properties": {"decision": {"type": "string"}}, "required": ["decision"]},
        }},
    })
    effective_cap = get_max_tokens(CONTEXT_LIMIT, request.max_completion_tokens, CONTEXT_LIMIT - TOKEN_LIMIT,
                                   generation, generation.get("max_new_tokens"))
    params = request.to_sampling_params(effective_cap, generation)
    rendered_kwargs = request.build_chat_params(None, "auto").chat_template_kwargs
    if (params.max_tokens != TOKEN_LIMIT or params.thinking_token_budget != PROFILE["thinkingTokens"] or
        params.min_tokens != 0 or params.ignore_eos or not params.structured_outputs.json or
        any(rendered_kwargs.get(key) != value for key, value in kwargs.items())):
        raise RuntimeError("The installed request implementation did not preserve the exact token and output settings.")
    ENGINE.update(parserClass=parser.__name__, parserModuleHash=sha256(Path(inspect.getfile(parser)).read_bytes()).hexdigest(),
                  samplingModuleHash=sha256(Path(inspect.getfile(ChatCompletionRequest)).read_bytes()).hexdigest())


def verify_native_effort():
    messages = [{"role": "user", "content": "Check native chat template controls."}]
    rendered = {effort: prompt_tokens(messages, {"reasoning_effort": effort, "enable_thinking": True})
                for effort in ("high", PROFILE["effort"])}
    if rendered["high"] == rendered[PROFILE["effort"]] or not all(248068 in tokens for tokens in rendered.values()):
        raise RuntimeError("The installed native tokenizer did not distinguish XHIGH from HIGH.")
    ENGINE.update(ready=True, verifiedEffort=PROFILE["effort"])


def main():
    marker = json.loads((WEIGHTS / ".verified.json").read_text())
    if marker.get("revision") != REVISION or not (WEIGHTS / "config.json").is_file():
        raise SystemExit("Checkpoint verification marker does not match the pinned weights.")
    if MAXIMUM:
        inspect_maximum_engine()
    structured_flags = ["--structured-outputs-config", json.dumps({"backend": "xgrammar", "disable_any_whitespace": True})] if DIAGNOSTICS or MAXIMUM else ["--structured-outputs-config.backend", STRUCTURED_BACKEND]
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
    gpu = None
    try:
        if MAXIMUM:
            gpu = subprocess.Popen(["nvidia-smi", "--query-gpu=timestamp,name,memory.total,memory.used,utilization.gpu,power.draw",
                                    "--format=csv,noheader,nounits", "-l", "5"])
        if HOSTED or MAXIMUM:
            wait_for_engine(engine)
        if MAXIMUM:
            verify_native_effort()
        with ThreadingHTTPServer(("0.0.0.0", 8080), Gateway) as gateway:
            def watchdog():
                engine.wait()
                gateway.shutdown()
            threading.Thread(target=watchdog, daemon=True).start()
            gateway.serve_forever()
    finally:
        if gpu is not None and gpu.poll() is None:
            gpu.terminate()
            try:
                gpu.wait(timeout=5)
            except subprocess.TimeoutExpired:
                gpu.kill()
                gpu.wait()
        if engine.poll() is None:
            engine.terminate()
            try:
                engine.wait(timeout=5)
            except subprocess.TimeoutExpired:
                engine.kill()
                engine.wait()


if __name__ == "__main__":
    main()
