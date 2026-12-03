/**
 * `seven-required` end to end over the tray: a follower's prompt to a SLICC 6
 * leader that requires SLICC 7 comes back as a typed `user_message_ack`, the
 * follower surfaces the code, and the web follower's note says what to do.
 * Nothing reaches the leader's kernel and no other peer sees the prompt.
 */
import { SEVEN_REQUIRED_REJECT_CODE } from '@slicc/shared-ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initFeatureFlags } from '../../src/core/feature-flags.js';
import { SEVEN_REQUIRED_MESSAGE, sevenRequiredRefusal } from '../../src/core/seven-required.js';
import { FollowerSyncManager } from '../../src/scoops/tray-follower-sync.js';
import { LeaderSyncManager } from '../../src/scoops/tray-leader-sync.js';
import type { TrayDataChannelLike } from '../../src/scoops/tray-webrtc.js';
import {
  FollowerPromptWatch,
  promptRefusalNote,
  SEVEN_REQUIRED_NOTE,
} from '../../src/ui/wc/follower-prompt-watch.js';

/** One end of an in-memory data channel; `send` delivers to the other end. */
class LinkedChannel implements TrayDataChannelLike {
  readyState = 'open';
  peer: LinkedChannel | null = null;
  readonly sent: string[] = [];
  private readonly listeners: Array<(event: { data: string }) => void> = [];

  addEventListener(type: string, listener: (event: { data: string }) => void): void {
    if (type === 'message') this.listeners.push(listener);
  }

  send(data: string): void {
    this.sent.push(data);
    for (const listener of this.peer?.listeners ?? []) listener({ data });
  }

  close(): void {
    this.readyState = 'closed';
  }

  frames(): Array<{ type: string }> {
    return this.sent.map((raw) => JSON.parse(raw) as { type: string });
  }
}

function link(): { leaderEnd: LinkedChannel; followerEnd: LinkedChannel } {
  const leaderEnd = new LinkedChannel();
  const followerEnd = new LinkedChannel();
  leaderEnd.peer = followerEnd;
  followerEnd.peer = leaderEnd;
  return { leaderEnd, followerEnd };
}

function setup(float: 'standalone' | 'hosted-leader', runtime = 'slicc-standalone') {
  const onFollowerMessage = vi.fn(async () => ({ scoopJid: 'cone', state: 'accepted' as const }));
  const leader = new LeaderSyncManager({
    sendControl: () => {},
    getMessages: () => [],
    getScoopJid: () => 'cone',
    onFollowerMessage,
    onFollowerAbort: () => {},
    // What `wc-tray.ts` wires for this leader page's float.
    refuseFollowerMessages: () => sevenRequiredRefusal(float),
  });
  const { leaderEnd, followerEnd } = link();
  const bystander = link();
  const onUserMessageAck = vi.fn();
  const follower = new FollowerSyncManager(followerEnd, { onUserMessageAck });
  leader.addFollower('f1', leaderEnd, { runtime });
  leader.addFollower('f2', bystander.leaderEnd, { runtime: 'slicc-ios' });
  return { bystander, follower, leaderEnd, onFollowerMessage, onUserMessageAck };
}

describe('seven-required over the tray', () => {
  afterEach(() => initFeatureFlags('standalone', {}));

  it('hands the follower a typed refusal it can show', () => {
    initFeatureFlags('standalone', { 'seven-required': 'on' });
    const { bystander, follower, leaderEnd, onFollowerMessage, onUserMessageAck } =
      setup('standalone');

    follower.sendMessage('one more thing', 'm1');

    expect(onUserMessageAck).toHaveBeenCalledWith({
      messageId: 'm1',
      // The unit the joiner's first snapshot named, which it is reading.
      scoopJid: 'cone',
      state: 'rejected',
      error: SEVEN_REQUIRED_MESSAGE,
      code: SEVEN_REQUIRED_REJECT_CODE,
    });
    expect(onFollowerMessage).not.toHaveBeenCalled();
    // No echo: neither the sender nor anyone else sees a prompt that never runs.
    expect(leaderEnd.frames().map((f) => f.type)).not.toContain('user_message_echo');
    expect(bystander.leaderEnd.frames().map((f) => f.type)).not.toContain('user_message_ack');
    expect(bystander.leaderEnd.frames().map((f) => f.type)).not.toContain('user_message_echo');
  });

  it('turns the typed refusal into the seven note in the web follower', () => {
    initFeatureFlags('standalone', { 'seven-required': 'on' });
    const notes: string[] = [];
    const watch = new FollowerPromptWatch({
      onSilence: () => {},
      onRejected: (_unit, error, code) => notes.push(promptRefusalNote(error, code, false)),
    });
    const { follower, onUserMessageAck } = setup('standalone');
    onUserMessageAck.mockImplementation((ack) => watch.noteAck(ack));

    watch.noteSent('cone', 'm2');
    follower.sendMessage('hi', 'm2');

    expect(notes).toEqual([SEVEN_REQUIRED_NOTE]);
    watch.dispose();
  });

  it('delivers as before when the flag is off', async () => {
    initFeatureFlags('standalone', { 'seven-required': 'off' });
    const { follower, onFollowerMessage, onUserMessageAck } = setup('standalone');
    follower.sendMessage('hi', 'm3');
    expect(onFollowerMessage).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(onUserMessageAck).toHaveBeenCalledWith({
        messageId: 'm3',
        scoopJid: 'cone',
        state: 'accepted',
      })
    );
  });

  it('delivers on a cloud-core hosted leader even with the flag on (Cherry embeds follow these)', async () => {
    initFeatureFlags('hosted-leader', { 'seven-required': 'on' });
    const { follower, onFollowerMessage } = setup('hosted-leader', 'slicc-cherry');
    follower.sendMessage('hi', 'm4');
    expect(onFollowerMessage).toHaveBeenCalledOnce();
  });
});
