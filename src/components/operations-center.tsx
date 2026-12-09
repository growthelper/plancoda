"use client";

import { useRef, useState } from "react";
import { Activity, ArrowDown, ArrowRight, ClipboardCheck, ClipboardList, GitBranch, GitCompareArrows, ListChecks, ScanLine, Timer, Upload, Workflow } from "lucide-react";
import { formatMoney } from "@/domain/money";
import { strategyLabels } from "@/domain/recovery";
import { roles, type OutputArtifact, type Run, type RunTrace } from "@/domain/schema";
import { timeLabel } from "@/domain/state";
import { Findings, Status } from "./plan-panels";

const roleset = [
  { name: roles[0], description: "Scopes the brief and assigns the work.", icon: Workflow, contract: "Work order" },
  { name: roles[1], description: "Builds the event plan and makes targeted repairs.", icon: ClipboardList, contract: "Draft and patch" },
  { name: roles[2], description: "Challenges the proposal and audits the revision.", icon: ScanLine, contract: "Findings and verdict" },
] as const;

const labels: Record<Run["mode"], string> = { create: "Create plan", recover: "Budget recovery", audit: "Review revision" };
const terminal: Record<Run["status"], string> = { review: "Ready for review", blocked: "Blocked", "needs-attention": "Needs attention", cancelled: "Cancelled" };

function Detail({ title, rows }: { title: string; rows: string[] }) {
  if (!rows.length) return null;
  return <div className="ops-detail"><h5>{title}</h5><ul>{rows.map((row, index) => <li key={index}>{row}</li>)}</ul></div>;
}

function StreamEvidence({ record }: { record: Run["attempts"][number] }) {
  const stream = record.stream;
  if (!stream) return null;
  return <p className="ops-metadata">{stream.chunks} stream chunks · {stream.nonWhitespaceChars.toLocaleString()} response characters
    {stream.firstTokenMs != null && ` · First generated chunk ${(stream.firstTokenMs / 1000).toFixed(2)} s`}
    {stream.firstVisibleMs === null ? " · No visible response" : ` · First visible response ${(stream.firstVisibleMs / 1000).toFixed(2)} s`}
    {!!stream.reasoningChars && ` · ${stream.reasoningChars.toLocaleString()} reasoning characters streamed`}
    {stream.observedTokensPerSecond != null && ` · ~${stream.observedTokensPerSecond} tokens/s observed by client`}
    {record.requestedCompletionTokens !== undefined && ` · ${record.requestedCompletionTokens.toLocaleString()} completion token cap`}
    {stream.longestWhitespaceRun >= 512 && ` · ${stream.longestWhitespaceRun.toLocaleString()} consecutive whitespace characters`}</p>;
}

function Artifact({ output, currency, canonicalFacts }: { output: OutputArtifact; currency?: string; canonicalFacts?: boolean }) {
  if (output.contract === "WorkOrderObjective") return <p className="ops-objective">{output.value.objective}</p>;
  if (output.contract === "WorkOrder") {
    const work = output.value;
    return <>
      <p className="ops-objective">{work.objective}</p>
      <div className="ops-assignments">{work.packages.map((item, index) => <div key={index}><strong>{item.area}</strong><p>{item.assignment}</p></div>)}</div>
      <div className="ops-details-grid">
        <Detail title="Priorities" rows={work.priorities} />
        <Detail title={canonicalFacts ? "Facts from the event brief" : "Fixed constraints"} rows={work.immutableConstraints} />
        <Detail title="Acceptance checks" rows={work.acceptanceChecks} />
        <Detail title="Affected entities" rows={work.affectedIds} />
      </div>
    </>;
  }
  if (output.contract === "PlanDraft") {
    const draft = output.value;
    const estimate = (value: number) => currency ? formatMoney(value, currency) : `${value.toLocaleString()} minor units`;
    return <>
      <div className="ops-details-grid">
        <Detail title="Activities" rows={draft.activities.map((row) => `${timeLabel(row.start)}–${timeLabel(row.end)} · ${row.label}${row.active ? "" : " (inactive)"}`)} />
        <Detail title="Assignments" rows={draft.tasks.map((row) => `${row.label} · ${row.owner} · ${row.criterion}`)} />
        <Detail title="Planning allocations" rows={draft.estimates.map((row) => `${row.label} · ${row.quantity} × ${estimate(row.allInUnitPrice)} · ${row.rationale}`)} />
        <Detail title="Assumptions" rows={draft.assumptions} />
        <Detail title="Risks" rows={draft.risks.map((row) => `${row.label} · ${row.response}`)} />
      </div>
    </>;
  }
  if (output.contract === "PlanPatch") {
    const patch = output.value;
    return <>
      <Detail title="Addressed issue IDs" rows={patch.addressedIssueIds} />
      {patch.operations.length ? <ul className="ops-patch">{patch.operations.map((op, index) => {
        const target = "id" in op ? op.id : op.op === "put-task" ? op.task.label : op.op === "put-activity" ? op.activity.label : op.risk.label;
        return <li key={index}><strong>{op.op.replaceAll("-", " ")} · {target}</strong>{op.op === "select" && <span>{op.optionId ?? "Cancel option"}</span>}<p>{op.reason}</p></li>;
      })}</ul> : <p className="subdued">The patch contains zero operations.</p>}
    </>;
  }
  const audit = output.value;
  return <>
    <Status tone={audit.verdict === "pass" ? "green" : audit.verdict === "revise" ? "amber" : "red"}>{audit.verdict}</Status>
    {audit.issues.length ? <div className="ops-findings"><Findings checks={audit.issues} /></div> : <p className="subdued ops-no-finding">The critic returned zero findings.</p>}
    <Detail title="Unresolved assumptions" rows={audit.unresolvedAssumptions} />
  </>;
}

export function OperationsCenter({ runs, traces, configured, preferredRun, onImport }: {
  runs: Run[]; traces: RunTrace[]; configured: boolean | null; preferredRun?: string; onImport?: (contents: string) => void;
}) {
  const [selected, select] = useState("");
  const [showPayloads, setShowPayloads] = useState(false);
  const [importNotice, setImportNotice] = useState("");
  const upload = useRef<HTMLInputElement>(null);
  const run = runs.find((row) => row.id === (selected || preferredRun)) ?? runs[0];
  const trace = traces.find((entry) => entry.runId === run?.id);
  const artifacts = new Map(trace?.entries.flatMap((entry) => entry.type === "artifact" ? [[entry.attempt, entry] as const] : []) ?? []);
  const time = (ms: number) => (ms / 1000).toFixed(2) + " s";
  const events = trace?.entries ?? [];
  const coveredAttempts = new Set(events.flatMap((entry) => "attempt" in entry ? [entry.attempt] : []));
  const usage = run ? run.attempts.reduce((sum, record) => {
    if (record.inputTokens !== null && record.outputTokens !== null) { sum.input += record.inputTokens; sum.output += record.outputTokens; sum.count += 1; }
    return sum;
  }, { input: 0, output: 0, count: 0 }) : null;
  return <section className="ops-center" aria-label="AI operations workspace">
    <header className="ops-header">
      <div className="ops-heading-mark"><Activity size={26} /></div>
      <div><h2>AI Operations Center</h2><p>Follow the assignments, deliverables, and review for each planning run.</p></div>
      <Status tone={configured ? "green" : "neutral"}>{configured ? "Endpoint configured" : "Live inference disconnected"}</Status>
    </header>
    {onImport && <div className="ops-import">
      <button className="button ghost small" type="button" onClick={() => upload.current?.click()}><Upload size={15} /> Import qualification report</button>
      <input ref={upload} type="file" accept="application/json,.json" hidden onChange={async (event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (!file) return;
        if (file.size > 2_000_000) { setImportNotice("Use a qualification report under 2 MB."); return; }
        try {
          onImport(await file.text());
          setImportNotice("Imported execution records.");
        } catch { setImportNotice("This report could not be imported. Use a Plancoda qualification report with matching run IDs."); }
      }} />
      {importNotice && <span role="status">{importNotice}</span>}
    </div>}
    <div className="ops-roles" aria-label="Agent roles">
      {roleset.map(({ icon: Icon, name, description, contract }) => {
        const calls = run?.attempts.filter((record) => record.role === name) ?? [];
        return <article key={name}>
          <div className="ops-role-top"><span><Icon size={18} /></span><small>{contract}</small></div>
          <h3>{name}</h3><p>{description}</p>
          {run && <span className="ops-role-count">{calls.length ? `${calls.filter((record) => record.status === "success").length} / ${calls.length} parsed outputs` : "No calls in this run"}</span>}
        </article>;
      })}
    </div>
    {!run ? <div className="ops-empty"><GitBranch size={23} /><div><h3>No recorded inference runs</h3><p>Completed model calls appear here. Sample plans and offline budget replays use deterministic checks only.</p></div></div> :
      <div className="ops-record">
        <div className="ops-toolbar">
          <label>Planning run<select value={run.id} onChange={(event) => { select(event.target.value); setShowPayloads(false); }}>
            {runs.map((item) => {
              const name = traces.find((entry) => entry.runId === item.id)?.eventName;
              return <option key={item.id} value={item.id}>{name ? `${name} · ` : ""}{labels[item.mode]} · {new Date(item.startedAt).toLocaleString()}</option>;
            })}
          </select></label>
          <div className="ops-toolbar-badges">{trace?.imported && <Status>Imported report</Status>}{trace?.source === "fixture" && <Status tone="amber">Local fixture</Status>}<Status tone={run.status === "review" ? "green" : "amber"}>{terminal[run.status]}</Status></div>
        </div>
        <dl className="ops-metrics">
          <div><dt><Timer size={15} /> Elapsed</dt><dd>{time(run.latencyMs)}</dd></div>
          <div><dt><GitCompareArrows size={15} /> Model attempts</dt><dd>{run.attempts.length} / 5</dd></div>
          <div><dt><ListChecks size={15} /> Reported tokens</dt><dd>{usage?.count ? `${usage.input.toLocaleString()} in / ${usage.output.toLocaleString()} out` : "Unavailable"}</dd>
            {usage && usage.count > 0 && usage.count < run.attempts.length && <small>{usage.count} of {run.attempts.length} calls reported</small>}
          </div>
        </dl>
        {trace && (trace.baseRevision || trace.candidateRevision) && <div className="ops-revisions"><GitBranch size={15} /><span>Base <code>{trace.baseRevision ?? "new event"}</code></span><ArrowRight size={14} /><span>Candidate <code>{trace.candidateRevision ?? "none"}</code></span></div>}
        <div className="ops-timeline-heading"><h3>Execution timeline</h3>{artifacts.size > 0 && <button type="button" className="text-button" onClick={() => setShowPayloads(!showPayloads)}>{showPayloads ? "Hide structured outputs" : "Show structured outputs"}</button>}</div>
        {!trace && <p className="ops-no-trace">Only the run summary was retained on this device.</p>}
        <ol className="ops-timeline">
          {events.length > 0 ? events.map((entry, index) => {
            if (entry.type === "transition") {
              const label = { input: "Input check", "option-search": "Option search", draft: "Draft revision", disruption: "Budget disruption", correction: "Correction", candidate: "Candidate ready", stopped: "Run ended" }[entry.stage];
              return <li key={index} className="ops-step ops-system-step"><span className="ops-node"><GitBranch size={15} /></span><div><strong>{label}</strong><p>{entry.detail}</p>{(entry.from || entry.to) && <code>{[entry.from, entry.to].filter(Boolean).join(" → ")}</code>}</div></li>;
            }
            if (entry.type === "validation") {
              const blockers = entry.checks.filter((issue) => issue.severity === "blocker").length;
              return <li key={index} className="ops-step ops-system-step"><span className="ops-node"><ClipboardCheck size={15} /></span><div><strong>Deterministic validation</strong><p>{blockers} blockers · {entry.checks.length - blockers} warnings</p>
                <code>{entry.revision}</code>
                {entry.checks.length > 0 && <details className="ops-validation"><summary>Review rule findings <ArrowDown size={13} /></summary><Findings checks={entry.checks} /></details>}
              </div></li>;
            }
            if (entry.type === "tools") {
              const { schedule, impact } = entry.result;
              return <li key={index} className="ops-step ops-system-step"><span className="ops-node"><Workflow size={15} /></span><div>
                <strong>Schedule and dependency analysis</strong><p>{entry.latencyMs} ms · {schedule.ordersExamined} resource orders tested · {impact.total} linked entities inspected</p>
                <code>{entry.revision}</code>
                {schedule.status === "ready" ? <Detail title="Critical path" rows={[
                  schedule.criticalPath.join(" → "),
                  `Earliest finish in the tested resource order is ${timeLabel(schedule.earliestFinish)}.`,
                  ...schedule.moves.map((move) => `${move.id} can move to ${timeLabel(move.start)}–${timeLabel(move.end)}.`),
                ]} /> : <p>{schedule.reason}</p>}
                {impact.steps.length > 0 && <details className="ops-validation"><summary>Review downstream impact <ArrowDown size={13} /></summary>
                  <Detail title="Dependency links" rows={impact.steps.map((step) => step.from ? `${step.from} → ${step.id} · ${step.cause}` : `${step.id} · starting point`)} />
                </details>}
                <Detail title="Agent-requested simulations" rows={entry.result.simulations?.map((item) =>
                  `${item.scenario.kind.replaceAll("-", " ")} · ${item.status} · ${item.detail}`) ?? []} />
                <Detail title="Reference repair hints" rows={entry.result.referenceHints?.map((hint) =>
                  `${hint.from} → ${hint.target} · ${hint.detail}`) ?? []} />
              </div></li>;
            }
            if (entry.type === "recovery-search") {
              const money = (value: number) => trace?.currency ? formatMoney(value, trace.currency) : `${value.toLocaleString()} minor units`;
              return <li key={index} className="ops-step ops-system-step"><span className="ops-node"><GitCompareArrows size={15} /></span><div>
                <strong>Recovery option search</strong><p>{entry.latencyMs} ms · {entry.explored} combinations covered · {entry.validated} plans checked</p>
                <code>{entry.revision}</code>
                {entry.reason && <p>{entry.reason}</p>}
                {entry.selected && <p>Selected strategy · {strategyLabels[entry.selected]}</p>}
                <Detail title="Verified alternatives" rows={entry.alternatives.map((option) =>
                  `${option.strategies.map((strategy) => strategyLabels[strategy]).join(" · ")} · ${money(option.headroom)} headroom · ${option.changedCosts.length} cost changes · ${option.cancelledActivities.length} activities dropped · ${option.movedActivities.length} moved · ${option.changedTasks.length} tasks changed`)} />
              </div></li>;
            }
            const record = run.attempts.find((item) => item.attempt === entry.attempt);
            if (!record) return null;
            if (entry.type === "attempt-error") return <li key={index} className="ops-step ops-system-step"><span className="ops-node"><Activity size={15} /></span><div><strong>Attempt {record.attempt} · {record.role} · {record.stage}</strong><p>{record.finding}</p><p className="ops-metadata">{record.model} · {time(record.latencyMs)}{record.responseId ? ` · Response ${record.responseId}` : ""}</p><StreamEvidence record={record} /></div></li>;
            return <li key={index} className="ops-step ops-agent-step"><span className="ops-node"><Activity size={15} /></span><article>
              <header><div><span className="ops-stage">Attempt {record.attempt} · {record.role}</span><h4>{record.stage}</h4></div><Status tone="purple">{entry.output.contract}</Status></header>
              <p className="ops-metadata">{record.model} · {time(record.latencyMs)}{record.requestedEffort ? ` · ${record.requestedEffort.toUpperCase()} requested` : ""}{record.requestedThinkingTokens !== undefined ? ` · ${record.requestedThinkingTokens.toLocaleString()} reasoning token cap requested` : ""}{record.inputTokens !== null ? ` · ${record.inputTokens.toLocaleString()} input tokens` : ""}{record.outputTokens !== null ? ` · ${record.outputTokens.toLocaleString()} output tokens` : ""}{record.thinkingTokens !== null ? ` · ${record.thinkingTokens.toLocaleString()} reasoning tokens reported` : ""}</p>
              {(entry.revision || record.responseId) && <p className="ops-identifiers">{entry.revision && <code>Revision {entry.revision}</code>}{record.responseId && <code>Response {record.responseId}</code>}</p>}
              <StreamEvidence record={record} />
              <Artifact output={entry.output} currency={trace?.currency} canonicalFacts={trace?.protocol === "decisions-v2"} />
              {showPayloads && <pre className="ops-payload">{JSON.stringify(entry.output.value, null, 2)}</pre>}
            </article></li>;
          }) : null}
          {run.attempts.filter((record) => !coveredAttempts.has(record.attempt)).map((record) =>
            <li key={`summary-${record.attempt}`} className="ops-step ops-system-step"><span className="ops-node"><Activity size={15} /></span>
              <div><strong>Attempt {record.attempt} · {record.role} · {record.stage}</strong><p>{record.finding}</p>
                <p className="ops-metadata">{record.model} · {time(record.latencyMs)}{record.responseId ? ` · Response ${record.responseId}` : ""}</p>
              </div>
            </li>)}
        </ol>
      </div>}
  </section>;
}
