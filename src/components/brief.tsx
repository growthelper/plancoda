"use client";

import { useState, type FormEvent } from "react";
import { ArrowRight, ArrowUpRight, CalendarDays, ChevronDown, CircleCheck, ClipboardCheck, ListChecks, LockKeyhole, Sparkles, Wallet } from "lucide-react";
import { readAmount } from "@/domain/money";
import { briefSchema, catalogSchema, type Brief, type Catalog } from "@/domain/schema";
import { inputConflicts } from "@/domain/validate";

const clock = (value: string) => {
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
};

export function Brand() {
  return <div className="brand"><span className="brand-mark" aria-hidden="true"><svg viewBox="0 0 32 32"><path d="M9 25V8h8a5 5 0 0 1 0 10h-4m4 7h7" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" /></svg></span><span>Plancoda</span></div>;
}

export function BriefScreen({ connected, onCreate, onSample, onOperations, onBack }: {
  connected: boolean | null; onCreate: (brief: Brief, catalog: Catalog) => void; onSample: () => void; onOperations: () => void; onBack?: () => void;
}) {
  const [error, setError] = useState("");
  const [catalogName, setCatalogName] = useState("");
  const [catalogText, setCatalogText] = useState("");
  const [requirements, setRequirements] = useState<Brief["requirements"]>([]);
  const [zone] = useState(() => typeof window === "undefined" ? "America/New_York" : Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const raw = (key: string) => String(values.get(key) ?? "");
    const parsed = briefSchema.safeParse({
      type: raw("type"), date: raw("date"), budget: readAmount(raw("budget")), guests: Number(raw("guests")),
      currency: raw("currency"), timezone: raw("timezone"), reserveBps: Math.round(Number(raw("reserve")) * 100),
      accessStart: clock(raw("opening")), accessEnd: raw("closing") === "23:59" ? 1439 : clock(raw("closing")),
      notes: raw("notes"), requirements,
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      setError(`Check ${String(issue.path[0] ?? "the brief")}. ${issue.message}`);
      return;
    }
    const conflict = inputConflicts(parsed.data);
    if (conflict.length) { setError(conflict.join(" ")); return; }
    let rawCatalog: unknown = { evidence: [], resources: [], costs: [] };
    if (catalogText.trim()) {
      try { rawCatalog = JSON.parse(catalogText); }
      catch { setError("Enter valid JSON for the optional catalog."); return; }
    }
    const catalog = catalogSchema.safeParse(rawCatalog);
    if (!catalog.success) { setError(`Check the catalog field ${catalog.error.issues[0]?.path.join(".") || "at the root"}.`); return; }
    setError("");
    onCreate(parsed.data, catalog.data);
  }

  return <div className="brief-page">
    <header className="brief-nav">
      <Brand />
      <div className="nav-right">
        <span className="connection"><i className={connected ? "connected" : ""} />{connected === null ? "Checking connection" : connected ? "Live inference" : "Local workspace"}</span>
        <button className="button ghost small" onClick={onOperations}>AI Ops</button>
        {onBack && <button className="button ghost small" onClick={onBack}>Back to workspace <ArrowUpRight size={15} /></button>}
      </div>
    </header>
    <main className="brief-main">
      <section className="intro">
        <div className="eyebrow"><Sparkles size={14} /> EVENT PLANNING WORKSPACE</div>
        <h1>Plans that<br />survive <em>change.</em></h1>
        <p>Build your schedule, budget, and checklist together. When the budget moves, see exactly what needs to change.</p>
        <button className="sample-preview" onClick={onSample}>
          <span className="sample-picture" aria-hidden="true"><CalendarDays size={22} /></span>
          <span><span className="sample-label">Explore a sample event</span><strong>Northstar Product Summit</strong></span>
          <ArrowUpRight size={19} className="sample-arrow" />
        </button>
        <div className="intro-features">
          <span><CalendarDays size={14} /> Schedule</span>
          <span><Wallet size={14} /> Budget</span>
          <span><ListChecks size={14} /> Checklist</span>
        </div>
      </section>
      <section className="brief-card">
        <div className="form-heading"><div className="form-icon"><ClipboardCheck size={23} /></div><h2>Tell us about your event</h2><p>Start with the essentials. Add any constraints you already know.</p></div>
        <form onSubmit={submit}>
          <label>Event type or name<input name="type" maxLength={110} required placeholder="e.g. Community arts workshop" /></label>
          <label>Event date<input name="date" type="date" required /></label>
          <div className="form-grid">
            <label>Total budget<div className="input-combo"><select name="currency" defaultValue="USD" aria-label="Budget currency">{["USD", "INR", "EUR", "GBP", "CAD", "AUD"].map((code) => <option key={code}>{code}</option>)}</select><input name="budget" inputMode="decimal" placeholder="8500" required /></div></label>
            <label>Guest count<input name="guests" type="number" min="1" max="100000" required placeholder="120" /></label>
          </div>
          <details className="advanced">
            <summary><span>Assumptions and constraints</span><ChevronDown size={16} /></summary>
            <div className="advanced-content">
              <p>One day at one venue. Local time and a 10% reserve by default.</p>
              <div className="form-grid">
                <label>Venue opens<input name="opening" type="time" defaultValue="08:00" required /></label>
                <label>Venue closes<input name="closing" type="time" defaultValue="22:00" required /></label>
                <label>Timezone<input name="timezone" defaultValue={zone} required suppressHydrationWarning /></label>
                <label>Reserve %<input name="reserve" type="number" min="0" max="99.99" step="0.01" defaultValue="10" required /></label>
              </div>
              <label>Must-haves and known constraints<textarea name="notes" rows={3} maxLength={1250} placeholder="Keep the booked room and include enough time for wheelchair-accessible setup." /></label>
              <div className="rules">
                <div className="rules-heading"><strong>Enforced requirements</strong><button type="button" className="text-button" disabled={requirements.length >= 24} onClick={() => setRequirements([...requirements, { id: `requirement-${crypto.randomUUID().slice(0, 8)}`, targetId: "", kind: "keep-activity" }])}>Add requirement</button></div>
                {requirements.map((rule, index) => <div className="rule-row" key={rule.id}>
                  <select aria-label="Requirement type" value={rule.kind} onChange={(event) => {
                    const kind = event.target.value as typeof rule.kind;
                    const item = { id: rule.id, targetId: rule.targetId, kind, ...(kind === "start-by" || kind === "start-after" ? { minute: 720 } : {}) } as typeof rule;
                    setRequirements(requirements.map((entry, at) => at === index ? item : entry));
                  }}>
                    <option value="keep-activity">Keep an activity</option><option value="keep-cost">Keep a cost line</option><option value="guest-coverage">Cover every guest</option><option value="start-by">Starts by</option><option value="start-after">Starts at or after</option>
                  </select>
                  <input required aria-label="Target entity ID" placeholder="e.g. check-in" value={rule.targetId} onChange={(event) => setRequirements(requirements.map((entry, at) => at === index ? { ...entry, targetId: event.target.value } : entry))} />
                  {"minute" in rule && <input required type="time" aria-label="Required start" value={`${String(Math.floor(rule.minute / 60)).padStart(2, "0")}:${String(rule.minute % 60).padStart(2, "0")}`} onChange={(event) => setRequirements(requirements.map((entry, at) => at === index ? { ...rule, minute: clock(event.target.value) } : entry))} />}
                  <button type="button" className="text-button" onClick={() => setRequirements(requirements.filter((entry) => entry.id !== rule.id))}>Remove</button>
                </div>)}
              </div>
              <label>Optional cost and resource catalog<textarea rows={4} spellCheck={false} value={catalogText} onChange={(event) => setCatalogText(event.target.value)} placeholder={'{"evidence":[],"resources":[],"costs":[]}'} /></label>
              <label className="catalog-upload">Or import catalog JSON <span>{catalogName}</span><input aria-label="Import catalog JSON" type="file" accept=".json,application/json" onChange={async (event) => {
                const file = event.target.files?.[0];
                if (!file) return;
                if (file.size > 180_000) { setError("Catalog file exceeds 180 KB."); return; }
                setCatalogText(await file.text());
                setCatalogName(file.name);
                setError("");
              }} /></label>
            </div>
          </details>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="button primary create-button" type="submit">Create plan <ArrowRight size={18} /></button>
          <p className="local-note">{connected ? <LockKeyhole size={13} /> : <CircleCheck size={14} />}{connected ? "Revisions are stored on this device." : "Sample available. Live generation requires a connected endpoint."}</p>
        </form>
      </section>
    </main>
    <footer className="brief-footer"><span>Plancoda</span><span>One-day events · Single organizer</span></footer>
  </div>;
}
