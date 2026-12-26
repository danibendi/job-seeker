"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Search } from "lucide-react";
import { queueSearchNow } from "@/lib/actions";
import { Button } from "@/components/ui/button";

/** `running` says a worker has started the queued search, so the label does not read "queued" beside a running row. */
export function SearchNow({ queued, running = false, className = "btn-secondary btn-sm" }: { queued: boolean; running?: boolean; className?: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const router = useRouter();
  if (queued) return <span className="pill brand"><Check aria-hidden />{running ? "Search running" : "Search queued"}</span>;
  return <>
    <Button className={className} type="button" disabled={pending} onClick={async () => {
      setError("");
      setPending(true);
      try {
        await queueSearchNow();
        router.refresh();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not queue a search");
      } finally {
        setPending(false);
      }
    }}><Search aria-hidden />{pending ? "Queueing…" : "Search now"}</Button>
    {error && <span className="error tiny" role="alert">{error}</span>}
  </>;
}
