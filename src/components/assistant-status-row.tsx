import Link from "next/link";
import type { ReactNode } from "react";
import { Bot, ChevronRight } from "lucide-react";
import { PlaceText } from "@/components/place-text";
import type { AssistantStatus } from "@/lib/assistant-status";

export function AssistantStatusRow({
  status,
  href,
  variant = "home",
  action,
}: {
  status: AssistantStatus;
  /** Makes the row a link to here, or to the step the assistant waits for the owner to do. */
  href?: string;
  variant?: "home" | "activity";
  /** A button at the end of the row, such as Resume; only used on a row without a link. */
  action?: ReactNode;
}) {
  if (variant === "home" && status.state === "none") return null;

  const content = <>
    <span className={`menu-icon st-${status.tone}`}><Bot aria-hidden /></span>
    <span style={{ minWidth: 0 }}>
      <span className="title">{status.title}</span>
      {status.meta && <span className="meta">{action
        // Beside a button the row is narrow: wrap between the parts, not inside them.
        ? status.meta.split(" · ").map((part, index) => <span key={index}>{index > 0 && " · "}<span className="nw">{part}</span></span>)
        // The whole row is a link on Home, so only Activity's row links the screen it names.
        : href ? status.meta : <PlaceText text={status.meta} />}</span>}
    </span>
  </>;

  return (
    <div className={`card status-card${variant === "activity" ? " act" : ""}`}>
      <div className="list">
        {href ? (
          <Link className="row interactive" href={status.ownerStepHref ?? href}>
            {content}
            <ChevronRight className="chev" aria-hidden />
          </Link>
        ) : (
          <div className={`row plain-icon${action ? " has-action" : ""}`}>{content}{action}</div>
        )}
      </div>
    </div>
  );
}
