"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { resumeAssistant } from "@/lib/actions";
import { Button } from "@/components/ui/button";

/** Resume on Activity's status row after a usage limit: lifts the pause and reruns the held work. */
export function ResumeAssistant({ assistantLabel }: { assistantLabel: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const router = useRouter();
  return <span className="resume-action">
    <Button className="btn-secondary btn-sm" type="button" disabled={pending} aria-label={`Resume ${assistantLabel}`} onClick={async () => {
      setError("");
      setPending(true);
      try {
        await resumeAssistant();
        router.refresh();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not resume");
        router.refresh();
      } finally {
        setPending(false);
      }
    }}>{pending ? "Resuming…" : "Resume"}</Button>
    {error && <span className="error tiny" role="alert">{error}</span>}
  </span>;
}
