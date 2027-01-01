import { useState } from 'react';
import type { CaseView } from '../api.ts';
import { clock } from '../format.ts';
import { readableSteps } from './readableSteps.ts';

/** The story of the case. It opens with the steps that matter; every single step is one click away. */
export function Steps({ view }: { view: CaseView }) {
  const [showAll, setShowAll] = useState(false);
  const steps = readableSteps(view);
  const keySteps = steps.filter((step) => step.isKey);
  const shown = showAll ? steps : keySteps;
  return (
    <>
      <div className="split">
        <p className="hint">{showAll ? `All ${steps.length} steps` : `The ${keySteps.length} steps that decided the case`}, in city time</p>
        {keySteps.length < steps.length && <div className="switch" role="group" aria-label="Steps to show">
          <button aria-pressed={!showAll} onClick={() => setShowAll(false)}>Key steps</button>
          <button aria-pressed={showAll} onClick={() => setShowAll(true)}>Every step</button>
        </div>}
      </div>
      <ol className="steps">{shown.map((step, index) => (
        <li key={index} className={`${step.tone} ${step.isKey ? 'is-key' : ''}`}>
          <time>{clock(step.at)}</time>
          <div><b>{step.title}</b><p>{step.text}</p>{step.why && <details><summary>Why</summary><p>{step.why}</p></details>}</div>
        </li>))}</ol>
    </>
  );
}
