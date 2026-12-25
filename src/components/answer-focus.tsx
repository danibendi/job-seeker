"use client";

import { useEffect } from "react";
import { revealAnswerNextFrame } from "@/lib/answer-link";

/** Brings the answer an answer's notification names into view, opened. */
export function AnswerFocus() {
  useEffect(() => revealAnswerNextFrame(window, document), []);
  return null;
}
