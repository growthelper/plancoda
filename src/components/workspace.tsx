"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  Activity as ActivityIcon, ArrowDownRight, ArrowRight, ArrowUpRight, CalendarDays, Check, ChevronDown, CircleAlert,
  ClipboardList, Download, History, LayoutGrid, LockKeyhole, Plus, Printer, ScanLine, ShieldCheck, Sparkles, Users, Wallet, X,
} from "lucide-react";
import { formatMoney, readAmount, totals } from "@/domain/money";
import { changeEventInputs, searchOptions } from "@/domain/recovery";
import { replaySample, openSample } from "@/domain/sample";
import { type Attempt, type EventPlan, type Option, type RecoveryStrategy, type Run, type RunRequest, type RunTrace, type StreamMetrics } from "@/domain/schema";
import { importQualificationArchive, readRuns, readTraces, RUN_KEY, saveRun, saveTrace, TRACE_KEY } from "@/domain/run-history";
import { dateLabel, readWorkspace, revision, STORAGE_KEY, type Workspace } from "@/domain/state";
import { applyReview, getAvailability, PlanningWarmup, runPlan, type RunResult } from "@/client/plancoda";
import { Brand, BriefScreen } from "./brief";
import { OperationsCenter } from "./operations-center";
import { Attempts, Budget, ChangeReview, Checklist, Findings, Inspector, RecoveryComparison, Schedule, SearchSummary, Status } from "./plan-panels";

const views = [
  { id: "Schedule", icon: CalendarDays },
  { id: "Budget", icon: Wallet },
  { id: "Checklist", icon: ClipboardList },
  { id: "History", icon: History },
  { id: "AI Ops", icon: ActivityIcon },
] as const;
type View = typeof views[number]["id"];
type Review = { expected: string | null; plan: EventPlan; base: EventPlan | null; search: RunResult["search"] };
type Comparison = { budget: number; guests: number; revision: string; search: NonNullable<RunResult["search"]>; strategy: RecoveryStrategy };

type ModalProps = { title: string; caption: string; onClose: () => void; children: React.ReactNode };
function Modal({ title, caption, onClose, children }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return <dialog className="modal" ref={ref} aria-labelledby="modal-title" onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="modal-header"><div><p className="eyebrow">{caption}</p><h2 id="modal-title">{title}</h2></div><button className="icon-button" aria-label="Close dialog" onClick={onClose}><X size={21} /></button></header>
    {children}
  </dialog>;
}

export function EventWorkspace() {
  const [ready, setReady] = useState(false);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [workspace, setWorkspace] = useState<Workspace>({ current: null, revisions: [] });
  const [showBrief, setShowBrief] = useState(false);
  const [view, setView] = useState<View>("Schedule");
  const [selected, setSelected] = useState<string | null>(null);
  const [compareRevision, setCompareRevision] = useState(false);
  const [inspected, setInspected] = useState<string | null>(null);
  const [budgetForm, setBudgetForm] = useState(false);
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [attempts, setAttempts] = useState<Attempt[]>([]);
  const [stage, setStage] = useState("");
  const [checkEvent, setCheckEvent] = useState<{ blockers: number; warnings: number } | null>(null);
  const [result, setResult] = useState<RunResult | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [runDialog, setRunDialog] = useState(false);
  const [warmup, setWarmup] = useState<RunRequest | null>(null);
  const [providerProgress, setProviderProgress] = useState<StreamMetrics | null>(null);
  const [running, setRunning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [storedRuns, setStoredRuns] = useState<Run[]>([]);
  const [traces, setTraces] = useState<RunTrace[]>([]);
  const [opsDialog, setOpsDialog] = useState(false);
  const [preferredRun, setPreferredRun] = useState<string>();
  const [replayBlocked, setReplayBlocked] = useState<{ search: NonNullable<RunResult["search"]>; currency: string } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const mutation = useRef(false);

  const current = workspace.revisions.find((row) => row.revision === workspace.current) ?? null;
  const plan = workspace.revisions.find((row) => row.revision === selected) ?? current;
  const previous = workspace.revisions.find((row) => row.revision === plan?.parentRevision);
  const canEdit = !!plan && plan.revision === current?.revision && !running && !saving && !review;

  useEffect(() => {
    function load() {
      try {
        setWorkspace(readWorkspace(localStorage));
        setStoredRuns(readRuns(localStorage));
        setTraces(readTraces(localStorage));
      } catch {
        setError("Saved data could not be read. Your browser may be blocking local storage or the data may be damaged.");
      } finally { setReady(true); }
    }
    load();
    getAvailability().then(setConfigured).catch(() => setConfigured(false));
    function onStorage(event: StorageEvent) {
      if (event.key === RUN_KEY) {
        try { setStoredRuns(readRuns(localStorage)); } catch { /* Keep this tab's records. */ }
        return;
      }
      if (event.key === TRACE_KEY) {
        try { setTraces(readTraces(localStorage)); } catch { /* Keep this tab’s records. */ }
        return;
      }
      if (event.key && event.key !== STORAGE_KEY) return;
      abort.current?.abort();
      setReview(null);
      setRunDialog(false);
      setWarmup(null);
      setReplayBlocked(null);
      setBudgetForm(false);
      setComparison(null);
      setCompareRevision(false);
      setSelected(null);
      setInspected(null);
      setNotice("The saved workspace changed in another tab. Any open candidate was discarded.");
      load();
    }
    window.addEventListener("storage", onStorage);
    return () => { window.removeEventListener("storage", onStorage); abort.current?.abort(); };
  }, []);

  function remember(run: Run, trace: RunTrace) {
    setStoredRuns((previous) => [run, ...previous.filter((entry) => entry.id !== run.id)].slice(0, 20));
    setTraces((previous) => [trace, ...previous.filter((entry) => entry.runId !== trace.runId)].slice(0, 12));
    try {
      setStoredRuns(saveRun(localStorage, run));
      setTraces(saveTrace(localStorage, trace));
    } catch { setNotice("This execution record is available for this session. Device storage could not retain it."); }
  }

  function importOperations(contents: string) {
    const records = importQualificationArchive(contents);
    for (const record of records) remember(record.run, record.trace);
    setPreferredRun(records.at(-1)?.run.id);
  }

  async function persist(candidate: EventPlan, expected: string | null, mode: Parameters<typeof applyReview>[2]) {
    if (mutation.current) return;
    mutation.current = true;
    setSaving(true);
    try {
      const next = await applyReview(candidate, expected, mode);
      setWorkspace(next);
      setSelected(null);
      setShowBrief(false);
      setReview(null);
      setRunDialog(false);
      setReplayBlocked(null);
      setError("");
      setNotice(mode === "inputs" ? "Saved on this device. The previous audit was cleared." : "Saved on this device.");
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "The browser could not save this revision.";
      setError(message);
      throw new Error(message);
    } finally {
      mutation.current = false;
      setSaving(false);
    }
  }

  async function start(request: RunRequest) {
    if (abort.current || mutation.current) return;
    setError("");
    setNotice("");
    setResult(null);
    setReview(null);
    setAttempts([]);
    setCheckEvent(null);
    setStage("");
    setRunDialog(true);
    setWarmup(null);
    setProviderProgress(null);
    if (configured !== true) {
      setError("Live inference is disconnected. Connect an authorized model to generate or audit an event. The sample can be explored locally.");
      return;
    }
    const controller = new AbortController();
    abort.current = controller;
    setRunning(true);
    const expected = workspace.current;
    const requestRun = async () => {
      const result = await runPlan(request, { signal: controller.signal, onProgress(event) {
        if (event.type === "stage") { setStage(`${event.role} · ${event.stage}`); setProviderProgress(null); }
        if (event.type === "attempt") { setAttempts((previous) => [...previous, event.record]); setProviderProgress(null); }
        if (event.type === "provider-progress") setProviderProgress(event.metrics);
        if (event.type === "check") setCheckEvent(event);
      } });
      setStage("");
      setResult(result);
      remember(result.run, result.trace);
      if (result.plan) {
        if (readWorkspace(localStorage).current !== expected) throw new Error("The saved revision changed while the candidate was being reviewed.");
        setReview({ expected, plan: result.plan, base: request.mode === "create" ? null : request.plan, search: result.search });
      }
    };
    try {
      if (navigator.locks) {
        await navigator.locks.request("eventiq-run", { ifAvailable: true }, async (lock) => {
          if (!lock) throw new Error("A Plancoda run is active in another tab.");
          await requestRun();
        });
      } else await requestRun();
    } catch (failure) {
      setError(controller.signal.aborted ? "Run cancelled. Your saved revision is safe." : failure instanceof Error ? failure.message : "The inference run was interrupted.");
      if (!controller.signal.aborted && failure instanceof PlanningWarmup) setWarmup(request);
    } finally {
      if (abort.current === controller) abort.current = null;
      setStage("");
      setRunning(false);
    }
  }

  function closeRun() {
    if (saving) return;
    if (running) { abort.current?.abort(); return; }
    setRunDialog(false);
    setWarmup(null);
    setResult(null);
    setReview(null);
    setError("");
    setReplayBlocked(null);
  }

  function requestBudget(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canEdit || !plan) return;
    const fields = new FormData(event.currentTarget);
    const budget = readAmount(String(fields.get("budget") ?? ""));
    const guests = Number(fields.get("guests"));
    if (budget === null) { setFormError("Enter a valid budget with up to two decimal places."); return; }
    if (!Number.isInteger(guests) || guests < 1 || guests > 100_000) { setFormError("Enter a guest count from 1 to 100,000."); return; }
    if (budget === plan.brief.budget && guests === plan.brief.guests) { setFormError("Enter a different budget or guest count."); return; }
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    setBudgetForm(false);
    setFormError("");
    if (submitter?.value === "replay") {
      previewSample(plan, budget, guests);
      return;
    }
    if (submitter?.value === "live") {
      void start({ mode: "recover", plan, budget, guests });
      return;
    }
    const search = searchOptions(changeEventInputs(plan, budget, guests), new Date().toISOString(), { previousGuests: plan.brief.guests });
    setComparison({ budget, guests, revision: plan.revision, search, strategy: "preserve-program" });
  }

  function previewSample(base: EventPlan, budget: number, guests: number, strategy?: RecoveryStrategy) {
    const outcome = replaySample(base, budget, new Date().toISOString(), guests, strategy);
    setError("");
    setAttempts([]);
    setResult(null);
    setCheckEvent(null);
    setRunDialog(true);
    if (outcome.plan) {
      setReplayBlocked(null);
      setReview({ expected: workspace.current, base, plan: outcome.plan, search: outcome.search });
    } else {
      setReview(null);
      setReplayBlocked({ search: outcome.search, currency: base.brief.currency });
    }
  }

  function chooseRecovery(replay: boolean) {
    if (!plan || !canEdit || !comparison || comparison.revision !== plan.revision || comparison.search.status !== "candidate") return;
    const { budget, guests, strategy, search } = comparison;
    const selected = search.candidates.find((row) => row.strategies.includes(strategy));
    if (!selected) return;
    setComparison(null);
    if (replay) previewSample(plan, budget, guests, strategy);
    else void start({ mode: "recover", plan, budget, guests, strategy, expectedOptionSet: selected.optionSet });
  }

  function download() {
    if (!plan) return;
    const blob = new Blob([JSON.stringify({ plan, revisions: workspace.revisions, runHistory: storedRuns, executionTraces: traces }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `plancoda-${plan.brief.type.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 70)}-r${plan.revision.slice(0, 8)}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function addOption(costId: string, option: Option, detail: string) {
    if (!canEdit || !plan) throw new Error("Reopen the current revision before making changes.");
    if (!detail.trim() || !option.label.trim()) throw new Error("Enter an option name and source.");
    const next = revision({
      ...plan,
      costs: plan.costs.map((row) => row.id === costId ? { ...row, options: [...row.options, option] } : row),
      evidence: [...plan.evidence, { id: option.evidenceId, kind: "entered", source: "Organizer-supplied price", detail }],
    }, plan, "edited");
    const blocker = next.validation.find((issue) => issue.severity === "blocker" && issue.entityIds.includes(option.id));
    if (blocker) throw new Error(blocker.observed);
    await persist(next, plan.revision, "inputs");
  }

  function toggleTask(id: string) {
    if (!canEdit || !plan) return;
    const next = revision({ ...plan, tasks: plan.tasks.map((row) => row.id !== id || row.status === "superseded" ? row : { ...row, status: row.status === "done" ? "open" : "done" }) }, plan, "edited");
    void persist(next, plan.revision, "inputs").catch(() => {});
  }

  function openFixture() {
    if (!ready || abort.current || mutation.current) return;
    setView("Schedule");
    setInspected(null);
    void persist(openSample(), workspace.current, "sample").catch(() => {});
  }

  const mainVisible = !!plan && !showBrief;
  const figures = plan ? totals(plan) : null;
  const riskCount = plan?.validation.length ?? 0;
  const blockers = plan?.validation.filter((row) => row.severity === "blocker").length ?? 0;
  const latestRun = plan?.runs.at(-1);
  const history = [...new Map([...storedRuns, ...(plan?.runs ?? [])].map((run) => [run.id, run])).values()];
  const runTitle = review ? review.base ? "Review proposed changes" : "Review your event plan" :
    replayBlocked ? replayBlocked.search.status === "unknown" ? "More information needed" : "No supported recovery" :
    result?.status === "blocked" ? "Requirements need attention" : running ? "Planning in progress" : "Run details";

  return <>
    {!mainVisible && <BriefScreen connected={configured} onCreate={(brief, catalog) => void start({ mode: "create", brief, catalog })} onSample={openFixture} onOperations={() => { setPreferredRun(undefined); setOpsDialog(true); }} onBack={current ? () => setShowBrief(false) : undefined} />}
    {mainVisible && figures && <>
      <div className="workspace-shell">
        <aside className="sidebar">
          <Brand />
          <div className="sidebar-main">
            <button className="sidebar-create" onClick={() => { setShowBrief(true); setError(""); }}><Plus size={17} /> New event</button>
            <p className="sidebar-section">WORKSPACE</p>
            <nav aria-label="Workspace views">{views.map(({ id, icon: Icon }) => <button key={id} className={view === id ? "active" : ""} aria-current={view === id ? "page" : undefined} onClick={() => { setView(id); setInspected(null); }}><Icon size={18} /><span>{id}</span>{view === id && <i />}</button>)}</nav>
          </div>
          <div className="sidebar-end"><div className="sidebar-status"><span className="status-light" data-live={configured === true} /><div><strong>{configured ? "Inference connected" : "Local workspace"}</strong><small>{configured ? "Three model roles available" : "Saved on this device"}</small></div></div></div>
        </aside>
        <main className="workspace-main">
          <header className="workspace-top">
            <div className="breadcrumb"><LayoutGrid size={16} /><span>Workspace</span><span className="slash">/</span><strong>{view}</strong></div>
            <details className="export-menu"><summary className="button ghost small"><Download size={15} /> Export <ChevronDown size={13} /></summary><div><button type="button" onClick={download}><Download size={15} /> Download JSON</button><button type="button" onClick={() => window.print()}><Printer size={15} /> Print plan</button></div></details>
          </header>
          <div className="workspace-content">
            {notice && <div className="toast-info" role="status"><Check size={16} />{notice}<button className="icon-button" aria-label="Dismiss notice" onClick={() => setNotice("")}><X size={15} /></button></div>}
            {!runDialog && error && <div className="form-error" role="alert">{error}</div>}
            <section className="event-heading">
              <div>
                <div className="event-tags">{plan.origin === "sample" ? <Status tone="purple"><Sparkles size={12} /> Sample event</Status> : <Status tone="purple">Event plan</Status>}
                  {plan.source === "replay" && <Status>Fixture replay</Status>}{!canEdit && selected && <Status tone="amber">Past revision</Status>}
                </div>
                <h1>{plan.brief.type}</h1>
                <div className="event-meta"><span><CalendarDays size={15} />{dateLabel(plan.brief.date, { month: "long", day: "numeric", year: "numeric" })}</span><span><Users size={16} />{plan.brief.guests} guests</span><span><LockKeyhole size={14} />{plan.brief.reserveBps / 100}% reserve</span></div>
              </div>
              <button className="button primary change-button" disabled={!canEdit} onClick={() => { setFormError(""); setBudgetForm(true); }}><ArrowDownRight size={17} /> Change budget</button>
            </section>
            <section className="metric-grid" aria-label="Budget snapshot">
              <div className="metric"><span>Event budget <Wallet size={16} /></span><strong>{formatMoney(plan.brief.budget, plan.brief.currency)}</strong><small>Organizer’s spending limit</small></div>
              <div className="metric"><span>{figures.unknown ? "Known spend" : "Projected spend"} <ActivityIcon size={16} /></span><strong>{formatMoney(figures.spend, plan.brief.currency)}{figures.unknown ? "+" : ""}</strong><small>{figures.lines.length} active budget lines</small></div>
              <div className="metric"><span>Reserved <LockKeyhole size={15} /></span><strong>{formatMoney(figures.reserve, plan.brief.currency)}</strong><small>{plan.brief.reserveBps / 100}% contingency</small></div>
              <div className={`metric accent-metric ${figures.headroom < 0 ? "over" : ""}`}><span>Headroom <ArrowUpRight size={17} /></span><strong>{formatMoney(figures.headroom, plan.brief.currency)}</strong><small>{figures.unknown ? "Before unknown fees" : figures.headroom < 0 ? "Above spending allowance" : "After the reserve"}</small></div>
            </section>
            <div className="workspace-tabs" role="group" aria-label="Show plan artifact">{views.map(({ id, icon: Icon }) => <button key={id} className={view === id ? "selected" : ""} aria-pressed={view === id} onClick={() => { setView(id); setInspected(null); }}><Icon size={16} />{id}</button>)}</div>
            {view === "AI Ops" ? <OperationsCenter key={preferredRun} runs={history} traces={traces} configured={configured} preferredRun={preferredRun} onImport={importOperations} /> : <div className="artifact-grid">
              <div className="artifact-main">
                {view === "Schedule" && <Schedule plan={plan} inspect={setInspected} canSimulate />}
                {view === "Budget" && <Budget plan={plan} inspect={setInspected} />}
                {view === "Checklist" && <Checklist plan={plan} inspect={setInspected} onToggle={canEdit ? toggleTask : undefined} />}
                {view === "History" && <div className="plan-panel">
                  <div className="panel-title"><div><h3>Revision history</h3><p>Saved on this device · {workspace.revisions.length} {workspace.revisions.length === 1 ? "revision" : "revisions"}</p></div>
                    {previous && <button className="button ghost small" onClick={() => setCompareRevision(true)}>Compare to previous</button>}
                  </div>
                  <div className="history-list">{workspace.revisions.map((row) => <button key={row.revision} className={row.revision === plan.revision ? "chosen" : ""} onClick={() => { setSelected(row.revision === current?.revision ? null : row.revision); setInspected(null); }}><History size={17} /><span><strong>{row.brief.type}</strong><small>{row.source === "live" ? "AI reviewed" : row.source === "edited" ? "Organizer edit" : row.source === "replay" ? "Fixture replay" : "Sample baseline"} · {new Date(row.createdAt).toLocaleString()}</small></span>{row.revision === current?.revision && <Status tone="purple">Current</Status>}</button>)}</div>
                  <div className="panel-title history-title"><div><h3>Live agent runs</h3><p>Recorded requests, outcomes, latency and token usage.</p></div></div>
                  {!!history.length ? <div className="run-history">{history.map((run) => <details key={run.id}><summary>{run.mode} · {run.status.replaceAll("-", " ")} · {run.attempts.length} calls · {(run.latencyMs / 1000).toFixed(2)} s</summary><Attempts attempts={run.attempts} run={run} /></details>)}</div> : <p className="empty">No live model requests recorded.</p>}
                </div>}
              </div>
              <aside className="workspace-aside">
                {inspected ? <Inspector key={inspected} plan={plan} id={inspected} close={() => setInspected(null)} inspect={setInspected} addOption={canEdit ? addOption : undefined} /> :
                  <>
                    <section className="side-card assurance">
                      <div className="side-heading"><div className="assurance-icon"><ShieldCheck size={21} /></div><div><h3>Plan checks</h3><p>{blockers ? `${blockers} blocking ${blockers === 1 ? "issue" : "issues"}` : "No deterministic blockers"}</p></div></div>
                      <div className="side-content">
                        {riskCount ? <Findings checks={plan.validation} onInspect={setInspected} /> : <p className="check-ok"><Check size={15} /> Budget, schedule and linked tasks pass.</p>}
                        {plan.audit ? <Status tone="green"><Check size={13} /> AI audit passed</Status> : <Status tone="neutral">{plan.origin === "sample" && plan.source !== "edited" ? "Sample checks" : "Audit required"}</Status>}
                        {plan.audit && <Findings checks={plan.audit.result.issues} onInspect={setInspected} />}
                        {plan.audit?.result.unresolvedAssumptions.map((row) => <p className="audit-note" key={row}>{row}</p>)}
                        {configured && canEdit && <button className="button ghost small audit-button" onClick={() => void start({ mode: "audit", plan })}><ScanLine size={15} /> Run audit</button>}
                      </div>
                    </section>
                    <section className="side-card">
                      <div className="side-heading"><div className="assumption-icon"><ClipboardList size={19} /></div><div><h3>Assumptions</h3><p>Inputs and confirmations</p></div></div>
                      <div className="side-content"><ul className="assumptions">{plan.assumptions.map((row) => <li key={row}>{row}</li>)}</ul>
                        {!!plan.risks.length && <div className="risk-links">{plan.risks.map((row) => <button key={row.id} className="text-button" onClick={() => setInspected(row.id)}>{row.label} <ArrowRight size={13} /></button>)}</div>}
                      </div>
                    </section>
                    {latestRun && <section className="side-card"><div className="side-heading"><div className="assumption-icon"><Sparkles size={19} /></div><div><h3>Last live run</h3><p>{latestRun.attempts.length} role calls · {(latestRun.latencyMs / 1000).toFixed(2)} s</p></div></div><div className="side-content"><button className="text-button" onClick={() => { setPreferredRun(latestRun.id); setView("AI Ops"); }}>View execution record <ArrowRight size={13} /></button></div></section>}
                  </>}
              </aside>
            </div>}
            <div className="workspace-footer"><span>Saved on this device</span><span>Revision {plan.revision.slice(0, 8)}</span></div>
          </div>
        </main>
      </div>
      <article className="print-plan"><h1>{plan.brief.type}</h1><p>{dateLabel(plan.brief.date)} · {plan.brief.timezone} · {plan.brief.guests} guests · {plan.origin === "sample" ? "Sample event" : "Event plan"}</p><p>Budget {formatMoney(plan.brief.budget, plan.brief.currency)} · Spend {formatMoney(figures.spend, plan.brief.currency)}{figures.unknown ? "+" : ""} · Reserve {formatMoney(figures.reserve, plan.brief.currency)} · Headroom {formatMoney(figures.headroom, plan.brief.currency)}</p><Schedule plan={plan} inspect={() => {}} /><Budget plan={plan} inspect={() => {}} /><Checklist plan={plan} inspect={() => {}} /><h2>Assumptions and open checks</h2>{plan.assumptions.map((row) => <p key={row}>{row}</p>)}<Findings checks={plan.validation} /></article>
    </>}
    {opsDialog && <Modal title="Execution records" caption="Plancoda" onClose={() => setOpsDialog(false)}><div className="modal-body"><OperationsCenter runs={history} traces={traces} configured={configured} preferredRun={preferredRun} onImport={importOperations} /></div></Modal>}
    {compareRevision && plan && previous && <Modal title="Revision comparison" caption="SAVED REVISIONS" onClose={() => setCompareRevision(false)}>
      <div className="modal-body"><p>{previous.revision.slice(0, 8)} → {plan.revision.slice(0, 8)}</p>
        <ChangeReview base={previous} candidate={plan} search={null} historical />
      </div>
    </Modal>}
    {budgetForm && plan && <Modal title="Change budget or guest count" caption="EVENT RECOVERY" onClose={() => setBudgetForm(false)}>
      <form onSubmit={requestBudget} className="modal-body budget-form">
        <p>Explore supplied alternatives and review the consequences across the schedule, budget, and checklist.</p>
        <div className="summary-box"><Wallet size={20} /><div><strong>{formatMoney(plan.brief.budget, plan.brief.currency)} current budget</strong><p>{plan.brief.guests} guests · {plan.brief.reserveBps / 100}% reserve</p></div></div>
        <label>New total budget <span className="subdued">({plan.brief.currency})</span><input name="budget" required inputMode="decimal" defaultValue={String(plan.brief.budget / 100)} autoFocus /></label>
        <label>New guest count<input name="guests" type="number" min="1" max="100000" step="1" required defaultValue={plan.brief.guests} /></label>
        {plan.origin === "sample" && <div className="fixture-note"><Sparkles size={16} /><span>Fixture replay uses the sample catalog and deterministic checks. It makes zero AI calls.</span></div>}
        {plan.origin !== "sample" && !configured && <p className="subdued">Live recovery requires a connected model.</p>}
        {formError && <p className="form-error" role="alert">{formError}</p>}
        <div className="modal-actions">
          <button className="button ghost" type="button" onClick={() => setBudgetForm(false)}>Cancel</button>
          <button className="button ghost" type="submit" name="mode" value="compare">Compare options</button>
          {plan.origin === "sample" && <button className={`button ${configured ? "ghost" : "primary"}`} type="submit" name="mode" value="replay">Preview recovery <ArrowRight size={17} /></button>}
          {configured && <button className="button primary" type="submit" name="mode" value="live">Run live recovery <ArrowRight size={17} /></button>}
        </div>
      </form>
    </Modal>}
    {comparison && plan && <Modal title="Compare recovery strategies" caption="DETERMINISTIC OPTION SEARCH" onClose={() => setComparison(null)}>
      <div className="modal-body">
        <p>{formatMoney(comparison.budget, plan.brief.currency)} total budget · {comparison.guests} guests</p>
        <SearchSummary search={comparison.search} currency={plan.brief.currency} />
        {comparison.search.status === "candidate" && <RecoveryComparison plan={plan} search={comparison.search} selected={comparison.strategy}
          onSelect={(strategy) => setComparison({ ...comparison, strategy })} />}
      </div>
      <div className="modal-actions modal-footer">
        <button type="button" className="button ghost" onClick={() => setComparison(null)}>Close</button>
        {comparison.search.status === "candidate" && plan.origin === "sample" && <button type="button" className="button ghost" onClick={() => chooseRecovery(true)}>Preview selected</button>}
        {comparison.search.status === "candidate" && configured && <button type="button" className="button primary" onClick={() => chooseRecovery(false)}>Run live review <ArrowRight size={17} /></button>}
      </div>
    </Modal>}
    {runDialog && <Modal title={runTitle} caption={review?.plan.source === "replay" || replayBlocked ? "SAMPLE REPLAY · ZERO AI CALLS" : "AGENT WORKFLOW"} onClose={closeRun}>
      <div className="modal-body" aria-live="polite">
        {running && <div className="active-stage"><span className="spinner" />{stage || "Connecting to the server"}</div>}
        {running && providerProgress && <p className="subdued">{providerProgress.firstVisibleMs === null && (providerProgress.reasoningChars ?? 0) > 0
          ? "Receiving model reasoning" : `${providerProgress.nonWhitespaceChars.toLocaleString()} response characters received`}</p>}
        {error && <p className="form-error" role="alert"><CircleAlert size={17} />{error}</p>}
        {result && !review && <p className={`result-message ${result.status}`}>{result.message}</p>}
        {replayBlocked && <p className="result-message blocked">{replayBlocked.search.status === "candidate" ? "A candidate was found." : replayBlocked.search.reason}</p>}
        {!!result?.search && !review && <SearchSummary search={result.search} currency={plan?.brief.currency ?? "USD"} />}
        {replayBlocked && <SearchSummary search={replayBlocked.search} currency={replayBlocked.currency} />}
        {review && <ChangeReview base={review.base} candidate={review.plan} search={review.search} />}
        {review?.plan.audit && <Status tone="green"><Check size={13} /> Verified against this exact revision</Status>}
        {checkEvent && !review && <Status tone={checkEvent.blockers ? "amber" : "green"}>Deterministic checks · {checkEvent.blockers} blockers · {checkEvent.warnings} warnings</Status>}
        {!!result?.checks.length && !review && <Findings checks={[...result.checks, ...(result.audit?.issues ?? [])]} />}
        {!!attempts.length && <details className="run-details" open={running || !review}><summary>Role activity · {attempts.length} {attempts.length === 1 ? "attempt" : "attempts"}</summary><Attempts attempts={attempts} run={result?.run} /></details>}
      </div>
      <div className="modal-actions modal-footer">
        <button className="button ghost" disabled={saving} onClick={closeRun}>{running ? "Cancel run" : review ? "Discard" : "Close"}</button>
        {warmup && !running && <button className="button primary" onClick={() => void start(warmup)}>Check again <ArrowRight size={16} /></button>}
        {result && !running && !review && <button className="button ghost" onClick={() => { setPreferredRun(result.run.id); closeRun(); if (mainVisible) setView("AI Ops"); else setOpsDialog(true); }}>View execution record <ArrowRight size={16} /></button>}
        {review && <button className="button primary" disabled={saving || running} onClick={() => void persist(review.plan, review.expected, review.base ? "revision" : "new").catch(() => {})}>{saving ? "Saving…" : review.base ? "Apply changes" : "Apply plan"} <Check size={17} /></button>}
      </div>
    </Modal>}
    {!mainVisible && !runDialog && error && <div className="global-error" role="alert">{error}<button className="icon-button" aria-label="Dismiss error" onClick={() => setError("")}><X size={17} /></button></div>}
  </>;
}
