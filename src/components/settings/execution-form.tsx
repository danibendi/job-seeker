import { SaveForm } from "@/components/save-form";
import { Input, Select } from "@/components/ui/input";
import { saveAgentExecution } from "@/lib/actions";
import type { AgentExecutionSettingsRecord } from "@/lib/agent-tasks";
import { EXECUTOR_LABELS, selectableExecutors, supportedExecutor } from "@/lib/executor-options";

const ROLES = [
  { key: "searchExecutor", label: "Searches and questions" },
  { key: "evaluationExecutor", label: "LinkedIn evaluation" },
] as const;

const LIMITS = [
  { key: "maxPages", label: "Page safety limit per search chunk", min: 1, max: 1000 },
  { key: "maxDetailFetches", label: "Detail safety limit per search chunk", min: 0, max: 10000 },
  { key: "maxDurationSeconds", label: "Run time limit per chunk (seconds)", min: 60, max: 7200 },
] as const;

/** Operator → Setup: who runs the work, which sources searches use, and their limits. */
export function ExecutionForm({ settings, maxJobs }: { settings: AgentExecutionSettingsRecord; maxJobs: number }) {
  const offered = selectableExecutors();
  return <SaveForm action={saveAgentExecution} className="card card-pad settings-card">
    <h2>Who runs the work</h2>
    <div className="field-grid">{ROLES.map(({ key, label }) => {
      const current = supportedExecutor(settings[key], offered);
      // One supported executor: nothing to choose, so show it as text. Saving assigns it.
      if (offered.length === 1) return <div key={key}>
        <span className="label">{label}</span>
        <div className="fixed-choice">{EXECUTOR_LABELS[offered[0]]}</div>
        {current === "unassigned" && <p className="small muted" style={{ marginTop: 4 }}>Not assigned yet. Save to assign it.</p>}
        <input type="hidden" name={key} value={offered[0]} />
      </div>;
      return <div key={key}><label className="label" htmlFor={key}>{label}</label><Select id={key} name={key} defaultValue={current}><option value="unassigned">Choose later — keep queued</option>{offered.map((executor) => <option value={executor} key={executor}>{EXECUTOR_LABELS[executor]}</option>)}</Select></div>;
    })}</div>
    <fieldset style={{ border: 0, padding: 0 }}><legend className="label">Sources</legend>{[{ id: "watchlist", label: "Watchlist sites" }, { id: "public", label: "Exploratory public web search (coverage not guaranteed)" }, { id: "linkedin", label: "LinkedIn" }].map(({ id, label }) => <label className="switch-row" key={id}><span>{label}</span><input type="checkbox" name="searchSources" value={id} defaultChecked={settings.searchSources.includes(id)} /></label>)}</fieldset>
    {/* Labels here differ in length; bottom alignment keeps the boxes level when one wraps. */}
    <div className="field-grid" style={{ alignItems: "end" }}>
      <div><label className="label" htmlFor="max-jobs">Watchlist and web search: roles saved per search, at most</label><Input id="max-jobs" name="maxJobs" type="number" inputMode="numeric" min={1} max={100} required defaultValue={maxJobs} /></div>
      {LIMITS.map(({ key, label, min, max }) => <div key={key}><label className="label" htmlFor={key}>{label}</label><Input id={key} name={key} type="number" min={min} max={max} required defaultValue={settings[key]} /></div>)}
    </div>
    <p className="small muted">With Watchlist sites on, each search first checks the Watchlist sites that are due. Job Seeker reads the full job list of sites on Greenhouse, Lever or Ashby itself; the assistant reads the others and may miss roles.</p>
  </SaveForm>;
}
