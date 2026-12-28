import type { Metadata } from "next";
import Link from "next/link";
import { AppBar } from "@/components/app-bar";
import { SaveForm } from "@/components/save-form";
import { LocationsForm } from "@/components/settings/locations-form";
import { ScheduleForm } from "@/components/settings/schedule-form";
import { TokenField } from "@/components/settings/token-field";
import { NotificationsTab } from "@/components/settings/notifications-tab";
import { LinkedinCardView } from "@/components/settings/linkedin-card";
import { getLinkedinCard } from "@/lib/linkedin-connection";
import { Input, Select, Textarea } from "@/components/ui/input";
import { saveGeneralSettings, saveSearchPreferences, updateNotificationPreferences } from "@/lib/actions";
import { getSettingsData, isSearchQueued } from "@/lib/data";
import { LIMITS, searchFormValues, type SearchFormField } from "@/lib/settings";
import { timeZoneOptions } from "@/lib/time";
import { vapidConfig } from "@/lib/web-push";
import { ALL_NOTIFICATION_SWITCHES } from "@/lib/notification-messages";
import { SearchReviewCard } from "@/components/search-review/settings-card";
import { getSettingsReviewState } from "@/lib/search-review-store";
import { getWorkspace } from "@/lib/workspace";
import { hasDatabase } from "@/db";
import { stableJsonHash } from "@/lib/agent-task-contract";

export const metadata: Metadata = { title: "Settings" };
export const dynamic = "force-dynamic";
// Search now runs the posting re-check after responding, inside this limit.
export const maxDuration = 60;

const TABS = [
  { id: "general", label: "General" },
  { id: "search", label: "Search" },
  { id: "locations", label: "Where" },
  { id: "schedule", label: "Schedule" },
  { id: "notifications", label: "Notifications" },
] as const;
type Tab = (typeof TABS)[number]["id"];

const NOTIFICATION_SWITCHES = [
  { name: "highFitJobs", label: "New high-fit roles" },
  { name: "dailySummary", label: "Search summary after each run" },
  { name: "weeklyDigest", label: "Weekly digest" },
  { name: "tailoringReady", label: "CV suggestions ready" },
  { name: "requestAnswered", label: "Assistant answered a question" },
  { name: "interviewReminders", label: "Interview reminders" },
  { name: "followUpsDue", label: "Follow-ups due" },
  { name: "watchlistFindings", label: "Watchlist findings" },
  { name: "automationFailures", label: "Automation hit a problem" },
] as const;

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ tab?: string; review?: string }> }) {
  const { tab: requested, review: reviewFlash } = await searchParams;
  const tab: Tab = TABS.some((option) => option.id === requested) ? requested as Tab : "general";
  const [{ settings, preferences, target, timeZone }, searchQueued, review, workspace, linkedin] = await Promise.all([
    getSettingsData(),
    tab === "schedule" ? isSearchQueued() : Promise.resolve(false),
    tab === "search" && hasDatabase() ? getSettingsReviewState() : Promise.resolve(null),
    tab === "search" && hasDatabase() ? getWorkspace() : Promise.resolve(null),
    tab === "search" ? getLinkedinCard() : Promise.resolve(null),
  ]);
  // A field of "What to look for" starts again from its saved value when that value changes; the form and its other fields stay as they are.
  const saved = searchFormValues(settings);
  const fieldKey = (field: SearchFormField) => `${field}:${stableJsonHash(saved[field]).slice(0, 16)}`;

  return <>
    <AppBar title="Settings" back="/more" />
    <nav className="scroller settings-tabs" aria-label="Section">{TABS.map((option) => <Link key={option.id} aria-current={tab === option.id ? "page" : undefined} className={`seg ${tab === option.id ? "active" : ""}`} href={option.id === "general" ? "/settings" : `/settings?tab=${option.id}`}>{option.label}</Link>)}</nav>

    {tab === "general" && <SaveForm action={saveGeneralSettings} className="card card-pad settings-card">
      <h2>General</h2>
      <p className="small muted">Edit the workspace name, owner, assistant label, locale, and stable candidate ID in <Link className="link" href="/onboarding?edit=1">Workspace identity</Link>.</p>
      <div><label className="label" htmlFor="tz">Time zone</label><Select id="tz" name="timeZone" defaultValue={timeZone}>{timeZoneOptions().map((zone) => <option value={zone} key={zone}>{zone.replaceAll("_", " ")}</option>)}</Select></div>
      <div className="field-grid">
        <div><label className="label" htmlFor="apps">Applications per week</label><Input id="apps" type="number" name="applicationsTarget" min={0} max={50} inputMode="numeric" defaultValue={target?.applicationsTarget ?? 3} required /></div>
        <div><label className="label" htmlFor="convs">Recruiter conversations per week</label><Input id="convs" type="number" name="conversationsTarget" min={0} max={50} inputMode="numeric" defaultValue={target?.conversationsTarget ?? 2} required /></div>
        <div><label className="label" htmlFor="followup">Follow up after (days)</label><Input id="followup" type="number" name="followUpDays" min={1} max={90} inputMode="numeric" defaultValue={settings.followUpDays} required /></div>
      </div>
    </SaveForm>}

    {tab === "search" && <div className="stack">
    {review && <SearchReviewCard active={review.active} lastApplied={review.lastApplied} assistantLabel={workspace?.assistantLabel.trim() || "Assistant"} timeZone={timeZone} flash={reviewFlash} />}
    <SaveForm action={saveSearchPreferences} className="card card-pad settings-card">
      <h2>What to look for</h2>
      <TokenField key={fieldKey("targetRoles")} name="targetRoles" label="Target roles" initial={settings.targetRoles} limit={LIMITS.roles} placeholder="Technical programme manager" />
      <div key={fieldKey("minimumFitScore")}>
        <div className="between"><label className="label" htmlFor="min-fit" style={{ margin: 0 }}>Minimum fit score</label><output className="score sm good" htmlFor="min-fit">{settings.minimumFitScore}</output></div>
        <input id="min-fit" className="range" type="range" name="minimumFitScore" min={0} max={100} step={5} defaultValue={settings.minimumFitScore} style={{ marginTop: 8 }} />
      </div>
      <TokenField key={fieldKey("languages")} name="languages" label="Languages I can work in" initial={settings.languages} limit={LIMITS.languages} placeholder="English" />
      <TokenField key={fieldKey("excludedCompanies")} name="excludedCompanies" label="Skip these companies" initial={settings.excludedCompanies} limit={LIMITS.companies} placeholder="Company name" />
      <TokenField key={fieldKey("excludedKeywords")} name="excludedKeywords" label="Roles to exclude" initial={settings.excludedKeywords} limit={LIMITS.keywords} placeholder="Essential hands-on ML research" />
      <div key={fieldKey("notesMd")}><label className="label" htmlFor="notes">Additional role preferences <span className="opt">optional</span></label><Textarea id="notes" name="notesMd" defaultValue={settings.notesMd ?? ""} style={{ minHeight: 64 }} /><p className="small muted">Use Where for locations and work arrangements. The language and minimum-score settings above apply directly.</p></div>
    </SaveForm>
    {linkedin && <LinkedinCardView card={linkedin} timeZone={timeZone} />}
    </div>}

    {tab === "locations" && <LocationsForm locations={settings.locations} workModes={settings.workModes} remote={settings.remote} />}

    {tab === "schedule" && <ScheduleForm schedule={settings.schedule} tailorCvSuggestions={settings.tailorCvSuggestions} timeZone={timeZone} searchQueued={searchQueued} />}

    {tab === "notifications" && <NotificationsTab publicKey={vapidConfig()?.publicKey ?? null} switches={ALL_NOTIFICATION_SWITCHES.map((key) => (preferences[key] ? "1" : "0")).join("")}>
      <SaveForm action={updateNotificationPreferences} className="card card-pad settings-card">
      <h2>What to send</h2>
      <div>{NOTIFICATION_SWITCHES.map((item) => <label className="switch-row" key={item.name}><span className="switch-text">{item.label}</span><span className="switch"><input type="checkbox" name={item.name} defaultChecked={preferences[item.name]} /><span /></span></label>)}</div>
      <div className="field-grid">
        <div><label className="label" htmlFor="notify-min">High-fit means a score of at least</label><Input id="notify-min" type="number" name="minimumFitScore" min={0} max={100} inputMode="numeric" defaultValue={preferences.minimumFitScore} required /></div>
        <div><label className="label" htmlFor="remind">Remind me before an interview</label><Select id="remind" name="interviewReminderHours" defaultValue={String(preferences.interviewReminderHours)}>{[1, 2, 3, 6, 12, 24, 48].map((hours) => <option value={hours} key={hours}>{hours === 1 ? "1 hour" : hours < 24 ? `${hours} hours` : hours === 24 ? "1 day" : "2 days"} before</option>)}</Select></div>
      </div>
      </SaveForm>
    </NotificationsTab>}
  </>;
}
