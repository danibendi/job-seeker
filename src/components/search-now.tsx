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

function useSearchNow(queued: boolean) {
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
  return { pending, error, start };
}

/** `running` says a worker has started the queued search, so the label does not read "queued" beside a running row. */
function SearchNowButton({ queued, running = false, pending, start }: { queued: boolean; running?: boolean; pending: boolean; start: () => void }) {
  if (queued) return <span className="pill brand"><Check aria-hidden />{running ? "Search running" : "Search queued"}</span>;
  return <Button className="btn-secondary btn-sm" type="button" disabled={pending} onClick={start}><Search aria-hidden />{pending ? "Queueing…" : "Search now"}</Button>;
}

/** The reason a search was refused, with the place to put it right as a link. */
function Reason({ error }: { error: string }) {
  const [before, after] = error.split(SETUP_PLACE);
  return after === undefined ? error : <>{before}<Link className="link" href="/operator?tab=setup">{SETUP_PLACE}</Link>{after}</>;
}

/** Search now inside a card, with its error on the line below. */
export function SearchNow({ queued }: { queued: boolean }) {
  const { pending, error, start } = useSearchNow(queued);
  return <>
    <SearchNowButton queued={queued} pending={pending} start={start} />
    {error && <span className="error small search-error" role="alert"><Reason error={error} /></span>}
  </>;
}

/** An app bar with Search now in it. Its error opens the page below, so the sticky bar keeps its height and title (DEV-192). */
export function SearchNowAppBar({ title, back, queued, running }: { title: string; back: string; queued: boolean; running: boolean }) {
  const { pending, error, start } = useSearchNow(queued);
  return <>
    <AppBar title={title} back={back} actions={<SearchNowButton queued={queued} running={running} pending={pending} start={start} />} />
    <ReviewError error={error}><Reason error={error} /></ReviewError>
  </>;
}
