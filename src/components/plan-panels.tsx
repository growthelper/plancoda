"use client";

import { useState, type FormEvent } from "react";
import { disruptionSchema, simulateDisruption, type Simulation } from "@/client/plancoda";
import { ArrowDownRight, ArrowRight, CalendarClock, Check, ChevronRight, CircleAlert, Clock3, LockKeyhole, Plus, X } from "lucide-react";
import { formatMoney, lineTotal, readAmount, selectedOption } from "@/domain/money";
import { strategyLabels, type SearchResult } from "@/domain/recovery";
import { analyseSchedule } from "@/domain/schedule";
import type { Attempt, Cost, EventPlan, Issue, Option, RecoveryStrategy, Run } from "@/domain/schema";
import { dateLabel, deadlineLabel, diff, timeLabel } from "@/domain/state";

export function Status({ children, tone = "neutral" }: { children: React.ReactNode; tone?: "neutral" | "green" | "purple" | "amber" | "red" }) {
  return <span className={`status ${tone}`}>{children}</span>;
}

function commitment(cost: Cost) {
  if (cost.commitment === "locked") return <Status><LockKeyhole size={11} /> Locked</Status>;
  if (cost.commitment === "confirmed") return <Status tone="green"><Check size={12} /> Confirmed</Status>;
  return <Status tone={cost.optional ? "purple" : "neutral"}>{cost.optional ? "Optional" : "Open"}</Status>;
}

export function Schedule({ plan, inspect, canSimulate = false }: { plan: EventPlan; inspect: (id: string) => void; canSimulate?: boolean }) {
  const list = plan.activities.filter((row) => row.active).sort((a, b) => a.start - b.start);
  const inactive = plan.activities.filter((row) => !row.active);
  const [simulation, setSimulation] = useState<{ revision: string; result: Simulation } | null>(null);
  const current = simulation?.revision === plan.revision ? simulation.result : null;
  const analysis = analyseSchedule(plan, new Date().toISOString());
  function runSimulation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const parsed = disruptionSchema.safeParse({ kind: "activity-delay", activityId: values.get("activity"), minutes: Number(values.get("delay")) });
    if (parsed.success) setSimulation({ revision: plan.revision, result: simulateDisruption(plan, parsed.data, new Date().toISOString()) });
  }
  const render = (row: EventPlan["activities"][number]) => <tr key={row.id} className={row.active ? "" : "inactive"}>
    <td className="timecell"><strong>{timeLabel(row.start)}</strong><span>{timeLabel(row.end)}</span></td>
    <td><button className="row-link" onClick={() => inspect(row.id)}>{row.label}</button><div className="cell-detail">{row.resourceIds.map((id) => plan.resources.find((entry) => entry.id === id)?.label ?? id).join(" · ")}</div></td>
    <td><Status tone={!row.active ? "neutral" : row.kind === "program" ? "purple" : row.kind === "setup" ? "amber" : "green"}>{row.active ? row.kind === "program" ? "Program" : row.kind === "setup" ? "Setup" : "Teardown" : "Cancelled"}</Status></td>
    <td className="table-end"><button aria-label={`Inspect ${row.label}`} className="icon-button" onClick={() => inspect(row.id)}><ChevronRight size={16} /></button></td>
  </tr>;
  return <div className="plan-panel">
    <div className="panel-title"><div><h3>Run of show</h3><p>{dateLabel(plan.brief.date)} · {plan.brief.timezone.replaceAll("_", " ")}</p></div><Status><Clock3 size={13} /> {timeLabel(plan.brief.accessStart)}–{timeLabel(plan.brief.accessEnd)} access</Status></div>
    <details className="schedule-analysis">
      <summary>Critical path and timing slack</summary>
      {analysis.status === "inconclusive" ? <p>{analysis.reason}</p> : <>
        <p>Earliest finish in this resource order is <strong>{timeLabel(analysis.earliestFinish)}</strong>.</p>
        <ol>{analysis.criticalPath.map((id) => <li key={id}><button className="row-link" onClick={() => inspect(id)}>{list.find((row) => row.id === id)?.label ?? id}</button></li>)}</ol>
        <dl>{analysis.slots.map((slot) => <div key={slot.id}><dt>{list.find((row) => row.id === slot.id)?.label ?? slot.id}</dt>
          <dd>{slot.slack === 0 ? `Fixed at ${timeLabel(slot.earliest)}` : `${timeLabel(slot.earliest)}–${timeLabel(slot.latest)} · ${slot.slack} min slack`}</dd></div>)}</dl>
      </>}
    </details>
    {canSimulate && list.length > 0 && <details className="schedule-analysis">
      <summary>Simulate an activity delay</summary>
      <form className="budget-form" onSubmit={runSimulation}>
        <label>Activity<select name="activity">{list.map((row) => <option key={row.id} value={row.id}>{row.label}</option>)}</select></label>
        <label>Delay in minutes<input name="delay" type="number" min="1" max="720" step="1" required defaultValue="15" /></label>
        <button className="button ghost small" type="submit">Run simulation</button>
      </form>
      {current && <div role="status">
        <p><strong>{current.status === "feasible" ? "Feasible preview" : current.status === "blocked" ? "Blocked" : "Needs review"}</strong> · {current.detail}</p>
        {current.moves.length > 0 && <ul>{current.moves.map((move) => <li key={move.id}>{list.find((row) => row.id === move.id)?.label ?? move.id} · {timeLabel(move.start)}–{timeLabel(move.end)}</li>)}</ul>}
      </div>}
    </details>}
    <div className="table-scroll"><table className="plan-table"><thead><tr><th scope="col">Local time</th><th scope="col">Activity</th><th scope="col">Phase</th><th scope="col"><span className="sr-only">Details</span></th></tr></thead><tbody>{[...list, ...inactive].map(render)}</tbody></table></div>
  </div>;
}

export function Budget({ plan, inspect }: { plan: EventPlan; inspect: (id: string) => void }) {
  const money = (value: number) => formatMoney(value, plan.brief.currency);
  return <div className="plan-panel">
    <div className="panel-title"><div><h3>Budget breakdown</h3><p>All-in prices, paid amounts and pricing evidence.</p></div><Status>{plan.brief.currency}</Status></div>
    <div className="table-scroll"><table className="plan-table budget-table"><thead><tr><th scope="col">Expense</th><th scope="col">Commitment</th><th scope="col">Paid</th><th scope="col">Line total</th><th scope="col"><span className="sr-only">Details</span></th></tr></thead>
      <tbody>{plan.costs.map((row) => {
        const option = selectedOption(row);
        const sum = option ? lineTotal(option) : 0;
        const source = option && plan.evidence.find((entry) => entry.id === option.evidenceId);
        return <tr key={row.id} className={option ? "" : "inactive"}>
          <td><button className="row-link" onClick={() => inspect(row.id)}>{row.label}</button><div className="cell-detail">{option ? `${option.label} · ${source?.kind ?? "missing source"}` : "Cancelled"}</div></td>
          <td>{commitment(row)}</td><td className="numeric subdued">{money(row.paid)}</td><td className="numeric amount-cell">{sum === null ? "Unverified" : `${money(sum)}${option?.additionalFees === null ? "+" : ""}`}</td>
          <td className="table-end"><button className="icon-button" aria-label={`Inspect ${row.label}`} onClick={() => inspect(row.id)}><ChevronRight size={16} /></button></td>
        </tr>;
      })}</tbody></table></div>
    {!plan.costs.length && <p className="empty">No costs entered.</p>}
  </div>;
}

export function Checklist({ plan, inspect, onToggle }: { plan: EventPlan; inspect: (id: string) => void; onToggle?: (id: string) => void }) {
  const active = plan.tasks.filter((row) => row.status !== "superseded").sort((a, b) => a.due - b.due);
  const old = plan.tasks.filter((row) => row.status === "superseded");
  return <div className="plan-panel">
    <div className="panel-title"><div><h3>Event checklist</h3><p>Ownership and acceptance criteria for each task.</p></div><Status>{active.filter((row) => row.status === "done").length} of {active.length} complete</Status></div>
    <div className="table-scroll"><table className="plan-table"><thead><tr><th scope="col">Task</th><th scope="col">Owner</th><th scope="col">Due locally</th><th scope="col"><span className="sr-only">Details</span></th></tr></thead>
      <tbody>{[...active, ...old].map((row) => <tr key={row.id} className={row.status === "superseded" ? "inactive" : ""}>
        <td><div className="check-cell">
          {row.status !== "superseded" && onToggle && <input type="checkbox" aria-label={`Mark ${row.label} complete`} checked={row.status === "done"} onChange={() => onToggle(row.id)} />}
          <div><button className="row-link" onClick={() => inspect(row.id)}>{row.label}</button>{row.status === "superseded" && <div className="cell-detail">Superseded</div>}</div>
        </div></td>
        <td>{row.owner}</td><td className="numeric no-wrap">{deadlineLabel(plan.brief.date, row.due)}<div className="cell-detail">{row.deadlineKind === "execute" ? "Execution" : row.deadlineKind === "complete" ? "Completion" : "Preparation"}</div></td>
        <td className="table-end"><button className="icon-button" aria-label={`Inspect ${row.label}`} onClick={() => inspect(row.id)}><ChevronRight size={16} /></button></td>
      </tr>)}</tbody>
    </table></div>
  </div>;
}

export function Findings({ checks, onInspect }: { checks: Issue[]; onInspect?: (id: string) => void }) {
  return <div className="finding-list">{checks.map((issue, index) => <article key={`${issue.id}-${index}`} className="finding">
    <div className="finding-header"><Status tone={issue.severity === "blocker" ? "red" : "amber"}>{issue.severity === "blocker" ? "Blocker" : "Check needed"}</Status><span className="finding-rule">{issue.ruleId.replaceAll("-", " ")}</span></div>
    <strong>{issue.observed}</strong><p>{issue.repair}</p>
    {onInspect && issue.entityIds.length > 0 && <div className="entity-links">{issue.entityIds.map((id) => <button className="text-button" key={id} onClick={() => onInspect(id)}>{id} <ChevronRight size={12} /></button>)}</div>}
  </article>)}</div>;
}

export function SearchSummary({ search, currency }: { search: SearchResult; currency: string }) {
  const money = (value: number) => formatMoney(value, currency);
  if (search.status === "known-floor") {
    return <div className="floor">
      <div><span>Spending allowance</span><strong>{money(search.allowance)}</strong></div>
      <div><span>Entered cost floor</span><strong>{money(search.floor)}</strong></div>
      <div><span>Budget gap</span><strong className="negative">{money(search.gap)}</strong></div>
      {search.minimumBudget !== null && <p>Minimum total budget from entered prices and current reserve · <strong>{money(search.minimumBudget)}</strong></p>}
    </div>;
  }
  return <p className="subdued search-summary">{search.status === "candidate"
    ? `${search.explored} eligible combinations covered. ${search.validated} were checked against the full plan. ${search.candidates.length} distinct feasible ${search.candidates.length === 1 ? "strategy" : "strategies"}.`
    : search.explored > 0 ? `${search.explored} combinations covered. ${search.reason}` : search.reason}</p>;
}

export function RecoveryComparison({ plan, search, selected, onSelect }: {
  plan: EventPlan;
  search: Extract<SearchResult, { status: "candidate" }>;
  selected: RecoveryStrategy;
  onSelect: (strategy: RecoveryStrategy) => void;
}) {
  return <div className="recovery-options" role="group" aria-label="Feasible recovery strategies">
    {search.candidates.map((option) => <label key={option.optionSet} className={option.strategies.includes(selected) ? "selected" : ""}>
      <input type="radio" name="recovery-strategy" value={option.strategies[0]} checked={option.strategies.includes(selected)}
        onChange={() => onSelect(option.strategies[0])} />
      <div>
        <strong>{option.strategies.map((strategy) => strategyLabels[strategy]).join(" · ")}</strong>
        <p>{formatMoney(option.headroom, plan.brief.currency)} headroom · {option.changedCosts.length} budget changes</p>
        {(option.cancelledActivities.length > 0 || option.movedActivities.length > 0 || option.changedTasks.length > 0) && <p>
          {option.cancelledActivities.length} activities dropped · {option.movedActivities.length} moved · {option.changedTasks.length} tasks changed
        </p>}
        {option.changedCosts.length > 0 && <ul>{option.changedCosts.map((id) => {
          const cost = plan.costs.find((row) => row.id === id);
          return <li key={id}>{cost?.label ?? id} → {cost?.options.find((row) => row.id === option.choices[id])?.label ?? "Cancel"}</li>;
        })}</ul>}
      </div>
    </label>)}
  </div>;
}

export function ChangeReview({ base, candidate, search, historical = false }: {
  base: EventPlan | null; candidate: EventPlan; search: SearchResult | null; historical?: boolean;
}) {
  const edits = base && diff(base, candidate);
  const money = (amount: number) => formatMoney(amount, candidate.brief.currency);
  if (!edits) return <div className="review-content">
    <div className="summary-box"><CalendarClock size={21} /><div><strong>{candidate.brief.type}</strong><p>{candidate.activities.filter((row) => row.active).length} activities · {candidate.costs.length} budget lines · {candidate.tasks.length} tasks</p></div></div>
    {search?.status === "candidate" && <div className="review-section">
      <h3>Changes to the entered catalog</h3>
      {candidate.costs.filter((row) => search.changedCosts.includes(row.id)).map((row) =>
        <div key={row.id}><span>{row.label}</span><strong>{selectedOption(row)?.label ?? "Cancelled"}</strong></div>)}
      <SearchSummary search={search} currency={candidate.brief.currency} />
    </div>}
  </div>;
  function cell(before: string, after: string) {
    return <div className="change-values"><span>{before}</span><ArrowRight size={13} /><strong>{after}</strong></div>;
  }
  return <div className="review-content">
    <div className="review-totals">
      <div><span>Budget</span>{cell(money(base.brief.budget), money(candidate.brief.budget))}</div>
      <div><span>Projected spend</span>{cell(money(edits.before.spend), money(edits.after.spend))}</div>
      <div><span>Reserve</span>{cell(money(edits.before.reserve), money(edits.after.reserve))}</div>
      <div><span>Headroom</span>{cell(money(edits.before.headroom), money(edits.after.headroom))}</div>
      {base.brief.guests !== candidate.brief.guests && <div><span>Guest count</span>{cell(String(base.brief.guests), String(candidate.brief.guests))}</div>}
    </div>
    {edits.costs.length + edits.activities.length + edits.tasks.length === 0 && <p className="subdued">No budget selections, scheduled activities or checklist items changed.</p>}
    {!!edits.costs.length && <div className="review-section"><h3>Budget selections</h3>{edits.costs.map(({ id, label, before, after }) => {
      const old = before && selectedOption(before); const next = selectedOption(after);
      const added = after.options.filter((option) => !before?.options.some((row) => row.id === option.id));
      return <div key={id}><span>{label}</span>{cell(old ? `${old.label} · ${money(lineTotal(old) ?? 0)}` : "Inactive", next ? `${next.label} · ${money(lineTotal(next) ?? 0)}` : "Cancelled")}
        {added.length > 0 && <small>Added options · {added.map((row) => row.label).join(" · ")}</small>}</div>;
    })}</div>}
    {!!edits.activities.length && <div className="review-section"><h3>Schedule</h3>{edits.activities.map(({ id, label, before, after }) => {
      const changedOccupancy = !!before && before.people !== after.people;
      const activity = (row: EventPlan["activities"][number]) => `${timeLabel(row.start)}–${timeLabel(row.end)}${changedOccupancy
        ? row.people === null ? " · headcount to confirm" : ` · ${row.people} people` : ""}`;
      return <div key={id}><span>{label}</span>{cell(before?.active ? activity(before) : "Inactive", after.active ? activity(after) : "Cancelled")}</div>;
    })}</div>}
    {!!edits.tasks.length && <div className="review-section"><h3>Checklist</h3>{edits.tasks.map(({ id, label, before, after }) => {
      const task = (row: EventPlan["tasks"][number], date: string) =>
        row.status === "superseded" ? "Superseded" : `${row.owner} · ${deadlineLabel(date, row.due)}${row.status === "done" ? " · Complete" : ""}`;
      return <div key={id}><span>{label}</span>{cell(before ? task(before, base.brief.date) : "New", task(after, candidate.brief.date))}
        {after.status !== "superseded" && <small>{after.criterion}</small>}</div>;
    })}</div>}
    {search && <SearchSummary search={search} currency={candidate.brief.currency} />}
    {!historical && <p className="review-note"><CircleAlert size={16} /> Apply updates your plan on this device. Supplier confirmation remains a checklist task.</p>}
  </div>;
}

export function Attempts({ attempts, run }: { attempts: Attempt[]; run?: Run }) {
  return <div className="attempts">{attempts.map((row) => <article key={row.attempt}>
    <div className={`attempt-icon ${row.status}`}>{row.status === "success" ? <Check size={14} /> : <X size={14} />}</div>
    <div><strong>{row.role}</strong><div className="attempt-stage">{row.stage}</div><p>{row.finding}</p>
      <small>{row.model} · {(row.latencyMs / 1000).toFixed(2)} s{row.inputTokens !== null ? ` · ${row.inputTokens} in / ${row.outputTokens ?? "—"} out` : ""}{row.thinkingTokens !== null ? ` · ${row.thinkingTokens} reasoning` : ""}</small>
      {row.responseId && <small className="response-id">Response {row.responseId}</small>}
    </div>
  </article>)}
  {!!run?.actions.length && <div className="review-section"><h3>Applied actions in candidate</h3>{run.actions.map((action, index) => <div key={index}><span>{action}</span></div>)}</div>}
  </div>;
}

export function Inspector({ plan, id, close, inspect, addOption }: {
  plan: EventPlan; id: string; close: () => void; inspect: (id: string) => void;
  addOption?: (costId: string, option: Option, detail: string) => Promise<void>;
}) {
  const [showOption, setShowOption] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const activity = plan.activities.find((row) => row.id === id);
  const task = plan.tasks.find((row) => row.id === id);
  const cost = plan.costs.find((row) => row.id === id);
  const evidence = plan.evidence.find((row) => row.id === id);
  const resource = plan.resources.find((row) => row.id === id);
  const option = plan.costs.flatMap((row) => row.options).find((row) => row.id === id);
  const risk = plan.risks.find((row) => row.id === id);
  const rule = plan.brief.requirements.find((row) => row.id === id);
  const main = activity ?? task ?? cost ?? resource ?? option ?? risk;
  const money = (value: number) => formatMoney(value, plan.brief.currency);
  const citations = task?.referenceIds ?? risk?.referenceIds ?? [];
  const refs = [...new Set([
    ...(activity?.after.map((edge) => edge.id) ?? []), ...(activity?.resourceIds ?? []),
    ...(activity?.costId ? [activity.costId] : []), ...(task?.linkedIds ?? []),
    ...(risk?.linkedIds ?? []), ...(resource?.capacity?.evidenceId ? [resource.capacity.evidenceId] : []),
    ...(option ? [option.evidenceId] : []), ...(rule ? [rule.targetId] : []),
    ...plan.tasks.filter((row) => row.linkedIds.includes(id)).map((row) => row.id),
  ])];

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!cost || !addOption) return;
    const data = new FormData(event.currentTarget);
    const price = readAmount(String(data.get("price") ?? ""));
    const feesText = String(data.get("fees") ?? "").trim();
    const fees = feesText ? readAmount(feesText) : null;
    const covered = String(data.get("coverage") ?? "").trim();
    if (price === null || (feesText && fees === null)) { setError("Enter valid amounts with up to two decimal places."); return; }
    const key = crypto.randomUUID().slice(0, 12);
    setSaving(true);
    try {
      await addOption(cost.id, { id: `entered-${key}`, label: String(data.get("label")), quantity: Number(data.get("quantity")), allInUnitPrice: price, additionalFees: fees, guestsCovered: covered ? Number(covered) : null, evidenceId: `source-${key}`, timing: [], followup: null }, String(data.get("source")));
      setShowOption(false);
      setError("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save the option.");
    } finally { setSaving(false); }
  }

  return <section className="inspector" aria-label="Entity inspector">
    <div className="inspector-header"><div><div className="eyebrow">INSPECTOR</div><h3>{main?.label ?? evidence?.source ?? rule?.kind.replaceAll("-", " ") ?? id}</h3></div><button className="icon-button" aria-label="Close inspector" onClick={close}><X size={18} /></button></div>
    <div className="inspector-body">
      <p className="entity-id">{id}</p>
      {activity && <><p>{timeLabel(activity.start)}–{timeLabel(activity.end)} · {activity.active ? activity.kind : "cancelled"}</p>{activity.after.map((edge) => <p key={edge.id} className="subdued">{edge.buffer} min after <button className="text-button" onClick={() => inspect(edge.id)}>{edge.id}</button></p>)}</>}
      {task && <><p>{task.owner} · {deadlineLabel(plan.brief.date, task.due)}</p><p>{task.criterion}</p><Status>{task.status}</Status></>}
      {resource && <p>{resource.capacity ? `${resource.capacity.count} ${resource.capacity.scope.replaceAll("-", " ")}` : "Capacity needs confirmation"} · {resource.exclusive ? "Exclusive use" : "Shared resource"}</p>}
      {risk && <p>{risk.owner} · {risk.response}</p>}
      {rule && <p>Target {rule.targetId}{"minute" in rule ? ` · ${timeLabel(rule.minute)} local time` : ""}</p>}
      {evidence && <><Status>{evidence.kind}</Status><p>{evidence.detail}</p></>}
      {option && <p>{option.quantity} × {money(option.allInUnitPrice)} · {option.additionalFees === null ? "fees unknown" : `${money(option.additionalFees)} in added fees`}</p>}
      {cost && <>
        <div className="commit-detail">{commitment(cost)}<span>Paid {money(cost.paid)}</span></div>
        <h4>Supplied options</h4>
        {cost.options.map((entry) => <article className="option-card" key={entry.id}><div><button className="row-link" onClick={() => inspect(entry.id)}>{entry.label}</button>{entry.id === cost.selection && <Status tone="purple">Selected</Status>}</div><p>{entry.quantity} × {money(entry.allInUnitPrice)} · {entry.additionalFees === null ? "fees unknown" : `${money(entry.additionalFees)} fees`}</p>{entry.guestsCovered && <p>Covers {entry.guestsCovered} guests</p>}<button className="text-button" onClick={() => inspect(entry.evidenceId)}>Price evidence <ChevronRight size={12} /></button></article>)}
        {cost.changeBy && <p className="subdued">Change deadline · {new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: plan.brief.timezone }).format(new Date(cost.changeBy))}</p>}
        {addOption && cost.commitment === "uncommitted" && !cost.paid && cost.options.length < 6 && <>
          <button className="button ghost small" onClick={() => setShowOption(!showOption)}>{showOption ? <X size={15} /> : <Plus size={15} />}{showOption ? "Cancel entry" : "Add supplied option"}</button>
          {showOption && <form className="option-form" onSubmit={submit}>
            <label>Option name<input name="label" required maxLength={110} /></label>
            <div className="form-grid"><label>Quantity<input name="quantity" type="number" min="1" max="100000" required defaultValue="1" /></label><label>All-in unit price<input name="price" inputMode="decimal" required /></label><label>Additional fees<input name="fees" inputMode="decimal" placeholder="Unknown" /></label><label>Guests covered<input name="coverage" type="number" min="1" max="100000" /></label></div>
            <label>Source and terms<textarea rows={2} name="source" maxLength={400} required /></label>
            {error && <p role="alert" className="form-error">{error}</p>}
            <button className="button primary small" disabled={saving}>Save option <ArrowDownRight size={15} /></button>
          </form>}
        </>}
      </>}
      {!!refs.length && <><h4>Linked entities</h4><div className="linked-entities">{refs.map((id) => <button key={id} className="text-button" onClick={() => inspect(id)}>{[...plan.activities, ...plan.tasks, ...plan.costs, ...plan.resources].find((row) => row.id === id)?.label ?? id} <ChevronRight size={13} /></button>)}</div></>}
      {!!citations.length && <><h4>Supporting references</h4><div className="linked-entities">{citations.map((id) => <button key={id} className="text-button" onClick={() => inspect(id)}>{id} <ChevronRight size={13} /></button>)}</div></>}
      <Findings checks={plan.validation.filter((row) => row.entityIds.includes(id))} />
    </div>
  </section>;
}
