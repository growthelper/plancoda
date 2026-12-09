import { appendFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { runRequestSchema } from "@/domain/schema";
import { geminiQualificationFor, isLocalQualification, maximumQuality, operationDeadline } from "@/server/inference-profile";
import { orchestrate, type RunEvent } from "@/server/orchestrate";
import { createClient, providerConfigured } from "@/server/provider";
import { checkModalReadiness, hostedWindowHasRoom } from "@/server/modal-serving";

export const runtime = "nodejs";
export const maxDuration = 180;
const LIMIT = 400_000;
let qualificationStarted = false;

export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  const host = (process.env.VERCEL ? request.headers.get("x-forwarded-host") : null) ?? request.headers.get("host") ?? new URL(request.url).host;
  let sameOrigin = request.headers.get("sec-fetch-site") !== "cross-site";
  if (origin && sameOrigin) {
    try {
      const source = new URL(origin);
      const target = new URL(`${source.protocol}//${host}`);
      sameOrigin = source.host === target.host && (source.protocol === "https:" || source.protocol === "http:");
    } catch {
      sameOrigin = false;
    }
  }
  if (!sameOrigin) return Response.json({ message: "Use Plancoda from its own origin." }, { status: 403 });
  if (!request.headers.get("content-type")?.startsWith("application/json")) return Response.json({ message: "Send a JSON request." }, { status: 415 });
  if (!providerConfigured()) return Response.json({ message: "Live inference is disconnected. The sample and local editing are available." }, { status: 503 });
  const reader = request.body?.getReader();
  if (!reader) return Response.json({ message: "A request body is required." }, { status: 400 });
  let bytes = 0;
  let body = "";
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > LIMIT) {
        await reader.cancel();
        return Response.json({ message: "This plan exceeds the supported request size." }, { status: 413 });
      }
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
  } catch {
    return Response.json({ message: "The request was interrupted." }, { status: 400 });
  }
  let input: unknown;
  try { input = JSON.parse(body); }
  catch { return Response.json({ message: "The request was not valid JSON." }, { status: 400 }); }
  const parsed = runRequestSchema.safeParse(input);
  if (!parsed.success) return Response.json({ message: `Invalid plan input. Check ${parsed.error.issues[0]?.path.join(".") || "the request"}.` }, { status: 422 });

  const managed = process.env.AI_PROVIDER === "gemini";
  const qualification = isLocalQualification(process.env) ? (managed ? geminiQualificationFor(process.env.AI_MODEL) : maximumQuality) : undefined;
  const journal = qualification ? process.env.PLANCODA_MODEL_EVIDENCE_PATH : undefined;
  if (qualification && (process.env.VERCEL || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) || !journal || !isAbsolute(journal))) {
    return Response.json({ message: "Local qualification requires a localhost session with private evidence capture." }, { status: 503 });
  }
  const requiredMs = qualification ? maximumQuality.minimumOperationMs + maximumQuality.verificationMs : operationDeadline(process.env);
  if (!hostedWindowHasRoom(process.env, requiredMs + (managed ? 0 : 4_000))) {
    return Response.json({ message: "The live inference window is closed. Local planning tools are available." }, { status: 503 });
  }
  const readiness = managed ? "ready" : await checkModalReadiness(process.env, request.signal);
  if (readiness !== "ready") {
    const warming = readiness === "warming";
    return Response.json({ message: warming ? "The Qwen server is warming up. Your plan is safe. Try again when it is ready."
      : "The authorized Qwen server could not be verified. Your plan is safe." },
    { status: 503, headers: warming ? { "Retry-After": "8" } : undefined });
  }
  const deadlineMs = operationDeadline(process.env);
  if (!hostedWindowHasRoom(process.env, requiredMs)) {
    return Response.json({ message: "The live inference window is closed. Local planning tools are available." }, { status: 503 });
  }
  if (qualification && qualificationStarted) return Response.json({ message: "This localhost qualification allows one submission." }, { status: 409 });
  if (qualification) qualificationStarted = true;
  const cancel = new AbortController();
  const signal = AbortSignal.any([request.signal, cancel.signal]);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: RunEvent) => {
        if (!signal.aborted) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      const keepalive = setInterval(() => emit({ type: "heartbeat" }), 12_000);
      try {
        const result = await orchestrate({
          request: parsed.data, client: createClient(process.env, {}, { retainEvidence: Boolean(qualification) }), deadlineMs, signal, emit,
          sharedDeadline: Boolean(qualification), attemptLimit: qualification?.attempts,
          capture: journal ? (record) => appendFile(journal, `${JSON.stringify(record)}\n`, { mode: 0o600 }) : undefined,
        });
        emit({ type: "result", result });
      } catch {
        emit({ type: "error", message: "The inference service could not start. Your saved plan is safe." });
      } finally {
        clearInterval(keepalive);
        if (!signal.aborted) controller.close();
      }
    },
    cancel() { cancel.abort(); },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Content-Type-Options": "nosniff" } });
}
