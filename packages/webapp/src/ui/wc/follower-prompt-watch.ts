/**
 * Notices a follower prompt the leader never reacts to.
 *
 * A leader at tray protocol 10 or later acks each follower prompt
 * (`user_message_ack`) once its kernel took the prompt (`accepted`)
 * or could not (`rejected`). An older leader
 * sends no ack: its main thread echoes the message straight back, but whether
 * its agent ever picks it up only shows as later status frames and agent
 * events. When the leader is still booting, or is a background tab Chrome has
 * deprioritized (on macOS a hidden tab's renderer runs at the lowest scheduler
 * priority, so a busy machine can starve it for minutes), none of those arrive.
 * The prompt then sits in the queued pile with no reply and no explanation.
 *
 * The rule is deliberately narrow: after a send, ANY reaction from the leader
 * disarms the watch: a `rejected` ack, an agent event, a biscotto
 * review-state frame, or a status frame. A prompt queued behind a visibly
 * running turn therefore never trips it; only total silence does. The leader's
 * echo of the prompt and an `accepted` ack do NOT disarm it: they only prove
 * the leader's page got the text, so they change what the note says, not
 * whether it is posted.
 *
 * It is scoped to the addressed unit and message where the wire allows: a
 * frame that names ANOTHER unit or message id does not disarm it, and the
 * mount posts the note only while that unit is on screen (otherwise it would
 * land in the wrong thread). Agent events carry no unit, so they disarm
 * unconditionally. Every gap in the scoping errs towards a missing note,
 * never towards a wrong one.
 */

import { SEVEN_REQUIRED_REJECT_CODE, type UserMessageRejectCode } from '@slicc/shared-ts';

/** How long a sent prompt may go without any reaction before the hint. */
export const FOLLOWER_PROMPT_SILENCE_MS = 30_000;

/** The note a follower adds when the leader has not even echoed its prompt. */
export const PROMPT_SILENCE_NOTE =
  '_The leader is not responding yet. It may still be starting, or be slowed down while its tab is in the background. This message will run once the leader catches up._';

/** The side-panel variant: there the pinned leader tab is one click away. */
export const PROMPT_SILENCE_NOTE_SIDE_PANEL =
  '_The SLICC tab is not responding yet. It may still be starting, or Chrome may be slowing it down in the background. **Bring leader to front** in the avatar menu usually lets it catch up._';

/** The leader echoed the prompt, but its agent never started on it. */
export const PROMPT_RECEIVED_SILENCE_NOTE =
  '_The leader got this message, but its agent has not started on it yet. It may still be starting, or be slowed down while its tab is in the background._';

/** The side-panel variant of {@link PROMPT_RECEIVED_SILENCE_NOTE}. */
export const PROMPT_RECEIVED_SILENCE_NOTE_SIDE_PANEL =
  '_The SLICC tab got this message, but its agent has not started on it yet. **Bring leader to front** in the avatar menu usually lets it catch up._';

/** The note for a prompt the leader received but could not start. */
export function promptRejectedNote(error: string | undefined): string {
  const reason = error?.trim();
  return reason
    ? `_The leader got that message but could not start it — ${reason}_`
    : '_The leader got that message but could not start it._';
}

/**
 * The note for a prompt a SLICC 6 leader refused because it requires SLICC 7
 * (`user_message_ack.code: 'seven-required'`). Retrying cannot help, so it
 * says who has to act and where.
 */
export const SEVEN_REQUIRED_NOTE =
  '_The leader is SLICC 6, which no longer takes new prompts. Open SLICC on the computer that runs it and choose **Upgrade to SLICC 7**. Its chats and files stay readable here._';

/** The side-panel variant of {@link SEVEN_REQUIRED_NOTE}: the leader is the pinned SLICC tab. */
export const SEVEN_REQUIRED_NOTE_SIDE_PANEL =
  '_SLICC 6 no longer takes new prompts. **Bring leader to front** in the avatar menu and choose **Upgrade to SLICC 7** there._';

/**
 * The note a follower posts for a refused prompt: the typed one when the
 * leader sent a code this build knows, else the leader's own reason.
 */
export function promptRefusalNote(
  error: string | undefined,
  code: UserMessageRejectCode | undefined,
  sidePanel: boolean
): string {
  if (code === SEVEN_REQUIRED_REJECT_CODE) {
    return sidePanel ? SEVEN_REQUIRED_NOTE_SIDE_PANEL : SEVEN_REQUIRED_NOTE;
  }
  return promptRejectedNote(error);
}

/** The silence note for one mount: whether the prompt was echoed, and where it runs. */
export function promptSilenceNote(received: boolean, sidePanel: boolean): string {
  if (received) {
    return sidePanel ? PROMPT_RECEIVED_SILENCE_NOTE_SIDE_PANEL : PROMPT_RECEIVED_SILENCE_NOTE;
  }
  return sidePanel ? PROMPT_SILENCE_NOTE_SIDE_PANEL : PROMPT_SILENCE_NOTE;
}

/** The fields of a `user_message_ack` the watch acts on. */
export interface FollowerPromptAck {
  messageId: string;
  scoopJid: string;
  state: 'accepted' | 'rejected';
  error?: string;
  code?: UserMessageRejectCode;
}

export interface FollowerPromptWatchDeps {
  /**
   * Called once per armed period, after `silenceMs` without a reaction.
   * `received` is whether the leader echoed the prompt in the meantime.
   */
  onSilence(unitId: string, received: boolean): void;
  /**
   * The leader refused a prompt. `unitId` is the unit the ack names, else the
   * unit the watch was armed for; `null` when neither is known.
   */
  onRejected?(unitId: string | null, error: string | undefined, code?: UserMessageRejectCode): void;
  silenceMs?: number;
}

export class FollowerPromptWatch {
  #timer: ReturnType<typeof setTimeout> | null = null;
  #unitId: string | null = null;
  #messageId: string | null = null;
  #received = false;
  #detachAgentEvents: (() => void) | null = null;

  constructor(private readonly deps: FollowerPromptWatchDeps) {}

  /**
   * A prompt for `unitId` left this follower: expect the leader to react.
   * `messageId` correlates later echoes and acks so a late reaction for an
   * older prompt cannot disarm or mark-received the one now watched (#3505).
   */
  noteSent(unitId: string, messageId: string): void {
    this.#clear();
    this.#unitId = unitId;
    this.#messageId = messageId;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.deps.onSilence(unitId, this.#received);
    }, this.deps.silenceMs ?? FOLLOWER_PROMPT_SILENCE_MS);
  }

  /**
   * The leader echoed this follower's own prompt: its page has it. Keeps the
   * watch armed; an echo for another unit or message is not about this prompt.
   */
  noteReceived(unitId?: string | null, messageId?: string | null): void {
    if (!this.#timer) return;
    if (unitId && this.#unitId && unitId !== this.#unitId) return;
    if (messageId && this.#messageId && messageId !== this.#messageId) return;
    this.#received = true;
  }

  /**
   * The leader acked one of this follower's prompts. `accepted` only means the
   * leader's kernel took the prompt, which it may do while still busy or
   * starved, so it counts like an echo and keeps the watch armed. `rejected`
   * disarms, and is reported so the mount can say why the prompt went nowhere.
   * An ack for another message id is ignored.
   */
  noteAck(ack: FollowerPromptAck): void {
    if (this.#messageId && ack.messageId !== this.#messageId) return;
    const named = ack.scoopJid.length > 0 ? ack.scoopJid : null;
    if (ack.state === 'accepted') {
      this.noteReceived(named, ack.messageId);
      return;
    }
    const unitId = named ?? this.#unitId;
    this.noteLeaderActivity(named);
    // The code rides along only when the leader sent one, so an uncoded
    // refusal reports exactly as it did before typed refusals existed.
    if (ack.code) this.deps.onRejected?.(unitId, ack.error, ack.code);
    else this.deps.onRejected?.(unitId, ack.error);
  }

  /**
   * The leader showed a sign of life (or the channel dropped): stop waiting.
   * A frame that names a unit other than the addressed one is not a reaction
   * to this prompt; one that names none always counts.
   */
  noteLeaderActivity(unitId?: string | null): void {
    if (unitId && this.#unitId && unitId !== this.#unitId) return;
    this.#clear();
  }

  /**
   * Treat `agent`'s events as leader activity. A follower gets a NEW handle on
   * every (re)connect, so this replaces the previous subscription.
   */
  followAgentEvents(agent: { onEvent(listener: () => void): () => void }): void {
    this.#detachAgentEvents?.();
    this.#detachAgentEvents = agent.onEvent(() => this.noteLeaderActivity());
  }

  dispose(): void {
    this.#clear();
    this.#detachAgentEvents?.();
    this.#detachAgentEvents = null;
  }

  #clear(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#unitId = null;
    this.#messageId = null;
    this.#received = false;
  }
}
