import { ChevronDown } from "lucide-react";
import { RevealDetails } from "@/components/reveal-details";

export function Disclosure({ title, meta, children, open = false, quiet = false, reveal = false, id }: { title: React.ReactNode; meta?: React.ReactNode; children: React.ReactNode; open?: boolean; quiet?: boolean; reveal?: boolean; id?: string }) {
  const Details = reveal ? RevealDetails : "details";
  return <Details className={`disclosure ${quiet ? "quiet" : ""}`} open={open} id={id}>
    <summary><span>{title}{meta && <span className="meta">{meta}</span>}</span><ChevronDown className="caret" aria-hidden /></summary>
    <div className="body">{children}</div>
  </Details>;
}
