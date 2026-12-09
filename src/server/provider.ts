import { z } from "zod";
import { auditSchema, catalogSchema, draftSchema, id, patchSchema, workOrderObjectiveSchema, workOrderSchema, type Catalog, type StreamMetrics } from "../domain/schema";
import { decisionPrompts, neonDraftPrompt, prompts } from "./prompts";
import { applyFieldCorrection, correctionPacket, createFieldCorrection } from "./field-correction";
import { redactModelText, sanitizeModelData, type ModelEvidence } from "./model-evidence";
import { decisionInput, decisionWireSchema, decodeDecisions, fieldIssues, planProtocol, type FieldCorrection, type FieldIssue } from "./planning-contracts";
import { bufferedJobTransport, geminiTransport, openAITransport, QWEN4_FP8, StreamInterrupted, TransportRejection, type Completion, type Effort } from "./model-transport";
import { geminiQualificationFor, isGeminiQualification, isLocalQualification, isMaximumQuality, maximumQuality, neonQualification, qualificationEnvironment } from "./inference-profile";
import { geminiSchema } from "./gemini-schema";

const schemas = { mastermind: workOrderSchema, "scope-objective": workOrderObjectiveSchema, draft: draftSchema, repair: patchSchema, devil: auditSchema };
const selectionList = z.array(z.object({ id, optionId: id.nullable() })).max(24);
const boundedIds = z.array(id).max(600);
type WireScope = {
  enteredCosts?: boolean;
  catalog?: Catalog;
  auditIds?: string[];
  baseRevision?: string;
  selections?: z.infer<typeof selectionList>;
  issueIds?: string[];
};
export type Stage = keyof typeof schemas;
export type Output<K extends Stage> = z.infer<(typeof schemas)[K]>;
export type Usage = { model: string; responseId: string | null; inputTokens: number | null; outputTokens: number | null; thinkingTokens: number | null };
type CaptureEvidence = (evidence: ModelEvidence, usage: Usage) => void;
export type ModelReply<T> = { output: T; usage: Usage; evidence?: ModelEvidence; stream?: StreamMetrics };
export interface AgentClient {
  model: string;
  source?: "inference" | "fixture";
  protocol?: typeof planProtocol;
  effortFor?: (stage: Stage) => Effort;
  thinkingBudgetFor?: (stage: Stage) => number | undefined;
  completionLimitFor?: (stage: Stage) => number;
  invoke<K extends Stage>(stage: K, payload: unknown, signal: AbortSignal, correction?: FieldCorrection,
    progress?: (metrics: StreamMetrics) => void, captureEvidence?: CaptureEvidence): Promise<ModelReply<Output<K>>>;
}

export function parseOutput<K extends Stage>(stage: K, payload: unknown): Output<K> {
  return schemas[stage].parse(payload) as Output<K>;
}

function wireSchema(schema: z.ZodType, managed = false) {
  function sanitize(node: unknown): unknown {
    if (Array.isArray(node)) return node.map(sanitize);
    if (!node || typeof node !== "object") return node;
    const entries = Object.entries(node);
    const stringSchema = entries.some(([key, value]) => (key === "type" && value === "string") || key === "pattern");
    return Object.fromEntries(entries.filter(([key]) => {
      // XGrammar's length-constrained strings reject some otherwise valid JSON escapes.
      // The original Zod contract still validates the decoded text and identifier lengths.
      return key !== "$schema" && !(stringSchema && (key === "minLength" || key === "maxLength" || (managed && key === "pattern")));
    }).map(([key, value]) => [key === "oneOf" ? "anyOf" : key, sanitize(value)]));
  }
  return sanitize(z.toJSONSchema(schema)) as Record<string, unknown>;
}

export function compatibleSchema(stage: Stage, scope: WireScope = {}) {
  const { enteredCosts, catalog, auditIds, baseRevision, selections, issueIds } = scope;
  const shape = stage === "draft" ? draftSchema.omit({ timing: true }) :
    stage === "repair" ? patchSchema.omit({ timing: true }) : schemas[stage];
  const result = wireSchema(shape);
  const properties = result.properties as Record<string, Record<string, unknown>>;
  const exactString = (value: string) => ({ type: "string", enum: [value] });
  if (baseRevision && (stage === "draft" || stage === "repair")) properties.baseRevision = exactString(baseRevision);
  if (stage === "draft") {
    if (enteredCosts) properties.estimates = { ...properties.estimates, maxItems: 0 };
    const items = properties.activities.items as { properties: Record<string, Record<string, unknown>> };
    if (catalog?.resources.length) {
      items.properties.resourceIds = {
        ...items.properties.resourceIds, items: { type: "string", enum: [...new Set(catalog.resources.map((row) => row.id))] },
      };
    }
    if (catalog?.costs.length) {
      items.properties.costId = { anyOf: [
        { type: "string", enum: [...new Set(catalog.costs.map((row) => row.id))] }, { type: "null" },
      ] };
    }
  }
  if (stage === "devil" && auditIds?.length) {
    const items = properties.issues.items as { properties: Record<string, Record<string, unknown>> };
    items.properties.entityIds = { ...items.properties.entityIds, items: { type: "string", enum: auditIds } };
  }
  if (stage === "repair") {
    const { operations, addressedIssueIds } = properties;
    const items = operations.items as { anyOf: { properties: Record<string, unknown> & { op: { const: string } } }[] };
    const initialOperations = new Set(["put-task", "put-risk", "put-activity", "supersede-task"]);
    const scopedOperations = new Set(["put-task", "put-risk"]);
    const allowed = selections === undefined ? initialOperations : scopedOperations;
    const variants = items.anyOf.filter((item) => allowed.has(item.properties.op.const));
    const select = items.anyOf.find((item) => item.properties.op.const === "select")!;
    for (const selection of selections ?? []) {
      variants.push({
        ...select, properties: {
          ...select.properties, id: exactString(selection.id),
          optionId: selection.optionId === null ? { type: "null" } : exactString(selection.optionId),
        },
      });
    }
    properties.operations = { ...operations, minItems: selections?.length ?? 0, items: { anyOf: variants } };
    if (issueIds) {
      properties.addressedIssueIds = issueIds.length ? { ...addressedIssueIds, items: { type: "string", enum: issueIds } }
        : { ...addressedIssueIds, maxItems: 0 };
    }
  }
  return result;
}

function rejection(error: unknown, model: string, retainEvidence: boolean, secrets: string[]) {
  if (!(error instanceof TransportRejection)) return error;
  const status = error.status;
  const payload = error.payload;
  const envelope = payload && typeof payload === "object" && "error" in payload ? payload.error : payload;
  const upstream = envelope && typeof envelope === "object" && "message" in envelope && typeof envelope.message === "string"
    ? envelope.message : "";
  const schemaRejected = /xgrammar|grammar|json.schema|response_format|structured.output/i.test(upstream) ||
    (model.startsWith("gemini-") && /schema produces a constraint/i.test(upstream));
  const hint = schemaRejected ? "Structured output was rejected."
    : /reasoning.effort|thinking/i.test(upstream) ? "The requested reasoning setting was rejected."
    : /max.*tokens|context length|maximum context/i.test(upstream) ? "The request exceeded an endpoint token limit."
    : status === 429 ? "The endpoint is rate limited."
    : status === 401 || status === 403 ? "The endpoint rejected its server credentials."
    : "The endpoint rejected the inference request.";
  const requestId = safeResponseId(error.responseId);
  return new ModelOutputError(`Provider HTTP ${status}. ${hint}`, {
    model, responseId: requestId, inputTokens: null, outputTokens: null, thinkingTokens: null,
  }, retainEvidence ? { status, finishReason: null, completion: null, providerError: sanitizeModelData(payload ?? upstream, secrets), issues: [] } : undefined);
}

type Efforts = { mastermind: Effort; workhorse: Effort; devil: Effort };
const efforts = new Set<Effort>(["none", "low", "medium", "high", "xhigh"]);

function setting(value: string | undefined, fallback: Effort): Effort {
  if (value === undefined || value === "") return fallback;
  if (!efforts.has(value as Effort)) throw new Error("Reasoning effort must be none, low, medium, high, or xhigh.");
  return value as Effort;
}

export function providerConfigured(env: Record<string, string | undefined> = process.env) {
  if (env.AI_ENABLED !== "true" || !env.AI_MODEL) return false;
  if (env.PLANCODA_INFERENCE_PROFILE && !isLocalQualification(env)) return false;
  if (env.AI_PROVIDER === "gemini") return !!env.GEMINI_API_KEY;
  return Boolean((!env.AI_PROVIDER || env.AI_PROVIDER === "openai-compatible") && env.AI_BASE_URL && env.AI_API_KEY);
}

function safeResponseId(responseId?: string | null) {
  return typeof responseId === "string" && /^[A-Za-z0-9_:-]{1,140}$/.test(responseId) ? responseId : null;
}

export function createClient(env: Record<string, string | undefined> = process.env, override: Partial<Efforts> = {}, options: { legacy?: boolean; retainEvidence?: boolean } = {}): AgentClient {
  if (!providerConfigured(env)) throw new Error("Live inference is disconnected. Configure the authorized endpoint on the server.");
  const managed = env.AI_PROVIDER === "gemini";
  const maximum = isMaximumQuality(env);
  const geminiTest = isGeminiQualification(env);
  const qualification = maximum ? maximumQuality : geminiTest ? geminiQualificationFor(env.AI_MODEL) : undefined;
  const neonTest = qualification === neonQualification;
  const compactScope = Boolean(qualification) && !neonTest;
  const endpoint = managed ? undefined : new URL(env.AI_BASE_URL!);
  const local = !!endpoint && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if (endpoint && (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || (endpoint.protocol !== "https:" && !local))) {
    throw new Error("Use an HTTPS API base URL, or a local development endpoint.");
  }
  const source = local && env.AI_EVIDENCE_SOURCE === "fixture" ? "fixture" : "inference";
  const model = env.AI_MODEL!;
  if (qualification && (managed !== geminiTest || model !== qualification.model || options.legacy || Object.keys(override).length ||
      source !== "inference" || env.VERCEL || env.AI_MODAL_PROXY_KEY || env.AI_MODAL_PROXY_SECRET ||
      (geminiTest && (neonTest ? env.PLANCODA_NEON_AUTHORIZED_USD !== neonQualification.authorizationUsd : env.GEMINI_FREE_TIER_CONFIRMED !== "true")))) {
    throw new Error("Local qualification requires the configured model and authorized provider.");
  }
  if (qualification) for (const [key, expected] of Object.entries(qualificationEnvironment(geminiTest, model))) {
    if (env[key] && env[key] !== expected) throw new Error(`${key} conflicts with the local qualification profile.`);
  }
  if (managed && (!/^gemini-[a-z0-9.-]+$/.test(model) || options.legacy)) throw new Error("Gemini requires a named model and decisions-v2.");
  const useDecisions = !options.legacy;
  const secrets = [env.AI_API_KEY ?? "", env.GEMINI_API_KEY ?? "", env.AI_MODAL_PROXY_KEY ?? "", env.AI_MODAL_PROXY_SECRET ?? "", endpoint?.origin ?? "", endpoint?.toString() ?? ""];
  const transport = maximum ? bufferedJobTransport(env, endpoint!) :
    managed ? geminiTransport(geminiTest ? { ...env, AI_STREAM_OUTPUT: "false" } : env) : openAITransport(env, endpoint!);
  const reasoning: Efforts = {
    mastermind: qualification?.effort ?? override.mastermind ?? setting(env.AI_MASTERMIND_EFFORT, "high"),
    workhorse: qualification?.effort ?? override.workhorse ?? setting(env.AI_WORKHORSE_EFFORT, "low"),
    devil: qualification?.effort ?? override.devil ?? setting(env.AI_DEVIL_EFFORT, "high"),
  };
  const tokenLimit = qualification?.completionTokens ?? Number(env.AI_MAX_COMPLETION_TOKENS ?? (model === QWEN4_FP8 && useDecisions ? 8192 : 6144));
  if (!Number.isInteger(tokenLimit) || tokenLimit < 2048 || tokenLimit > 32_768) throw new Error("AI_MAX_COMPLETION_TOKENS must be between 2048 and 32768.");
  function reasoningBudget(key: string) {
    if (maximum) return maximumQuality.thinkingTokens;
    if (!env[key]) return undefined;
    const budget = Number(env[key]);
    if (!Number.isInteger(budget) || budget < 256 || budget > tokenLimit - 1024) {
      throw new Error(`${key} must leave at least 1024 completion tokens for the structured answer.`);
    }
    return budget;
  }
  const budgets = {
    mastermind: managed ? undefined : reasoningBudget("AI_MASTERMIND_REASONING_TOKENS"),
    workhorse: managed ? undefined : reasoningBudget("AI_WORKHORSE_REASONING_TOKENS"),
    devil: managed ? undefined : reasoningBudget("AI_DEVIL_REASONING_TOKENS"),
  };
  const reasoningField = env.AI_REASONING_FIELD ?? "reasoning_effort";
  if (!["reasoning_effort", "chat_template_kwargs"].includes(reasoningField)) throw new Error("Unknown reasoning effort transport.");
  if (env.AI_RESPONSE_FORMAT && !["json_schema", "json_object"].includes(env.AI_RESPONSE_FORMAT)) throw new Error("Unknown structured response format.");
  if (managed && env.AI_RESPONSE_FORMAT === "json_object") throw new Error("Gemini planning requires a structured JSON schema.");
  if (managed && Object.values(reasoning).includes("none")) throw new Error("This Gemini profile requires a supported thinking level.");
  if (model === QWEN4_FP8 && Object.values(reasoning).includes("medium")) throw new Error("The pinned Qwen4 template supports LOW, HIGH, XHIGH and OFF.");

  const roleFor = (stage: Stage): keyof Efforts => stage === "devil" ? "devil" : stage === "mastermind" || stage === "scope-objective" ? "mastermind" : "workhorse";
  const effortFor = (stage: Stage) => reasoning[roleFor(stage)];
  const thinkingBudgetFor = (stage: Stage) => effortFor(stage) === "none" ? undefined : budgets[roleFor(stage)];
  const qwen = model === QWEN4_FP8 && useDecisions;
  const limits: Record<Stage, number> = {
    mastermind: Math.min(managed ? 3072 : qwen ? 4096 : tokenLimit, tokenLimit),
    "scope-objective": Math.min(managed ? 3072 : qwen ? 4096 : tokenLimit, tokenLimit),
    draft: managed || qwen ? Math.min(8192, tokenLimit) : tokenLimit,
    repair: managed || qwen ? Math.min(4096, tokenLimit) : tokenLimit,
    devil: managed || qwen ? Math.min(4096, tokenLimit) : tokenLimit,
  };
  const roleCapEnvironment = {
    mastermind: "AI_MASTERMIND_MAX_COMPLETION_TOKENS", "scope-objective": "AI_MASTERMIND_MAX_COMPLETION_TOKENS",
    draft: "AI_DRAFT_MAX_COMPLETION_TOKENS", repair: "AI_REPAIR_MAX_COMPLETION_TOKENS", devil: "AI_DEVIL_MAX_COMPLETION_TOKENS",
  } as const;
  for (const stage of Object.keys(limits) as Stage[]) {
    if (qualification) {
      limits[stage] = tokenLimit;
      continue;
    }
    const configured = env[roleCapEnvironment[stage]];
    const cap = configured ? Number(configured) : limits[stage];
    if (!Number.isInteger(cap) || cap > tokenLimit || cap < (thinkingBudgetFor(stage) ?? 0) + 1024) {
      throw new Error(`The ${stage} completion cap must fit the provider ceiling and leave room for the structured answer.`);
    }
    limits[stage] = cap;
  }
  const usageOf = (reply: Completion): Usage => ({ model, responseId: safeResponseId(reply.responseId), inputTokens: reply.inputTokens,
    outputTokens: reply.outputTokens, thinkingTokens: reply.thinkingTokens });
  return {
    model, source, protocol: useDecisions ? planProtocol : undefined, effortFor, thinkingBudgetFor, completionLimitFor: (stage) => limits[stage],
    async invoke(stage, payload, signal, correction, progress, captureEvidence) {
      const input = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
      const catalog = stage === "draft" ? catalogSchema.safeParse(input.catalog).data : undefined;
      const normalSchema = useDecisions ? wireSchema(decisionWireSchema(stage, input, compactScope), managed) : compatibleSchema(stage, {
        enteredCosts: Boolean(catalog?.costs.length), catalog,
        baseRevision: z.uuid().safeParse(input.baseRevision).data,
        auditIds: stage === "devil" ? boundedIds.safeParse(input.allowedEntityIds).data : undefined,
        selections: stage === "repair" ? selectionList.safeParse(input.requiredSelections).data : undefined,
        issueIds: stage === "repair" ? boundedIds.safeParse(input.allowedIssueIds).data : undefined,
      });
      const repair = useDecisions && correction ? correctionPacket(correction, normalSchema) : undefined;
      const selectedSchema = repair?.schema ?? normalSchema;
      const gemini = managed ? geminiSchema(selectedSchema) : undefined;
      const neon = managed && model === neonQualification.model;
      const effort = effortFor(stage);
      const thinkingBudget = thinkingBudgetFor(stage);
      const task = useDecisions ? decisionInput(stage, input) : payload;
      const system = repair ? "Repair only the listed fields of a prior planning response. Return each group under its supplied replacement key. For grouped replacements use the supplied field keys within the group. Preserve the other decisions and original constraints. Do not output private reasoning."
        : compactScope && stage === "mastermind" ? "You are Plancoda’s Mastermind. Use the event data to decide what Workhorse should do about the schedule, budget and checklist. For each, give a concrete event-specific decision and a distinct actionable check for the independent auditor. Name the most consequential trade-off and how it should be resolved. Use budgetFacts as given. Request a simulation only when it would affect a decision. For recovery, scope the proposed changes and preserve commitments. Do not output private reasoning."
        : neon && stage === "draft" ? neonDraftPrompt
        : useDecisions ? decisionPrompts[stage] : prompts[stage];
      const evidenceOf = (response: Completion, partial = false): ModelEvidence => ({
        status: response.httpStatus ?? null, finishReason: response.finishReason, stream: response.stream,
        completion: response.content === null ? null : redactModelText(response.content, secrets, partial), issues: [],
      });
      let response: Completion;
      try {
        response = await transport({
          model, effort, thinkingBudget, completionLimit: limits[stage],
          system: system + " Keep prose concise and avoid echoing input. Return one compact JSON object." + (gemini ? ` ${gemini.guide}` : ""),
          prompt: JSON.stringify(repair ? { task, partial: correction!.partial, replacements: repair.targets.map(({ schema: _schema, ...target }) => target) } : task),
          schema: gemini?.schema ?? selectedSchema,
          schemaName: `${useDecisions ? "plancoda" : "eventiq"}_${stage}${repair ? "_fields" : ""}`,
        }, signal, progress, options.retainEvidence && captureEvidence
          ? (partial) => captureEvidence(evidenceOf(partial, true), usageOf(partial)) : undefined);
      } catch (error) {
        if (error instanceof StreamInterrupted) {
          throw new ModelOutputError(error.message, usageOf(error.partial), options.retainEvidence ? evidenceOf(error.partial, true) : undefined, undefined, error.partial.stream);
        }
        if (qualification && options.retainEvidence && !(error instanceof TransportRejection)) {
          const detail = (problem: unknown) => problem instanceof Error ?
            { name: problem.name, message: problem.message, ...("code" in problem ? { code: problem.code } : {}) } : String(problem);
          const diagnostics = sanitizeModelData({
            transportError: detail(error), cause: error instanceof Error && error.cause ? detail(error.cause) : undefined,
            aborted: signal.aborted, reason: signal.aborted ? detail(signal.reason) : undefined,
          }, secrets);
          throw new ModelOutputError("The buffered inference call ended without a final response.",
            { model, responseId: null, inputTokens: null, outputTokens: null, thinkingTokens: null },
            { status: null, finishReason: null, completion: null, providerError: diagnostics, issues: [] });
        }
        throw rejection(error, model, options.retainEvidence === true, secrets);
      }
      const usage = usageOf(response);
      const { content, finishReason, stream } = response;
      const evidence = options.retainEvidence ? evidenceOf(response, finishReason !== "stop") : undefined;
      function invalid(issues: FieldIssue[], partial?: FieldCorrection) {
        if (evidence) evidence.issues = sanitizeModelData(issues, secrets);
        const detail = issues.slice(0, 3).map((issue) => `${issue.path.join(".") || "root"} (${issue.code})`).join(", ");
        return new ModelOutputError(`Structured output failed: ${detail}.`, usage, evidence, partial, stream);
      }
      try {
        if (response.model !== (managed ? env.GEMINI_MODEL_VERSION || model : model)) {
          if (evidence) evidence.issues = [{ path: ["model"], code: "model-mismatch", message: "The configured model ID was absent from the response." }];
          throw new ModelOutputError("The provider response did not identify the configured model.", usage, evidence, undefined, stream);
        }
        if (finishReason === "length") {
          if (evidence) evidence.issues = [{ path: [], code: "completion-limit", message: "The provider terminated the completion on length." }];
          throw new ModelOutputError("The response exhausted its completion token allowance.", usage, evidence, undefined, stream);
        }
        if (finishReason !== "stop") throw invalid([{ path: [], code: finishReason === null ? "missing-finish-reason" : "provider-finish-reason",
          message: finishReason === null ? "The response ended before the provider reported a finish reason." : "The provider ended without a normal stop." }]);
        if (!content) throw invalid([{ path: [], code: "missing-completion", message: "The provider returned no decision text." }]);
        const value = JSON.parse(content);
        const candidate = repair ? applyFieldCorrection(correction!, repair.targets, value) : value;
        if (!useDecisions) return { output: parseOutput(stage, candidate), usage, evidence, stream };
        const decoded = decodeDecisions(stage, input, candidate, compactScope, neon);
        if (decoded.issues) throw invalid(decoded.issues, repair ? undefined :
          createFieldCorrection(candidate, decoded.issues, normalSchema, limits[stage] - (thinkingBudget ?? 0)));
        return { output: parseOutput(stage, decoded.output), usage, evidence, stream };
      } catch (error) {
        if (error instanceof ModelOutputError) throw error;
        if (error instanceof z.ZodError) throw invalid(fieldIssues(error));
        const detail = repair ? "the response did not contain exactly the requested replacement fields" : "missing, truncated, or malformed JSON";
        if (evidence) evidence.issues = [{ path: [], code: "invalid-response", message: detail }];
        throw new ModelOutputError(`Structured output failed: ${detail}.`, usage, evidence, undefined, stream);
      }
    },
  };
}

export class ModelOutputError extends Error {
  constructor(message: string, readonly usage: Usage, readonly evidence?: ModelEvidence, readonly correction?: FieldCorrection, readonly stream?: StreamMetrics) { super(message); }
}
