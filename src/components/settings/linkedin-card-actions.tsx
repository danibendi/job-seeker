"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { cancelLinkedinConnect, connectLinkedin } from "@/lib/actions";

/** Connect, Sign in again and Try again all start a new hosted sign-in. */
export function LinkedinStartButton({ label, className }: { label: string; className: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  return <>
    <Button type="button" className={className} disabled={pending} aria-disabled={pending} onClick={() => start(async () => {
      setError("");
      try {
        const result = await connectLinkedin();
        if (result.error) setError(result.error);
        else router.refresh();
      } catch {
        setError("That did not start. Please retry.");
      }
    })}>{pending ? "Starting…" : label}</Button>
    {error && <span role="status" className="status bad">{error}</span>}
  </>;
}

export function LinkedinCancelButton({ taskId }: { taskId: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  return <>
    <Button type="button" className="btn-secondary" disabled={pending} aria-disabled={pending} onClick={() => start(async () => {
      setError("");
      try {
        await cancelLinkedinConnect(taskId);
        router.refresh();
      } catch {
        setError("That did not cancel. Please retry.");
      }
    })}>{pending ? "Cancelling…" : "Cancel"}</Button>
    {error && <span role="status" className="status bad">{error}</span>}
  </>;
}

/** Home's "Sign in to LinkedIn again" links here; bring the card into view after the page loads. */
export function LinkedinCardAnchor() {
  useEffect(() => {
    if (window.location.hash === "#linkedin") document.getElementById("linkedin")?.scrollIntoView({ block: "start" });
  }, []);
  return null;
}
