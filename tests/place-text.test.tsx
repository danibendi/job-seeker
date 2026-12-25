import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PlaceText } from "@/components/place-text";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const render = (text: string) => renderToStaticMarkup(<PlaceText text={text} />);

describe("PlaceText", () => {
  it("links each screen a message names", () => {
    const setup = '<a class="link" href="/operator?tab=setup">Operator → Setup</a>';
    const linkedin = '<a class="link" href="/settings?tab=search#linkedin">Settings → Search</a>';
    expect(render("Choose a source in Operator → Setup first")).toBe(`Choose a source in ${setup} first`);
    expect(render("Operator → Setup, then Settings → Search, then Operator → Setup.")).toBe(`${setup}, then ${linkedin}, then ${setup}.`);
  });

  it("leaves a worker's own words as plain text", () => {
    for (const text of ["toString", "constructor", "__proto__", "javascript:alert(1)", "https://example.com/x"]) expect(render(text)).toBe(text);
    expect(render("<a href=x>Operator</a> → Setup")).toBe("&lt;a href=x&gt;Operator&lt;/a&gt; → Setup");
  });
});
