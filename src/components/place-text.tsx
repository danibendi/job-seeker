import Link from "next/link";
import { LINKEDIN_PLACE, SETUP_PLACE } from "@/lib/executor-options";

const PLACES: Record<string, string> = { [SETUP_PLACE]: "/operator?tab=setup", [LINKEDIN_PLACE]: "/settings?tab=search#linkedin" };
const PLACE_PATTERN = new RegExp(`(${Object.keys(PLACES).join("|")})`);

/** A message of the app's own, with the screen it sends the person to as a link. */
export function PlaceText({ text }: { text: string }) {
  return text.split(PLACE_PATTERN).map((part, index) => PLACES[part] ? <Link className="link" href={PLACES[part]} key={index}>{part}</Link> : part);
}
