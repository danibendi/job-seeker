"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Search } from "lucide-react";
import { AppBar } from "@/components/app-bar";
import { ReviewError } from "@/components/search-review/review-form";
import { queueSearchNow } from "@/lib/actions";
import { SETUP_PLACE } from "@/lib/executor-options";
import { Button } from "@/components/ui/button";

/** The reason a search was refused, with the place to put it right as a link. */
function Reason({ error }: { error: string }) {
  const [before, after] = error.split(SETUP_PLACE);
  return after === undefined ? error : <>{before}<Link className="link" href="/operator?tab=setup">{SETUP_PLACE}</Link>{after}</>;
}

/**
 * An app bar with the app's one Search now in it. Its error opens the page below, so the sticky bar keeps its height
 * and title (DEV-192). `running` says a worker has started the queued search, so the label does not read "queued"
 * beside a running row.
 */
export function SearchNowAppBar({ title, back, queued, running }: { title: string; back: string; queued: boolean; running: boolean }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const router = useRouter();
  // A search queued meanwhile, here or elsewhere, settles an earlier refusal.
  if (queued && error) setError("");
  const start = async () => {
    setError("");
    setPending(true);
    try {
      const result = await queueSearchNow();
      if (result.ok) router.refresh();
      else setError(result.error);
    } catch {
      setError("Could not queue a search. Please retry.");
    } finally {
      setPending(false);
    }
  };
  return <>
    <AppBar title={title} back={back} actions={queued
      ? <span className="pill brand"><Check aria-hidden />{running ? "Search running" : "Search queued"}</span>
      : <Button className="btn-secondary btn-sm" type="button" disabled={pending} onClick={start}><Search aria-hidden />{pending ? "Queueing…" : "Search now"}</Button>} />
    <ReviewError error={error}><Reason error={error} /></ReviewError>
  </>;
}
