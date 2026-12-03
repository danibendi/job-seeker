"use client";

import { useId, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useModalFocus } from "@/components/use-modal-focus";

type Props = {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  initialFocus?: string;
};

export function Sheet({ open, onClose, title, subtitle, children, initialFocus }: Props) {
  const ref = useRef<HTMLElement>(null);
  const id = useId();
  useModalFocus(open, ref, onClose, initialFocus);
  if (!open) return null;
  // Rendered at the end of the page: inside the app bar, whose blur makes it the
  // containing block for fixed elements, the sheet was pinned above the screen.
  return createPortal(<div className="sheet-backdrop" role="presentation" onMouseDown={onClose}>
    <section className="sheet" ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={id} onMouseDown={(event) => event.stopPropagation()}>
      <div className="sheet-handle" />
      <div className="between" style={{ alignItems: "flex-start" }}>
        <div><h2 id={id}>{title}</h2>{subtitle && <p className="sub">{subtitle}</p>}</div>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><X aria-hidden /></button>
      </div>
      {children}
    </section>
  </div>, document.body);
}
