"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Search } from "lucide-react";
import { AppBar } from "@/components/app-bar";
import { PlaceText } from "@/components/place-text";
import { ReviewError } from "@/components/search-review/review-form";
import { queueSearchNow } from "@/lib/actions";
import { Button } from "@/components/ui/button";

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
    <ReviewError error={error}><PlaceText text={error} /></ReviewError>
  </>;
}
