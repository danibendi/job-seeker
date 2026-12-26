"use client";

import { useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";
import { addAgency, addWatchlistSource, removeWatchlistSource, updateAgency, updateWatchlistSource } from "@/lib/actions";
import { SaveForm } from "@/components/save-form";
import { Sheet } from "@/components/sheet";
import { SubmitButton } from "@/components/submit-button";
import { Button } from "@/components/ui/button";
import { Input, Select, Textarea } from "@/components/ui/input";
import { revealWhenRendered, watchlistRowId, watchlistTabAfterAdd } from "@/components/reveal-row";
import { AGENCY_STATUS_LABELS, SOURCE_KIND_LABELS } from "@/lib/directory-labels";

/**
 * A site's name as typed: words of letters, digits and hyphens joined by dots, the last one starting with a letter.
 * So not a single word (Northwind, none, localhost), not a number (12.50, an address of numbers), and nothing with ":" or "@" in it.
 */
const SITE = /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}_-]*[\p{L}\p{N}])?\.)+\p{L}[\p{L}\p{N}-]*[\p{L}\p{N}]$/u;

/**
 * A link typed without a scheme, such as job-boards.example.com/team, gets https:// in front.
 * Only when it starts with a site's name (a port and a leading // are fine). Anything else stays as
 * typed, for the browser or the app to refuse as before: a link with a scheme, an email address,
 * a name, a path, text with a space. With https:// in front many of those would pass every check and save.
 */
export function withScheme(value: string) {
  const link = value.trim();
  if (!link || /\s/.test(link)) return value;
  const rest = link.startsWith("//") ? link.slice(2) : link;
  const site = rest.split(/[/?#]/, 1)[0].replace(/:\d+$/, "");
  return SITE.test(site) ? `https://${rest}` : value;
}

/**
 * The link fields are type="url", which the browser refuses without a scheme ("Please enter a URL").
 * Completing the link when the field is left, and on Enter before the browser checks the form, lets
 * the person see the full address before it is saved.
 */
function fillScheme(input: HTMLInputElement) {
  const link = withScheme(input.value);
  if (link !== input.value) input.value = link;
}
const completeLink = {
  onBlur: (event: React.FocusEvent<HTMLInputElement>) => fillScheme(event.currentTarget),
  onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => { if (event.key === "Enter") fillScheme(event.currentTarget); },
  // The form sent with the field still in focus (a tap on the button does not always take focus out of
  // it): the browser has refused the link as typed, so complete it and send the form again.
  onInvalid: (event: React.FormEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    if (withScheme(input.value) === input.value) return;
    fillScheme(input);
    if (!input.validity.valid) return;
    event.preventDefault();
    const form = input.form;
    window.setTimeout(() => form?.requestSubmit(), 0);
  },
};

export function AddAgency() {
  const [open, setOpen] = useState(false);
  return <>
    <Button className="btn-primary btn-sm" type="button" onClick={() => setOpen(true)}><Plus aria-hidden />Add</Button>
    <Sheet open={open} onClose={() => setOpen(false)} title="Add agency" initialFocus="input">
      <SaveForm action={addAgency} label="Add agency" pendingLabel="Adding…" className="field-group" onSaved={() => setOpen(false)}>
        <div className="field-grid">
          <div className="wide"><label className="label" htmlFor="agency-name">Name</label><Input id="agency-name" name="name" required maxLength={240} /></div>
          <div><label className="label" htmlFor="agency-website">Website <span className="opt">optional</span></label><Input id="agency-website" name="website" type="url" inputMode="url" placeholder="https://" {...completeLink} /></div>
          <div><label className="label" htmlFor="agency-status">Status</label><Select id="agency-status" name="status" defaultValue="not_contacted">{Object.entries(AGENCY_STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</Select></div>
          <div><label className="label" htmlFor="agency-contact">Contact <span className="opt">optional</span></label><Input id="agency-contact" name="contactName" placeholder="Name" /></div>
          <div><label className="label" htmlFor="agency-contact-role">Their role <span className="opt">optional</span></label><Input id="agency-contact-role" name="contactRole" /></div>
          <div className="wide"><label className="label" htmlFor="agency-contact-email">Contact email <span className="opt">optional</span></label><Input id="agency-contact-email" name="contactEmail" type="email" inputMode="email" /></div>
          <div className="wide"><label className="label" htmlFor="agency-notes">Notes <span className="opt">optional</span></label><Textarea id="agency-notes" name="notesMd" placeholder="One point per line" style={{ minHeight: 64 }} /></div>
        </div>
      </SaveForm>
    </Sheet>
  </>;
}

export function AgencyEditor({ agency }: { agency: { id: string; status: keyof typeof AGENCY_STATUS_LABELS; notesMd: string | null } }) {
  return <SaveForm action={updateAgency} label="Save" buttonClass="btn-secondary btn-sm" className="stack" >
    <input type="hidden" name="agencyId" value={agency.id} />
    <div className="field-grid">
      <div><label className="label" htmlFor={`status-${agency.id}`}>Status</label><Select id={`status-${agency.id}`} name="status" defaultValue={agency.status}>{Object.entries(AGENCY_STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</Select></div>
      <div className="wide"><label className="label" htmlFor={`notes-${agency.id}`}>Notes</label><Textarea id={`notes-${agency.id}`} name="notesMd" defaultValue={agency.notesMd ?? ""} placeholder="One point per line" style={{ minHeight: 64 }} /></div>
    </div>
  </SaveForm>;
}

export function AddSource({ kind }: { kind: keyof typeof SOURCE_KIND_LABELS }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  // Show the new row: switch to its tab when it belongs to another one, then scroll to it and tint it.
  const onSaved = (saved: { id: string; kind: string }) => {
    setOpen(false);
    const tab = watchlistTabAfterAdd(kind, saved.kind);
    if (tab) router.push(tab, { scroll: false });
    revealWhenRendered(watchlistRowId(saved.id));
  };
  return <>
    <Button className="btn-primary btn-sm" type="button" onClick={() => setOpen(true)}><Plus aria-hidden />Add</Button>
    <Sheet open={open} onClose={() => setOpen(false)} title="Add source" initialFocus="input">
      <SaveForm action={addWatchlistSource} label="Add source" pendingLabel="Adding…" className="field-group" onSaved={onSaved}>
        <div className="field-grid">
          <div className="wide"><label className="label" htmlFor="source-label">Name</label><Input id="source-label" name="label" required maxLength={240} placeholder="Northwind careers" /></div>
          <div className="wide"><label className="label" htmlFor="source-url">Link</label><Input id="source-url" name="url" type="url" inputMode="url" required placeholder="https://" {...completeLink} /></div>
          <div><label className="label" htmlFor="source-kind">Type</label><Select id="source-kind" name="kind" defaultValue={kind}>{Object.entries(SOURCE_KIND_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</Select></div>
          <div><label className="label" htmlFor="source-cadence">Check</label><Select id="source-cadence" name="cadence" defaultValue="daily"><option value="daily">Daily</option><option value="weekly">Weekly</option></Select></div>
        </div>
      </SaveForm>
    </Sheet>
  </>;
}

/** The No beside Yes. Once Yes is sent the removal is under way and No could no longer keep the site, so it waits with Yes. */
function KeepWatching({ onKeep }: { onKeep: () => void }) {
  const { pending } = useFormStatus();
  return <Button className="btn-ghost btn-sm" type="button" aria-label="No, keep watching" autoFocus disabled={pending} onClick={onKeep}>No</Button>;
}

/**
 * Stop watching removes the site and what was recorded for it at once, with no way back, so it asks first.
 * Yes appears where Stop watching was, so for half a second it does nothing: the second tap of a double tap is not an answer.
 */
export function SourceEditor({ source }: { source: { id: string; cadence: "daily" | "weekly" } }) {
  const [asking, setAsking] = useState(false);
  const askedAt = useRef(0);
  return <div className="between" style={{ gap: 8, flexWrap: "wrap" }}>
    <SaveForm action={updateWatchlistSource} label="Save" buttonClass="btn-secondary btn-sm" className="cluster" >
      <input type="hidden" name="sourceId" value={source.id} />
      <label className="cluster" style={{ gap: 6 }}><span className="small muted">Check</span><Select name="cadence" defaultValue={source.cadence} aria-label="Check frequency" style={{ width: "auto", minHeight: 38, padding: "6px 30px 6px 10px", fontSize: 14 }}><option value="daily">Daily</option><option value="weekly">Weekly</option></Select></label>
    </SaveForm>
    {asking
      ? <form action={removeWatchlistSource} className="cluster" style={{ gap: 6, flexWrap: "nowrap" }} role="group" aria-label="Stop watching?">
        <input type="hidden" name="sourceId" value={source.id} />
        <span className="small">Stop watching?</span>
        <SubmitButton className="btn-danger btn-sm" pendingLabel="Removing…" aria-label="Yes, stop watching" onClick={(event) => { if (performance.now() - askedAt.current < 500) event.preventDefault(); }}>Yes</SubmitButton>
        <KeepWatching onKeep={() => setAsking(false)} />
      </form>
      : <Button className="btn-danger btn-sm" type="button" onClick={() => { askedAt.current = performance.now(); setAsking(true); }}><Trash2 aria-hidden />Stop watching</Button>}
  </div>;
}
