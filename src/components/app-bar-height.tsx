"use client";

import { useEffect, useRef } from "react";

// The page's scroll offset for in-page links (globals.css, html scroll-padding-top) reads this
// property, so a jumped-to element lands below the sticky app bar even when the bar grows taller
// than its standard --appbar-h, for example when Search now shows an error inside it.
export const APPBAR_MEASURED_PROPERTY = "--appbar-measured";

type Root = { style: { setProperty(name: string, value: string): void; removeProperty(name: string): unknown } };
type Bar = { getBoundingClientRect(): { height: number } };
type Observe = (callback: () => void) => { disconnect(): void };

export function watchAppBarHeight(bar: Bar, root: Root, observe: Observe) {
  const update = () => root.style.setProperty(APPBAR_MEASURED_PROPERTY, `${Math.ceil(bar.getBoundingClientRect().height)}px`);
  update();
  const observer = observe(update);
  return () => {
    observer.disconnect();
    root.style.removeProperty(APPBAR_MEASURED_PROPERTY);
  };
}

export function AppBarHeight() {
  const marker = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const bar = marker.current?.closest(".appbar");
    if (!(bar instanceof HTMLElement) || typeof ResizeObserver === "undefined") return;
    return watchAppBarHeight(bar, document.documentElement, (callback) => {
      const observer = new ResizeObserver(callback);
      observer.observe(bar, { box: "border-box" });
      return observer;
    });
  }, []);
  return <span ref={marker} hidden data-appbar-height="" />;
}
