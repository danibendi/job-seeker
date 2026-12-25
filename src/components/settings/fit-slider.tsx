"use client";

import { useState } from "react";

/** The minimum fit score slider. The number beside it follows the thumb, not only the next save. */
export function FitSlider({ initial }: { initial: number }) {
  const [value, setValue] = useState(initial);
  return <div>
    <div className="between"><label className="label" htmlFor="min-fit" style={{ margin: 0 }}>Minimum fit score</label><output className="score sm good" htmlFor="min-fit">{value}</output></div>
    <input id="min-fit" className="range" type="range" name="minimumFitScore" min={0} max={100} step={5} value={value} onChange={(event) => setValue(Number(event.target.value))} style={{ marginTop: 8 }} />
  </div>;
}
