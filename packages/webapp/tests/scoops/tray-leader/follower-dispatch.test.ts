import { SEVEN_REQUIRED_REJECT_CODE } from '@slicc/shared-ts';
import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../../src/base/logger.js';
import type { LeaderSyncContext } from '../../../src/scoops/tray-leader/context.js';
import {
  FollowerDispatch,
  type FollowerDispatchCollaborators,
} from '../../../src/scoops/tray-leader/follower-dispatch.js';
import {
  type ConnectedFollower,
  FollowerRegistry,
} from '../../../src/scoops/tray-leader/follower-registry.js';
import type { LeaderSyncManagerOptions } from '../../../src/scoops/tray-leader-sync.js';
import {
  CHERRY_RUNTIME_TAG,
  type FollowerToLeaderMessage,
} from '../../../src/scoops/tray-sync-protocol.js';

function createCollaborators(): FollowerDispatchCollaborators {
  return {
    broadcast: {
      sendSnapshotToFollower: vi.fn(async () => {}),
      sendModelCatalogToFollower: vi.fn(),
      broadcastModelState: vi.fn(),
      sendSprinklesListToFollower: vi.fn(),
      handleSprinkleFetch: vi.fn(async () => {}),
    },
    cdpRouter: {
      handleCDPRequest: vi.fn(),
      handleCDPResponse: vi.fn(),
      handleCDPEvent: vi.fn(),
    },
    remoteExec: { handleFollowerExecMessage: vi.fn() },
    fsRouter: {
      executeLocalFs: vi.fn(async () => {}),
      forwardFsRequest: vi.fn(),
      handleFsResponse: vi.fn(),
    },
    tabRouter: {
      executeLocalTabOpen: vi.fn(async () => {}),
      forwardTabOpen: vi.fn(),
      handleTabOpenResponse: vi.fn(),
      handleTabOpenError: vi.fn(),
    },
    teleportPool: { handleFollowerTargetsAdvertise: vi.fn() },
    transcriptExport: {
      handleTranscriptExportRequest: vi.fn(async () => {}),
      handleTranscriptExportCancel: vi.fn(),
      handleTranscriptExportAck: vi.fn(),
    },
    sudoDelegation: { handleResponse: vi.fn(), handleFollowerReady: vi.fn() },
    cherryRouter: { routeCherryHostEvent: vi.fn() },
    requesterTracker: { noteFollowerUserMessage: vi.fn() },
    biscottoReview: { submit: vi.fn() },
    tabTeleportRouter: { handleTeleportRequest: vi.fn(async () => {}) },
    oauthPopupDelegation: { handlePopupResponse: vi.fn() },
    computersRouter: {
      handleWatch: vi.fn(),
      handleUnwatch: vi.fn(),
      handleInput: vi.fn(),
      handleNative: vi.fn(),
    },
  };
}

function createHarness(overrides: Partial<LeaderSyncManagerOptions> = {}) {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as Logger;
  const options = {
    getMessages: () => [],
    getScoopJid: () => 'cone',
    onFollowerMessage: vi.fn(),
    onFollowerAbort: vi.fn(),
    onFollowerNewSession: vi.fn(),
    onSprinkleLick: vi.fn(),
    onForwardedLick: vi.fn(),
    onFollowerCountChanged: vi.fn(),
    sendControl: vi.fn(),
    ...overrides,
  } satisfies LeaderSyncManagerOptions;
  const followers = new FollowerRegistry({
    log,
    onMessage: vi.fn(),
    onFollowerCountChanged: options.onFollowerCountChanged,
  });
  const keepalive = { receivePing: vi.fn(), receivePong: vi.fn() };
  const send = vi.fn();
  followers.followers.set('follower', {
    bootstrapId: 'follower',
    floatType: 'extension',
    runtime: 'slicc-extension',
    lastActivity: 1,
    keepalive,
    sync: { send },
  } as unknown as ConnectedFollower);
  const context: LeaderSyncContext = {
    options,
    followers,
    log,
    sendControl: options.sendControl,
  };
  const collaborators = createCollaborators();
  return {
    collaborators,
    dispatch: new FollowerDispatch(context, collaborators),
    followers,
    keepalive,
    log,
    options,
    send,
  };
}

describe('FollowerDispatch', () => {
  it('waits for an asynchronous thinking update before broadcasting model state', async () => {
    let cachedThinkingLevel = 'off';
    let finishApply!: () => void;
    const onFollowerThinkingSet = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishApply = () => {
            cachedThinkingLevel = 'xhigh';
            resolve();
          };
        })
    );
    const { collaborators: c, dispatch, followers } = createHarness({ onFollowerThinkingSet });
    const follower = followers.followers.get('follower');
    if (!follower) throw new Error('missing follower');
    follower.selectedScoopJid = 'cone';
    const broadcastLevels: string[] = [];
    vi.mocked(c.broadcast.broadcastModelState).mockImplementation(() => {
      broadcastLevels.push(cachedThinkingLevel);
    });

    dispatch.dispatch('follower', {
      type: 'thinking.set',
      scoopJid: 'cone',
      thinkingLevel: 'xhigh',
      effortOverride: 'max',
    });

    expect(c.broadcast.broadcastModelState).not.toHaveBeenCalled();
    finishApply();
    await vi.waitFor(() => expect(broadcastLevels).toEqual(['xhigh']));
  });

  it('does not broadcast when an asynchronous thinking update is not acknowledged', async () => {
    const onFollowerThinkingSet = vi.fn(async () => false);
    const {
      collaborators: c,
      dispatch,
      followers,
      log,
    } = createHarness({
      onFollowerThinkingSet,
    });
    const follower = followers.followers.get('follower');
    if (!follower) throw new Error('missing follower');
    follower.selectedScoopJid = 'cone';

    dispatch.dispatch('follower', {
      type: 'thinking.set',
      scoopJid: 'cone',
      thinkingLevel: 'xhigh',
      effortOverride: 'max',
    });

    await vi.waitFor(() =>
      expect(log.warn).toHaveBeenCalledWith(
        'Follower thinking selection apply failed',
        expect.objectContaining({ scoopJid: 'cone' })
      )
    );
    expect(c.broadcast.broadcastModelState).not.toHaveBeenCalled();
  });

  it('dispatches model catalog, model selection, and max-effort thinking messages', () => {
    const onFollowerModelSelect = vi.fn(() => true);
    const onFollowerThinkingSet = vi.fn();
    const {
      collaborators: c,
      dispatch,
      followers,
    } = createHarness({
      onFollowerModelSelect,
      onFollowerThinkingSet,
    });
    const follower = followers.followers.get('follower');
    if (!follower) throw new Error('missing follower');
    follower.selectedScoopJid = 'selected-scoop';

    dispatch.dispatch('follower', { type: 'models.request' });
    expect(c.broadcast.sendModelCatalogToFollower).toHaveBeenCalledWith('follower');

    dispatch.dispatch('follower', { type: 'model.select', modelId: 'adobe:claude-opus-4-8' });
    // No `scoopJid` on the wire (an older follower): the leader falls back to
    // the unit that follower is viewing, never its own selection (#2310).
    expect(onFollowerModelSelect).toHaveBeenCalledWith('adobe:claude-opus-4-8', 'selected-scoop');

    dispatch.dispatch('follower', {
      type: 'thinking.set',
      scoopJid: 'stale-scoop',
      thinkingLevel: 'xhigh',
      effortOverride: 'max',
    });
    expect(onFollowerThinkingSet).toHaveBeenCalledWith('selected-scoop', 'xhigh', 'max');
    expect(c.broadcast.broadcastModelState).toHaveBeenCalledTimes(2);
  });

  it('dispatches computer.watch and computer.unwatch', () => {
    const { collaborators: c, dispatch } = createHarness();
    dispatch.dispatch('follower', {
      type: 'computer.watch',
      id: 'jsh:fake',
      fps: 2,
      maxWidth: 480,
    });
    expect(c.computersRouter?.handleWatch).toHaveBeenCalledWith('follower', 'jsh:fake', 2, 480);
    dispatch.dispatch('follower', { type: 'computer.unwatch', id: 'jsh:fake' });
    expect(c.computersRouter?.handleUnwatch).toHaveBeenCalledWith('follower', 'jsh:fake');
  });

  it('dispatches computer.input and computer.native.frame/error', () => {
    const { collaborators: c, dispatch } = createHarness();
    dispatch.dispatch('follower', {
      type: 'computer.input',
      id: 'jsh:fake',
      events: [{ type: 'key', keysym: 'Home' }],
    });
    expect(c.computersRouter?.handleInput).toHaveBeenCalledWith('follower', 'jsh:fake', [
      { type: 'key', keysym: 'Home' },
    ]);
    dispatch.dispatch('follower', {
      type: 'computer.native.frame',
      requestId: 'cap-1',
      seq: 1,
      mime: 'image/jpeg',
      width: 8,
      height: 8,
      nativeWidth: 1440,
      nativeHeight: 900,
      data: 'QUJD',
    });
    expect(c.computersRouter?.handleNative).toHaveBeenCalledWith(
      'follower',
      expect.objectContaining({ type: 'computer.native.frame', requestId: 'cap-1' })
    );
    dispatch.dispatch('follower', {
      type: 'computer.native.error',
      requestId: 'cap-1',
      error: 'Screen Recording is off',
    });
    expect(c.computersRouter?.handleNative).toHaveBeenCalledWith(
      'follower',
      expect.objectContaining({ type: 'computer.native.error', requestId: 'cap-1' })
    );
    dispatch.dispatch('follower', {
      type: 'computer.native.input.result',
      requestId: 'in-1',
      error: 'Accessibility is not allowed',
    });
    expect(c.computersRouter?.handleNative).toHaveBeenCalledWith(
      'follower',
      expect.objectContaining({ type: 'computer.native.input.result', requestId: 'in-1' })
    );
  });

  it('rejects an invalid model id without throwing or broadcasting state', () => {
    const onFollowerModelSelect = vi.fn(() => false);
    const { collaborators: c, dispatch, log } = createHarness({ onFollowerModelSelect });

    expect(() =>
      dispatch.dispatch('follower', { type: 'model.select', modelId: 'unknown:nope' })
    ).not.toThrow();

    expect(onFollowerModelSelect).toHaveBeenCalledWith('unknown:nope', undefined);
    expect(c.broadcast.broadcastModelState).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      'Rejecting unknown or unresolvable follower model selection',
      expect.objectContaining({ modelId: 'unknown:nope' })
    );
  });

  // Codex review (P1): a per-cone pick is persisted asynchronously, so
  // broadcasting before the ack recomputes `model.state` from the record's OLD
  // value and snaps the follower's picker back while the kernel runs the new
  // model (#2310).
  it('broadcasts model state only after the per-cone write is acknowledged', async () => {
    let settle: ((applied: boolean) => void) | undefined;
    const onFollowerModelSelect = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          settle = resolve;
        })
    );
    const { collaborators: c, dispatch } = createHarness({ onFollowerModelSelect });

    dispatch.dispatch('follower', {
      type: 'model.select',
      modelId: 'adobe:claude-opus-4-8',
      scoopJid: 'cone_2',
    });
    expect(c.broadcast.broadcastModelState).not.toHaveBeenCalled();

    settle?.(true);
    await vi.waitFor(() => expect(c.broadcast.broadcastModelState).toHaveBeenCalledTimes(1));
  });

  it('re-states the leader’s truth when an async model pick fails to persist', async () => {
    const onFollowerModelSelect = vi.fn(() => Promise.resolve(false));
    const { collaborators: c, dispatch, log } = createHarness({ onFollowerModelSelect });

    dispatch.dispatch('follower', { type: 'model.select', modelId: 'adobe:claude-opus-4-8' });

    // The follower already moved its picker optimistically; a correction is
    // the only thing that puts it back.
    await vi.waitFor(() => expect(c.broadcast.broadcastModelState).toHaveBeenCalledTimes(1));
    expect(log.warn).toHaveBeenCalledWith(
      'Follower model selection was not applied',
      expect.objectContaining({ modelId: 'adobe:claude-opus-4-8' })
    );
  });

  it('survives a rejected model write and still corrects the follower', async () => {
    const onFollowerModelSelect = vi.fn(() => Promise.reject(new Error('quota')));
    const { collaborators: c, dispatch, log } = createHarness({ onFollowerModelSelect });

    expect(() =>
      dispatch.dispatch('follower', { type: 'model.select', modelId: 'adobe:claude-opus-4-8' })
    ).not.toThrow();

    await vi.waitFor(() => expect(c.broadcast.broadcastModelState).toHaveBeenCalledTimes(1));
    expect(log.warn).toHaveBeenCalledWith(
      'Follower model selection failed to persist',
      expect.objectContaining({ error: 'quota' })
    );
  });

  it('routes every collaborator-owned message variant', () => {
    const { collaborators: c, dispatch } = createHarness();
    const route = (message: FollowerToLeaderMessage, spy: unknown, ...args: unknown[]) => {
      dispatch.dispatch('follower', message);
      expect(spy).toHaveBeenCalledWith(...args);
    };

    const snapshot = { type: 'request_snapshot', scoopJid: 'scoop' } as const;
    route(snapshot, c.broadcast.sendSnapshotToFollower, 'follower', 'scoop', false);
    route(
      { ...snapshot, peek: true },
      c.broadcast.sendSnapshotToFollower,
      'follower',
      'scoop',
      true
    );
    route({ type: 'sprinkles.refresh' }, c.broadcast.sendSprinklesListToFollower, 'follower');
    route(
      { type: 'sprinkle.fetch', requestId: 'fetch', sprinkleName: 'status' },
      c.broadcast.handleSprinkleFetch,
      'follower',
      'fetch',
      'status'
    );
    const targets: FollowerToLeaderMessage = {
      type: 'targets.advertise',
      runtimeId: 'remote',
      targets: [],
    };
    route(targets, c.teleportPool.handleFollowerTargetsAdvertise, 'follower', targets);
    const cdpRequest = {
      type: 'cdp.request',
      requestId: 'cdp',
      targetRuntimeId: 'remote',
      localTargetId: 'tab',
      method: 'Page.enable',
    } as const;
    route(cdpRequest, c.cdpRouter.handleCDPRequest, 'follower', cdpRequest);
    const cdpResponse = { type: 'cdp.response', requestId: 'cdp', result: {} } as const;
    route(cdpResponse, c.cdpRouter.handleCDPResponse, cdpResponse);
    route(
      { type: 'cdp.event', method: 'Page.loadEventFired', params: {}, sessionId: 'session' },
      c.cdpRouter.handleCDPEvent,
      'follower',
      'Page.loadEventFired',
      {},
      'session'
    );
    route(
      { type: 'tab.open', requestId: 'tab', targetRuntimeId: 'remote', url: 'https://x' },
      c.tabRouter.forwardTabOpen,
      'tab',
      'remote',
      'https://x',
      'follower'
    );
    route(
      { type: 'tab.opened', requestId: 'tab', targetId: 'remote:tab' },
      c.tabRouter.handleTabOpenResponse,
      'tab',
      'remote:tab'
    );
    route(
      { type: 'tab.open.error', requestId: 'tab', error: 'failed' },
      c.tabRouter.handleTabOpenError,
      'tab',
      'failed'
    );
    const request = { op: 'stat', path: '/tmp' } as const;
    route(
      { type: 'fs.request', requestId: 'fs', targetRuntimeId: 'remote', request },
      c.fsRouter.forwardFsRequest,
      'fs',
      'remote',
      request,
      'follower'
    );
    route(
      { type: 'fs.response', requestId: 'fs', response: { ok: false, error: 'failed' } },
      c.fsRouter.handleFsResponse,
      'fs',
      { ok: false, error: 'failed' }
    );

    const execMessages: FollowerToLeaderMessage[] = [
      { type: 'exec.request', requestId: 'exec', command: 'pwd' },
      { type: 'exec.chunk', requestId: 'exec', stream: 'stdout', data: 'eA==' },
      { type: 'exec.response', requestId: 'exec', exitCode: 0 },
      { type: 'exec.signal', requestId: 'exec', signal: 'SIGINT' },
    ];
    for (const message of execMessages) {
      route(message, c.remoteExec.handleFollowerExecMessage, 'follower', message);
    }
    route(
      { type: 'transcript.export.request', requestId: 'export', selector: { kind: 'active' } },
      c.transcriptExport.handleTranscriptExportRequest,
      'follower',
      'export',
      { kind: 'active' }
    );
    route(
      { type: 'transcript.export.cancel', requestId: 'export' },
      c.transcriptExport.handleTranscriptExportCancel,
      'follower',
      'export'
    );
    route(
      { type: 'transcript.export.ack', requestId: 'export', index: 2 },
      c.transcriptExport.handleTranscriptExportAck,
      'follower',
      'export',
      2
    );
    route(
      {
        type: 'sudo.approve.response',
        requestId: 'sudo-1',
        decision: 'always',
        pattern: 'git push *',
        attestation: 'biometric',
      },
      c.sudoDelegation.handleResponse,
      'follower',
      'sudo-1',
      'always',
      'git push *',
      'biometric'
    );
    const cherry = {
      type: 'cherry.host_event',
      targetId: 'remote:host',
      name: 'updated',
    } as const;
    route(cherry, c.cherryRouter.routeCherryHostEvent, 'follower', cherry);
  });

  it('routes leader-local tab and fs requests', () => {
    const { collaborators: c, dispatch } = createHarness();
    dispatch.dispatch('follower', {
      type: 'tab.open',
      requestId: 'tab',
      targetRuntimeId: 'leader',
      url: 'https://x',
    });
    expect(c.tabRouter.executeLocalTabOpen).toHaveBeenCalledWith('tab', 'https://x', 'follower');

    const request = { op: 'stat', path: '/tmp' } as const;
    dispatch.dispatch('follower', {
      type: 'fs.request',
      requestId: 'fs',
      targetRuntimeId: 'leader',
      request,
    });
    expect(c.fsRouter.executeLocalFs).toHaveBeenCalledWith('fs', request, 'follower');
  });

  it("drops a guest seat's pairing token along with its capabilities", () => {
    // Capabilities and pairing are both self-reported. A biscotto that echoed
    // the owner's token would be folded into the owner's roster entry and take
    // over where `computer.native.*` is routed (#3260).
    const { dispatch, followers } = createHarness();
    const follower = followers.followers.get('follower');
    if (!follower) throw new Error('missing fixture follower');
    follower.trust = 'biscotto';

    dispatch.dispatch('follower', {
      type: 'hello',
      protocolVersion: 3,
      capabilities: { computer: true },
      pairId: 'pair-a',
    });

    expect(follower.peerCapabilities).toEqual({});
    expect(follower.peerPairId).toBeUndefined();
  });

  it('handles direct control and lifecycle variants without changing semantics', () => {
    const { collaborators: c, dispatch, followers, keepalive, options, send } = createHarness();
    dispatch.dispatch('follower', {
      type: 'hello',
      protocolVersion: 3,
      capabilities: { exec: true },
      pairId: 'pair-a',
    });
    expect(followers.followers.get('follower')?.peerCapabilities).toEqual({ exec: true });
    // The pairing token has to be recorded, or nothing can be folded (#3260).
    expect(followers.followers.get('follower')?.peerPairId).toBe('pair-a');
    expect(options.onFollowerCountChanged).toHaveBeenCalledWith(1);

    const activityBefore = followers.followers.get('follower')?.lastActivity ?? 0;
    dispatch.dispatch('follower', { type: 'user_message', text: 'hi', messageId: 'message' });
    // No `scoops.select` from this peer: no target, leader's selection stands.
    expect(options.onFollowerMessage).toHaveBeenCalledWith('hi', 'message', undefined, {});
    // A user message is real human activity: it must bump lastActivity (the
    // fixture seeds it at 1) and record this follower as the requester origin.
    expect(followers.followers.get('follower')?.lastActivity ?? 0).toBeGreaterThan(activityBefore);
    expect(c.requesterTracker.noteFollowerUserMessage).toHaveBeenCalledWith('follower', undefined);
    dispatch.dispatch('follower', { type: 'abort' });
    expect(options.onFollowerAbort).toHaveBeenCalledOnce();
    dispatch.dispatch('follower', { type: 'new_session', action: 'save' });
    expect(options.onFollowerNewSession).toHaveBeenCalledWith('save', 'follower');

    dispatch.dispatch('follower', { type: 'scoops.select', scoopJid: 'scoop' });
    expect(followers.followers.get('follower')?.selectedScoopJid).toBe('scoop');
    expect(c.broadcast.sendSnapshotToFollower).toHaveBeenCalledWith('follower', 'scoop');
    dispatch.dispatch('follower', {
      type: 'sprinkle.lick',
      sprinkleName: 'status',
      body: { action: 'refresh' },
    });
    // Fifth arg is the unit THIS peer is looking at (its `scoops.select`
    // above): an untargeted dip lick belongs to the cone whose transcript
    // rendered the dip, not to the leader's oldest cone.
    expect(options.onSprinkleLick).toHaveBeenCalledWith(
      'status',
      { action: 'refresh' },
      undefined,
      'extension follower',
      'scoop'
    );
    dispatch.dispatch('follower', {
      type: 'lick',
      event: {
        type: 'navigate',
        timestamp: 'now',
        navigateUrl: 'https://x',
        targetScoop: 'dropped',
        body: {},
      },
    });
    expect(options.onForwardedLick).toHaveBeenCalledWith(
      expect.objectContaining({
        originFollowerId: 'follower',
        originLabel: 'extension follower',
      }),
      'follower'
    );
    const forwardedLick = options.onForwardedLick as ReturnType<typeof vi.fn>;
    expect(forwardedLick.mock.calls[0][0].targetScoop).toBeUndefined();

    dispatch.dispatch('follower', { type: 'ping' });
    expect(keepalive.receivePing).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith({ type: 'pong' });
    dispatch.dispatch('follower', { type: 'pong' });
    expect(keepalive.receivePong).toHaveBeenCalledOnce();
  });
  // ── issue #2166 ──────────────────────────────────────────────────────────

  it('records a follower sprinkle-instances report and notifies the page', () => {
    const onSprinkleInstancesChanged = vi.fn();
    const { dispatch, followers } = createHarness({ onSprinkleInstancesChanged });
    followers.setRuntimeId('follower-8a47', 'follower');

    dispatch.dispatch('follower', {
      type: 'sprinkle.instances',
      sprinkles: ['loose-ends'],
    } as FollowerToLeaderMessage);

    expect(followers.getSprinkleInstances()).toEqual([
      { name: 'loose-ends', runtimeId: 'follower-8a47', runtime: 'slicc-extension' },
    ]);
    expect(onSprinkleInstancesChanged).toHaveBeenCalledTimes(1);
  });

  describe('user_message_ack', () => {
    const ackFrames = (send: ReturnType<typeof vi.fn>) =>
      send.mock.calls.map(([frame]) => frame).filter((frame) => frame.type === 'user_message_ack');

    /** A second follower next to the harness one, to prove the ack is not broadcast. */
    const addBystander = (followers: FollowerRegistry) => {
      const bystanderSend = vi.fn();
      followers.followers.set('bystander', {
        bootstrapId: 'bystander',
        floatType: 'extension',
        runtime: 'slicc-extension',
        lastActivity: 1,
        keepalive: { receivePing: vi.fn(), receivePong: vi.fn() },
        sync: { send: bystanderSend },
      } as unknown as ConnectedFollower);
      return bystanderSend;
    };

    it('acks an accepted delivery to the sender only, once it settles', async () => {
      let settle!: () => void;
      const onFollowerMessage = vi.fn(
        () =>
          new Promise<{ scoopJid: string; state: 'accepted' }>((resolve) => {
            settle = () => resolve({ scoopJid: 'cone_b', state: 'accepted' });
          })
      );
      const { dispatch, followers, send } = createHarness({ onFollowerMessage });
      const bystanderSend = addBystander(followers);

      dispatch.dispatch('follower', { type: 'user_message', text: 'hi', messageId: 'm1' });
      await Promise.resolve();
      expect(ackFrames(send)).toEqual([]);

      settle();
      await vi.waitFor(() =>
        expect(ackFrames(send)).toEqual([
          { type: 'user_message_ack', messageId: 'm1', scoopJid: 'cone_b', state: 'accepted' },
        ])
      );
      expect(ackFrames(bystanderSend)).toEqual([]);
    });

    it('acks a refused delivery as rejected with the error', async () => {
      const onFollowerMessage = vi.fn(async () => ({
        scoopJid: 'cone',
        state: 'rejected' as const,
        error: 'kernel gone',
      }));
      const { dispatch, send } = createHarness({ onFollowerMessage });
      dispatch.dispatch('follower', { type: 'user_message', text: 'hi', messageId: 'm2' });
      await vi.waitFor(() =>
        expect(ackFrames(send)).toEqual([
          {
            type: 'user_message_ack',
            messageId: 'm2',
            scoopJid: 'cone',
            state: 'rejected',
            error: 'kernel gone',
          },
        ])
      );
    });

    it('sends no ack when the adapter returns no outcome', async () => {
      const { dispatch, send } = createHarness();
      dispatch.dispatch('follower', { type: 'user_message', text: 'hi', messageId: 'm3' });
      await Promise.resolve();
      await Promise.resolve();
      expect(ackFrames(send)).toEqual([]);
    });

    it('drops the ack when the sender left before delivery settled', async () => {
      let settle!: () => void;
      const onFollowerMessage = vi.fn(
        () =>
          new Promise<{ scoopJid: string; state: 'accepted' }>((resolve) => {
            settle = () => resolve({ scoopJid: 'cone', state: 'accepted' });
          })
      );
      const { dispatch, followers, send } = createHarness({ onFollowerMessage });
      const bystanderSend = addBystander(followers);
      dispatch.dispatch('follower', { type: 'user_message', text: 'hi', messageId: 'm4' });
      followers.followers.delete('follower');
      settle();
      await Promise.resolve();
      await Promise.resolve();
      expect(ackFrames(send)).toEqual([]);
      expect(ackFrames(bystanderSend)).toEqual([]);
    });

    it('logs instead of acking when the outcome itself rejects', async () => {
      const onFollowerMessage = vi.fn(() => Promise.reject(new Error('adapter bug')));
      const { dispatch, log, send } = createHarness({ onFollowerMessage });
      dispatch.dispatch('follower', { type: 'user_message', text: 'hi', messageId: 'm5' });
      await vi.waitFor(() =>
        expect(log.warn).toHaveBeenCalledWith(
          'Follower message delivery outcome failed',
          expect.objectContaining({ messageId: 'm5', error: 'adapter bug' })
        )
      );
      expect(ackFrames(send)).toEqual([]);
    });
  });
  describe('seven-required refusal', () => {
    const refusal = {
      error: 'SLICC 6 no longer takes new prompts.',
      code: SEVEN_REQUIRED_REJECT_CODE,
    } as const;
    const frames = (send: ReturnType<typeof vi.fn>) => send.mock.calls.map(([frame]) => frame);

    it.each([
      ['a browser follower', 'slicc-standalone', 'standalone'],
      ['the iOS app', 'slicc-ios', 'ios'],
      ['the follow CLI', 'slicc-cli', 'cli'],
      ['the extension side panel (a ui-only Cherry follower)', CHERRY_RUNTIME_TAG, 'cherry'],
    ] as const)(
      'answers %s at once with the typed ack, delivering nothing',
      (_who, runtime, floatType) => {
        const onFollowerMessage = vi.fn();
        const { collaborators, dispatch, followers, send } = createHarness({
          onFollowerMessage,
          refuseFollowerMessages: () => refusal,
        });
        const follower = followers.followers.get('follower')!;
        Object.assign(follower, { runtime, floatType, selectedScoopJid: 'cone_b' });

        dispatch.dispatch('follower', { type: 'user_message', text: 'hi', messageId: 'm7' });

        expect(frames(send)).toEqual([
          {
            type: 'user_message_ack',
            messageId: 'm7',
            scoopJid: 'cone_b',
            state: 'rejected',
            error: refusal.error,
            code: SEVEN_REQUIRED_REJECT_CODE,
          },
        ]);
        expect(onFollowerMessage).not.toHaveBeenCalled();
        expect(collaborators.requesterTracker.noteFollowerUserMessage).not.toHaveBeenCalled();
      }
    );

    it('refuses a biscotto before its message is put to the owner for review', () => {
      const { collaborators, dispatch, followers, send } = createHarness({
        refuseFollowerMessages: () => refusal,
      });
      Object.assign(followers.followers.get('follower')!, {
        trust: 'biscotto',
        biscotto: { id: 'b1', label: 'Guest' },
      });
      dispatch.dispatch('follower', { type: 'user_message', text: 'hi', messageId: 'm8' });
      expect(collaborators.biscottoReview.submit).not.toHaveBeenCalled();
      expect(frames(send)).toEqual([
        expect.objectContaining({ type: 'user_message_ack', messageId: 'm8', scoopJid: '' }),
      ]);
    });

    it('delivers as before when the leader takes prompts', async () => {
      const onFollowerMessage = vi.fn(async () => ({
        scoopJid: 'cone',
        state: 'accepted' as const,
      }));
      const { dispatch, send } = createHarness({
        onFollowerMessage,
        refuseFollowerMessages: () => null,
      });
      dispatch.dispatch('follower', { type: 'user_message', text: 'hi', messageId: 'm9' });
      expect(onFollowerMessage).toHaveBeenCalledOnce();
      await vi.waitFor(() =>
        expect(frames(send)).toEqual([
          { type: 'user_message_ack', messageId: 'm9', scoopJid: 'cone', state: 'accepted' },
        ])
      );
    });
  });
});
