/**
 * `seven-required` against a real kernel, a real `wrangler dev` serving
 * staging's flags (where the gate is on) and the fake LLM.
 *
 * Every other spec runs with the gate held open by the harness
 * (`seven-gate.ts`); this one opts out, so the staging value reaches the page
 * and the kernel exactly as it would for a user. The leader is on localhost,
 * so the card offers Export for SLICC 7 (the in-place upgrade is www only).
 */

import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import {
  loadFakeLlmFixture,
  readFakeLlmRequests,
  resetFakeLlm,
  seedLocalLlmProvider,
} from './fake-llm-helpers.js';
import { expect, test } from './fixtures.js';
import { gotoLeader, seedSkipSwReload, waitForSW } from './helpers.js';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fake-llm/fixtures/${name}.json`, import.meta.url), 'utf8'));

/** The kernel's refusal (`SEVEN_REQUIRED_MESSAGE`), not the card's own lead. */
const REFUSAL = 'Upgrade this session to SLICC 7';

/**
 * Submit through the hidden input card's own contract, the way a script or a
 * stale handle could. `submitUserMessage` waits for the card to be VISIBLE,
 * which is exactly what the gate takes away.
 */
async function submitBehindTheCard(page: Page, text: string): Promise<void> {
  await page.evaluate((value: string) => {
    const card = document.querySelector('slicc-input-card') as
      | (HTMLElement & { value?: string; submit?: () => void })
      | null;
    if (!card?.submit) throw new Error('slicc-input-card.submit() is unavailable');
    card.value = value;
    card.submit();
  }, text);
}

/** Boot the leader and wait until the worker's flags have been read once. */
async function bootLeader(page: Page): Promise<void> {
  await seedLocalLlmProvider(page, { modelId: 'fake-coder-reference' });
  await seedSkipSwReload(page);
  const flagsRead = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/flags', {
    timeout: 30_000,
  });
  await gotoLeader(page);
  await flagsRead;
  await waitForSW(page);
  await page.waitForSelector('slicc-composer');
}

test.describe('seven-required gate', () => {
  test.beforeEach(async () => {
    await resetFakeLlm();
    await loadFakeLlmFixture(fixture('reference-scenario'));
  });

  test.describe('closed (staging flags)', () => {
    test.use({ sevenGateOpen: false });

    test('the composer is the upgrade card and a prompt reaches no model', async ({ page }) => {
      test.setTimeout(120_000);
      await bootLeader(page);

      const card = page.locator('#slicc-seven-gate');
      await expect(card).toBeVisible({ timeout: 30_000 });
      await expect(card).toContainText('Upgrade to SLICC 7');
      await expect(card.locator('button.wcsg__action')).toHaveText('Export for SLICC 7');
      await expect(page.locator('slicc-input-card')).toBeHidden();
      // The transcript stays readable behind it.
      await expect(page.locator('slicc-chat-thread')).toBeVisible();

      // Even a submit that bypasses the card is refused by the kernel, which
      // says why instead of calling the model. Re-sent until the kernel is up
      // to answer: a send before then is not what this checks.
      const refusal = page.getByText(REFUSAL).first();
      await expect
        .poll(
          async () => {
            await submitBehindTheCard(page, 'one more thing');
            return refusal.isVisible();
          },
          { timeout: 60_000, intervals: [2_000] }
        )
        .toBe(true);
      const sent = (await readFakeLlmRequests()).flat().map((m) => JSON.stringify(m.content ?? ''));
      expect(sent.some((text) => text.includes('one more thing'))).toBe(false);
    });
  });

  test.describe('open (the harness default)', () => {
    test('the composer stays and the shell takes prompts', async ({ page }) => {
      test.setTimeout(120_000);
      await bootLeader(page);
      await expect(page.locator('slicc-input-card')).toBeVisible();
      await expect(page.locator('#slicc-seven-gate')).toHaveCount(0);
    });
  });
});
