import { useState } from 'react';

/**
 * GY-4066: the day-one checklist on Home for a new manager. One static panel with the copy below, each page
 * it names a link to that page and its guide line a link to How Mainworks works, in a new tab. GY-4763:
 * Home opens only once work has shipped, so it shows there only after Help's Show the first-time checklist,
 * until Got it, remembered the way web/theme.ts keeps the theme. Help links to the same guide at its top.
 * GY-4071: the key says mainworks. A new name a person could read says Mainworks (GY-3872); the older
 * browser keys keep the old name only because open sessions already hold them.
 */
const KEY = 'mainworks.first-time-checklist';
/** GY-5190: How Mainworks works, the owner's explainer, served by the dashboard from web/public. */
export const MANAGER_GUIDE = '/how-mainworks-works.html';

/** Help's request in this page, for a browser with no storage. */
let reopened = false;
const stored = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
/** GY-4763: Home only opens on a project that has shipped, so the checklist shows there only once Help asks for it, until Got it. */
export function checklistShown(): boolean {
  return reopened || stored() === 'shown';
}
/** Got it: hide the checklist on this browser from now on. */
export function dismissChecklist() {
  reopened = false;
  try { localStorage.setItem(KEY, '1'); } catch { /* no storage: hidden on this page only */ }
}
/** Help's Show the first-time checklist: Home shows it again until Got it. */
export function showChecklist() {
  reopened = true;
  try { localStorage.setItem(KEY, 'shown'); } catch { /* no storage: shown on this page only */ }
}

export default function FirstTimeChecklist({ force = false }: { force?: boolean }) {
  const [hidden, setHidden] = useState(() => !force && !checklistShown());
  if (hidden) return null;
  return <section className="panel first-time" aria-label="First time here?">
    <h2>First time here?</h2>
    <p>You set goals and answer what only you can. The Lead and its builders do the rest.</p>
    <ol>
      <li>Open the <a href="#map">Map</a> — that is home. See the code and who is building in it; <a href="#home">Overview</a> is one click away for the bottleneck, next action and your decisions.</li>
      <li>Answer everything under <a href="#needs-you">Needs you</a>. Press Review request; the recommended answer comes first.</li>
      <li>Open <a href="#work">Work</a>. The header shows merges per hour and the median time from review to live.</li>
      <li>Press the Blocked filter on <a href="#work">Work</a>. For any change blocked there, ask the Lead why on the <a href="#lead">Lead</a> page.</li>
      <li>Open <a href="#lead">Lead</a>, then <a href="#product">Product</a>. Check the product brief says what you want built.</li>
      <li>Type one goal with a number into Tell the Lead below, then press Send.</li>
      <li>Use your app for ten minutes and tell the Lead what felt wrong.</li>
    </ol>
    <p>The full guide for new factory managers: <a href={MANAGER_GUIDE} target="_blank" rel="noopener noreferrer">How Mainworks works</a></p>
    <button type="button" onClick={() => { dismissChecklist(); setHidden(true); }}>Got it</button>
  </section>;
}
