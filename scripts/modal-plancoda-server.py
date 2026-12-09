"""Deployable public-demo inference service. Importing it does not start a GPU."""
from pathlib import Path
import subprocess

import modal

ROOT = Path(__file__).resolve().parent
IMAGE = "vllm/vllm-openai@sha256:5db74326d369be645e368454e81e0fd46e5bc0b383996254838bd776ebcd88ae"
PORT = 8080
app = modal.App("plancoda-public-qwen")
image = (modal.Image.from_registry(IMAGE).entrypoint(["/usr/bin/env"])
         .add_local_file(ROOT / "modal-eventiq-gateway.py", "/opt/plancoda/gateway.py"))
weights = modal.Volume.from_name("qwen4-35b-a3b-fp8-4d35041", environment_name="main", version=2)


@app.server(
    image=image, gpu="RTX-PRO-6000", cpu=(4, 4), memory=(65536, 65536),
    volumes={"/weights": weights.with_mount_options(read_only=True)},
    secrets=[modal.Secret.from_name("plancoda-public-gateway")],
    env={"EVENTIQ_GATEWAY_FOCUSED": "1", "EVENTIQ_GATEWAY_REQUEST_LIMIT": "15", "PLANCODA_HOSTED_GATEWAY": "1",
         "PLANCODA_QWEN_DIAGNOSTICS": "1", "PLANCODA_BUFFERED_QUALIFICATION": "1"},
    port=PORT, startup_timeout=240, min_containers=0, max_containers=1, target_concurrency=1,
    scaledown_window=90, exit_grace_period=30, unauthenticated=False,
)
class PlancodaInference:
    @modal.enter()
    def start(self):
        self.process = subprocess.Popen(["python3", "-u", "/opt/plancoda/gateway.py"])

    @modal.exit()
    def stop(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
