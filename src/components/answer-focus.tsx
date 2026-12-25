"use client";

import { useEffect } from "react";
import { revealAnswer } from "@/lib/answer-link";

/** Brings the answer an answer's notification names into view, opened. */
export function AnswerFocus() {
  useEffect(() => {
    revealAnswer(window, document);
  }, []);
  return null;
}
