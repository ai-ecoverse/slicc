// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SEVEN_URL } from '../../../src/ui/wc/wc-profile-export.js';
import {
  mountSevenGate,
  SEVEN_GATE_ATTR,
  SEVEN_GATE_ID,
  SEVEN_GATE_TITLE,
  SEVEN_GATE_UPGRADE_URL,
  unmountSevenGate,
} from '../../../src/ui/wc/wc-seven-gate.js';

const WWW = 'https://www.sliccy.ai';
const LOCAL = 'http://localhost:5710';

/** A composer band as `wc-shell.ts` builds it (without the component upgrade). */
function composer(): { band: HTMLElement; inputCard: HTMLElement } {
  const pane = document.createElement('div');
  const thread = document.createElement('slicc-chat-thread');
  const band = document.createElement('slicc-composer');
  const inputCard = document.createElement('slicc-input-card');
  band.append(document.createElement('slicc-queued-stack'), inputCard);
  pane.append(thread, band);
  document.body.append(pane);
  return { band, inputCard };
}

describe('mountSevenGate', () => {
  afterEach(() => {
    document.body.replaceChildren();
    document.getElementById('slicc-seven-gate-style')?.remove();
  });

  it('on www, replaces the composer with the in-place upgrade to /7/?from=six-gate', () => {
    const { band } = composer();
    const onExport = vi.fn();
    const card = mountSevenGate(document, band, { origin: WWW, onExport });

    expect(card.id).toBe(SEVEN_GATE_ID);
    expect(card.parentElement).toBe(band);
    expect(band.hasAttribute(SEVEN_GATE_ATTR)).toBe(true);
    expect(card.querySelector('h2')?.textContent).toBe(SEVEN_GATE_TITLE);
    expect(card.dataset.sevenGate).toBe('upgrade');
    const action = card.querySelector<HTMLAnchorElement>('a.wcsg__action');
    expect(action?.getAttribute('href')).toBe('https://www.sliccy.ai/7/?from=six-gate');
    expect(SEVEN_GATE_UPGRADE_URL).toBe('https://www.sliccy.ai/7/?from=six-gate');
    // Same tab: seven takes this origin over in place.
    expect(action?.hasAttribute('target')).toBe(false);
    expect(card.querySelector('button')).toBeNull();
    expect(onExport).not.toHaveBeenCalled();
  });

  it('elsewhere, offers Export for SLICC 7 and names seven.sliccy.ai', () => {
    const { band } = composer();
    const onExport = vi.fn();
    const card = mountSevenGate(document, band, { origin: LOCAL, onExport });

    expect(card.dataset.sevenGate).toBe('export');
    expect(card.querySelector('a.wcsg__action')).toBeNull();
    const button = card.querySelector<HTMLButtonElement>('button.wcsg__action');
    expect(button?.textContent).toBe('Export for SLICC 7');
    button?.click();
    expect(onExport).toHaveBeenCalledOnce();
    const seven = card.querySelector<HTMLAnchorElement>('.wcsg__text a');
    expect(seven?.getAttribute('href')).toBe(SEVEN_URL);
    expect(seven?.target).toBe('_blank');
    expect(seven?.rel).toBe('noopener');
  });

  it('hides the composer controls with CSS but keeps them in the DOM', () => {
    const { band, inputCard } = composer();
    mountSevenGate(document, band, { origin: LOCAL, onExport: vi.fn() });
    // The input card is still there for when the gate opens again.
    expect(band.contains(inputCard)).toBe(true);
    const css = document.getElementById('slicc-seven-gate-style')?.textContent ?? '';
    expect(css).toContain(
      `slicc-composer[${SEVEN_GATE_ATTR}] > :not(.slicc-composer__inner):not(.wcsg)`
    );
    expect(css).toContain(`slicc-composer[${SEVEN_GATE_ATTR}][hidden]{display:block;}`);
  });

  it('is idempotent', () => {
    const { band } = composer();
    const first = mountSevenGate(document, band, { origin: WWW, onExport: vi.fn() });
    const second = mountSevenGate(document, band, { origin: WWW, onExport: vi.fn() });
    expect(second).toBe(first);
    expect(document.querySelectorAll(`#${SEVEN_GATE_ID}`)).toHaveLength(1);
    expect(document.querySelectorAll('#slicc-seven-gate-style')).toHaveLength(1);
  });

  it('unmounts back to the plain composer', () => {
    const { band } = composer();
    mountSevenGate(document, band, { origin: WWW, onExport: vi.fn() });
    unmountSevenGate(document, band);
    expect(document.getElementById(SEVEN_GATE_ID)).toBeNull();
    expect(band.hasAttribute(SEVEN_GATE_ATTR)).toBe(false);
    // A no-op when nothing is mounted.
    expect(() => unmountSevenGate(document, band)).not.toThrow();
  });
});
