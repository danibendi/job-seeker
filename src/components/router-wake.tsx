"use client";

import { useEffect, useReducer } from "react";
import { connectRouterWake, wakeAfterSubmit } from "@/lib/router-wake";

/** Re-renders itself while a router update may be stalled; see src/lib/router-wake.ts (DEV-140). */
export function RouterWake() {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    const disconnect = connectRouterWake(rerender);
    document.addEventListener("submit", wakeAfterSubmit, true);
    return () => {
      document.removeEventListener("submit", wakeAfterSubmit, true);
      disconnect();
    };
  }, []);
  return null;
}
