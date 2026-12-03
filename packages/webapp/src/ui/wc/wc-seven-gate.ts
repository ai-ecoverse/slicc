/**
 * The *Upgrade to SLICC 7* card: what the composer becomes while
 * `seven-required` is closed (slicc-7-upgrade plan, W1 item 2).
 *
 * It takes the composer band's place rather than covering the chat: the
 * band keeps its frosted chrome and the card replaces its contents (input
 * card, queued pile, model pill), so the transcript above stays readable and
 * scrollable, and the nav, files, terminal, Settings → Export for SLICC 7 and
 * transcript export all keep working. Only sending new prompts is gone; the
 * kernel refuses them too (`core/seven-required.ts`).
 *
 * - On www.sliccy.ai, where seven shares the origin, its one action opens
 *   `/7/?from=six-gate` in this tab: seven's BIOS moves this browser's profile
 *   in place (slicc#4051, ai-ecoverse/slicc-bios#648) and focuses **Move**.
 * - Anywhere else (localhost, a custom deployment, the staging worker) the
 *   profile cannot move in place, so it offers Export for SLICC 7, the zip
 *   slicc-agent's v6 import reads, and names seven.sliccy.ai.
 *
 * Shown for the unit on screen whatever it is: a scoop is read-only anyway,
 * and the card stays put when the selection changes.
 */

import { SLICC_HOSTED_ORIGIN } from '@slicc/shared-ts';
import { SEVEN_URL } from './wc-profile-export.js';
import { upgradesInPlace } from './wc-seven-banner.js';

export const SEVEN_GATE_ID = 'slicc-seven-gate';
/** Host attribute on `<slicc-composer>` while the card replaces its contents. */
export const SEVEN_GATE_ATTR = 'data-seven-gate';
/** Seven's BIOS on www, told it was opened from the gate (W3: focus on Move). */
export const SEVEN_GATE_UPGRADE_URL = `${SLICC_HOSTED_ORIGIN}/7/?from=six-gate`;

export const SEVEN_GATE_TITLE = 'Upgrade to SLICC 7';
export const SEVEN_GATE_TEXT_IN_PLACE =
  'SLICC 6 no longer takes new prompts. The upgrade moves your cones, chats and files into SLICC 7, here in this browser.';
export const SEVEN_GATE_TEXT_EXPORT =
  'SLICC 6 no longer takes new prompts. Export your cones, chats and files, then import them in SLICC 7 at ';

const STYLE_ID = 'slicc-seven-gate-style';
const CSS = `
slicc-composer[${SEVEN_GATE_ATTR}][hidden]{display:block;}
slicc-composer[${SEVEN_GATE_ATTR}] > :not(.slicc-composer__inner):not(.wcsg),
slicc-composer[${SEVEN_GATE_ATTR}] > .slicc-composer__inner > :not(.wcsg){display:none !important;}
slicc-composer[keys] > .slicc-composer__inner > .wcsg{opacity:1;}
/* margin-bottom keeps the card clear of the keyboard-mode HUD, a 34px strip
   pinned to the band's bottom edge over where the meta row would be. */
.wcsg{display:flex;align-items:center;gap:14px;box-sizing:border-box;padding:14px 14px 14px 16px;margin-bottom:27px;
  border-radius:16px;background:var(--canvas);
  border:1px solid color-mix(in srgb,var(--ctx) 35%,var(--line));
  box-shadow:rgba(10,10,10,.05) 0 2px 12px -2px;font:400 13px/1.45 var(--ui);color:var(--ink);}
.wcsg__badge{flex:0 0 auto;width:36px;height:36px;border-radius:10px;display:grid;place-items:center;
  font:700 17px/1 var(--ui);color:var(--canvas);background:var(--ink);}
.wcsg__body{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}
.wcsg__title{margin:0;font:600 14px/1.3 var(--ui);color:var(--ink);}
.wcsg__text{margin:0;font-size:12.5px;color:var(--txt-2);}
.wcsg__text a{color:inherit;text-decoration:underline;text-underline-offset:2px;}
.wcsg__text a:hover{color:var(--ink);}
.wcsg__action{flex:0 0 auto;font:600 12.5px var(--ui);color:var(--canvas);background:var(--ink);
  border:1px solid var(--ink);border-radius:9px;padding:7px 14px;cursor:pointer;white-space:nowrap;
  text-decoration:none;display:inline-block;}
.wcsg__action:hover{background:color-mix(in srgb,var(--ink) 85%,var(--canvas));}
.wcsg__action:focus-visible{outline:2px solid var(--ctx);outline-offset:2px;}
@media (max-width:560px){.wcsg{flex-wrap:wrap;row-gap:10px;}
  .wcsg__body{flex-basis:calc(100% - 50px);}
  .wcsg__action{margin-left:50px;}}
`;

function ensureStyle(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  doc.head.appendChild(style);
}

export interface SevenGateOptions {
  /** This page's origin: www upgrades in place, anything else exports. */
  origin: string;
  /** Opens the Export for SLICC 7 dialog (off www). */
  onExport(): void;
}

/**
 * Replace the composer's contents with the card. Idempotent: a second call
 * while the card is up returns the card already mounted.
 */
export function mountSevenGate(
  doc: Document,
  composer: HTMLElement,
  opts: SevenGateOptions
): HTMLElement {
  const existing = doc.getElementById(SEVEN_GATE_ID);
  if (existing) return existing;
  ensureStyle(doc);
  const inPlace = upgradesInPlace(opts.origin);

  const card = doc.createElement('section');
  card.id = SEVEN_GATE_ID;
  card.className = 'wcsg';
  card.setAttribute('aria-labelledby', `${SEVEN_GATE_ID}-title`);
  card.dataset.sevenGate = inPlace ? 'upgrade' : 'export';

  const badge = doc.createElement('div');
  badge.className = 'wcsg__badge';
  badge.setAttribute('aria-hidden', 'true');
  badge.textContent = '7';

  const body = doc.createElement('div');
  body.className = 'wcsg__body';
  const title = doc.createElement('h2');
  title.className = 'wcsg__title';
  title.id = `${SEVEN_GATE_ID}-title`;
  title.textContent = SEVEN_GATE_TITLE;
  const text = doc.createElement('p');
  text.className = 'wcsg__text';
  if (inPlace) {
    text.textContent = SEVEN_GATE_TEXT_IN_PLACE;
  } else {
    const seven = doc.createElement('a');
    seven.href = SEVEN_URL;
    seven.target = '_blank';
    seven.rel = 'noopener';
    seven.textContent = 'seven.sliccy.ai';
    text.append(SEVEN_GATE_TEXT_EXPORT, seven, '.');
  }
  body.append(title, text);

  let action: HTMLElement;
  if (inPlace) {
    const link = doc.createElement('a');
    link.href = SEVEN_GATE_UPGRADE_URL;
    link.textContent = 'Start the upgrade';
    action = link;
  } else {
    const button = doc.createElement('button');
    button.type = 'button';
    button.textContent = 'Export for SLICC 7';
    button.addEventListener('click', () => opts.onExport());
    action = button;
  }
  action.className = 'wcsg__action';
  action.dataset.sevenGateAction = inPlace ? 'upgrade' : 'export';

  card.append(badge, body, action);
  composer.setAttribute(SEVEN_GATE_ATTR, '');
  // `<slicc-composer>.append` puts it in the band's 680px inner column.
  composer.append(card);
  return card;
}

/** Put the composer back. A no-op when the card is not up. */
export function unmountSevenGate(doc: Document, composer: HTMLElement): void {
  doc.getElementById(SEVEN_GATE_ID)?.remove();
  composer.removeAttribute(SEVEN_GATE_ATTR);
}
