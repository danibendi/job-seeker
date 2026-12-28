"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { SubmitButton } from "@/components/submit-button";
import { wakeAfterSubmit } from "@/lib/router-wake";

type Props<Result> = {
  action: (form: FormData) => Promise<Result>;
  children: React.ReactNode;
  label?: string;
  pendingLabel?: string;
  buttonClass?: string;
  className?: string;
  /** Called with what the action returned, after it succeeds. */
  onSaved?: (result: Result) => void;
  /** Accessible name for the button when its visible label is not specific enough. */
  buttonAriaLabel?: string;
};

/**
 * A form that reports "Saved" or the server error inline instead of navigating away. The refresh after a save starts
 * the wake again: the one its submission started lasts 30 seconds, and a slow save can answer later (DEV-140).
 */
export function SaveForm<Result = void>({ action, children, label = "Save", pendingLabel = "Saving…", buttonClass = "btn-primary", className = "", onSaved, buttonAriaLabel }: Props<Result>) {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  return <form
    className={className}
    onChange={() => setMessage("")}
    action={async (form) => {
      setMessage("");
      try { const result = await action(form); setFailed(false); setMessage("Saved"); onSaved?.(result); window.setTimeout(() => { wakeAfterSubmit(); router.refresh(); }, 0); } catch (cause) { setFailed(true); setMessage(cause instanceof Error ? cause.message : "That did not save. Please retry."); }
    }}
  >
    {children}
    <div className="settings-foot">
      <SubmitButton className={buttonClass} pendingLabel={pendingLabel} aria-label={buttonAriaLabel}>{label}</SubmitButton>
      <span role="status" className={`status ${failed ? "bad" : ""}`}>{message}</span>
    </div>
  </form>;
}
