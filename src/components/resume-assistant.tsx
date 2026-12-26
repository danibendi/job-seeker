"use client";

import { useState } from "react";
import { resumeAssistant } from "@/lib/actions";
import { wakeAfterSubmit } from "@/lib/router-wake";
import { Button } from "@/components/ui/button";

/** Resume on Activity's status row after a usage limit: lifts the pause and reruns the held work. */
export function ResumeAssistant({ assistantLabel }: { assistantLabel: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  return <span className="resume-action">
    <Button className="btn-secondary btn-sm" type="button" disabled={pending} aria-label={`Resume ${assistantLabel}`} onClick={async () => {
      setError("");
      setPending(true);
      try {
        wakeAfterSubmit();
        await resumeAssistant();
        // A full reload shows the new status and requeued search even when a
        // client refresh would be cancelled by a concurrent one (DEV-140).
        window.location.reload();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not resume");
        setPending(false);
      }
    }}>{pending ? "Resuming…" : "Resume"}</Button>
    {error && <span className="error tiny" role="alert">{error}</span>}
  </span>;
}
