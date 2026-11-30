"use client";

import { useRouter } from "next/navigation";

/**
 * Opens the original posting through /jobs/[id]/posting, which records the opening. The posting
 * opens in a new tab; refreshing here also clears the in-app page cache, so going Back to Home
 * fetches it again and shows "Did you apply?".
 */
export function PostingLink({ jobId, className, children, ...rest }: { jobId: string; className?: string; children: React.ReactNode; "aria-label"?: string }) {
  const router = useRouter();
  return <a className={className} href={`/jobs/${jobId}/posting`} target="_blank" rel="noreferrer" onClick={() => router.refresh()} {...rest}>{children}</a>;
}
