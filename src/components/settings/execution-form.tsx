import { SaveForm } from "@/components/save-form";
import { Input, Select } from "@/components/ui/input";
import { saveAgentExecution } from "@/lib/actions";
import type { AgentExecutionSettingsRecord } from "@/lib/agent-tasks";

const LIMITS = [
  { key: "maxPages", label: "Page safety limit per search chunk", min: 1, max: 1000 },
  { key: "maxDetailFetches", label: "Detail safety limit per search chunk", min: 0, max: 10000 },
  { key: "maxDurationSeconds", label: "Run time limit per chunk (seconds)", min: 60, max: 7200 },
] as const;

/** Operator → Setup: who runs the work, which sources searches use, and their limits. */
export function ExecutionForm({ settings, maxJobs }: { settings: AgentExecutionSettingsRecord; maxJobs: number }) {
  return <SaveForm action={saveAgentExecution} className="card card-pad settings-card">
    <h2>Who runs the work</h2>
    <div className="field-grid">{[{ key: "searchExecutor", label: "Searches and questions" }, { key: "evaluationExecutor", label: "LinkedIn evaluation" }].map(({ key, label }) => <div key={key}><label className="label" htmlFor={key}>{label}</label><Select id={key} name={key} defaultValue={settings[key as "searchExecutor" | "evaluationExecutor"]}><option value="unassigned">Choose later — keep queued</option><option value="api">Direct model API</option><option value="hermes">Hermes</option><option value="codex">Codex</option></Select></div>)}</div>
    <fieldset style={{ border: 0, padding: 0 }}><legend className="label">Sources</legend>{[{ id: "public", label: "Exploratory public web search (coverage not guaranteed)" }, { id: "linkedin", label: "LinkedIn" }].map(({ id, label }) => <label className="switch-row" key={id}><span>{label}</span><input type="checkbox" name="searchSources" value={id} defaultChecked={settings.searchSources.includes(id)} /></label>)}</fieldset>
    <div className="field-grid">
      <div><label className="label" htmlFor="max-jobs">Public roles saved per search, at most</label><Input id="max-jobs" name="maxJobs" type="number" inputMode="numeric" min={1} max={100} required defaultValue={maxJobs} /></div>
      {LIMITS.map(({ key, label, min, max }) => <div key={key}><label className="label" htmlFor={key}>{label}</label><Input id={key} name={key} type="number" min={min} max={max} required defaultValue={settings[key]} /></div>)}
    </div>
  </SaveForm>;
}
