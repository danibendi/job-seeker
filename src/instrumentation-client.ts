import { wakeAfterNavigation } from "@/lib/router-wake";

// Next.js calls this when a client navigation starts (Link clicks, router.push/replace, Back).
export const onRouterTransitionStart = wakeAfterNavigation;
