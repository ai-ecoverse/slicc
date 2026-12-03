/**
 * `seven-required`: a SLICC 6 profile takes no new turns until it moves to
 * SLICC 7 (slicc-7-upgrade plan, W1 item 2).
 *
 * Two halves share this module so they cannot disagree about when the gate
 * is closed:
 *  - the leader page turns the composer into the *Upgrade to SLICC 7* card
 *    (`ui/wc/wc-seven-gate.ts`) and answers follower prompts at once
 *    (`wc-tray.ts`);
 *  - the kernel's orchestrator refuses every new turn whatever its source
 *    (local composer, tray followers, crontask, webhooks, licks, scheduled
 *    tasks, `agent`, reload recovery) with {@link SevenRequiredError}, whose
 *    `code` reaches followers as `user_message_ack.code`.
 *
 * Exempt by float, not by flag value (plan decision 4), so no central
 * `FEATURE_FLAGS` entry can close it on them:
 *  - `hosted-leader`: cloud-core's headless leader (node-server `--hosted`
 *    opens the page with `?runtime=hosted-leader`); also the GitHub workflow
 *    float, which boots the same way;
 *  - `cherry`: a `?cherry=1` embed. It is a follower with no kernel of its
 *    own, so this only keeps the card off it; its leader decides for its
 *    prompts (a cloud cone, so exempt in turn).
 *
 * The flag is read at call time, after `initFeatureFlagsFromRemoteCache`,
 * so a central refresh or a local `flags set seven-required on|off` reaches
 * the kernel without a reload.
 */

import {
  isUserMessageRejectCode,
  SEVEN_REQUIRED_REJECT_CODE,
  type UserMessageRejectCode,
} from '@slicc/shared-ts';
import { type FeatureFlagFloat, isFeatureEnabled } from './feature-flags.js';

/** Floats the gate never closes on (plan decision 4). */
export const SEVEN_REQUIRED_EXEMPT_FLOATS: ReadonlySet<FeatureFlagFloat> =
  new Set<FeatureFlagFloat>(['hosted-leader', 'cherry']);

/**
 * The refusal every client shows: the kernel's error card, a web follower's
 * note (unless it knows the code), the iOS bubble and the `slicc` CLI.
 */
export const SEVEN_REQUIRED_MESSAGE =
  'SLICC 6 no longer takes new prompts. Upgrade this session to SLICC 7 to keep working; its chats and files stay readable.';

/** Whether `float` is out of the gate whatever the flag says. */
export function isSevenRequiredExempt(float: FeatureFlagFloat): boolean {
  return SEVEN_REQUIRED_EXEMPT_FLOATS.has(float);
}

/** Whether a realm on `float` must refuse new turns right now. */
export function isSevenRequired(float: FeatureFlagFloat): boolean {
  return !isSevenRequiredExempt(float) && isFeatureEnabled('seven-required');
}

/**
 * The typed refusal a leader on `float` answers every follower prompt with,
 * or null while it takes them.
 */
export function sevenRequiredRefusal(
  float: FeatureFlagFloat
): { error: string; code: UserMessageRejectCode } | null {
  return isSevenRequired(float)
    ? { error: SEVEN_REQUIRED_MESSAGE, code: SEVEN_REQUIRED_REJECT_CODE }
    : null;
}

/**
 * A turn the leader refused for a reason clients can branch on. `code` is
 * what travels as `user_message_ack.code`.
 */
export class TurnRefusedError extends Error {
  constructor(
    message: string,
    readonly code: UserMessageRejectCode
  ) {
    super(message);
    this.name = 'TurnRefusedError';
  }
}

/** The orchestrator's refusal while `seven-required` is closed. */
export class SevenRequiredError extends TurnRefusedError {
  constructor() {
    super(SEVEN_REQUIRED_MESSAGE, SEVEN_REQUIRED_REJECT_CODE);
    this.name = 'SevenRequiredError';
  }
}

/** The typed refusal code an error carries, if it carries a known one. */
export function turnRefusalCodeOf(err: unknown): UserMessageRejectCode | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const code = (err as { code?: unknown }).code;
  return isUserMessageRejectCode(code) ? code : undefined;
}
