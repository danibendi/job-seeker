import Link from "next/link";
import { LINKEDIN_PLACE, SETUP_PLACE } from "@/lib/executor-options";

const PLACES = new Map([[SETUP_PLACE, "/operator?tab=setup"], [LINKEDIN_PLACE, "/settings?tab=search#linkedin"]]);
const PLACE_PATTERN = new RegExp(`(${[...PLACES.keys()].join("|")})`);

/** A message with the screens it names as links. The rest, which can be a worker's own words, stays plain text. */
export function PlaceText({ text }: { text: string }) {
  return text.split(PLACE_PATTERN).map((part, index) => {
    const href = PLACES.get(part);
    return href ? <Link className="link" href={href} key={index}>{part}</Link> : part;
  });
}
