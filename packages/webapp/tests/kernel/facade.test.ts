/**
 * Facade parity test.
 *
 * Drives the existing `Bridge` (host side) and `OffscreenClient`
 * (panel side) through their typed `KernelFacade` / `KernelClientFacade`
 * surfaces and pins the seams the compat contract calls out:
 *
 *   - `request-state` snapshot shape (round-trip across the bridge)
 *   - `scoop-drop` deletes the right session id
 *   - `clear-chat` deletes every scoop's session id
 *   - `panel-cdp-command` round-trip
 *   - `tool-ui-action` routing
 *   - `agent-event` `text_delta` ordering preserved through the facade emit
 *   - follower-sync `user-message` diversion
 *
 * The test mocks chrome.runtime (so the existing transport adapter binds)
 * and runs both bridge and client against the same listener fan-out — when
 * the bridge emits, the client's listener fires.
 *
 * The point is the *typed surface*: every interaction here goes through a
 * `KernelFacade` / `KernelClientFacade`-typed binding, never the concrete
 * class. If the structural contract drifts, this file stops compiling.
 */

import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { RegisteredScoop } from '../../src/scoops/types.js';

// ---------------------------------------------------------------------------
// Mock chrome.runtime — fan-out style so a panel-source message reaches the
// bridge listener and a kernel-source message reaches the client
// listener.
// ---------------------------------------------------------------------------

type ChromeListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (r?: unknown) => void
) => boolean | void;

const messageListeners: ChromeListener[] = [];
const sentMessages: unknown[] = [];

const mockChrome = {
  runtime: {
    id: 'test-extension-id',
    lastError: undefined,
    sendMessage: vi.fn(async (msg: unknown) => {
      sentMessages.push(msg);
      // Fan out to every other listener (excluding self isn't important
      // here — listeners filter by `source`).
      for (const listener of messageListeners) {
        listener(msg, {}, () => {});
      }
    }),
    onMessage: {
      addListener: vi.fn((cb: ChromeListener) => {
        messageListeners.push(cb);
      }),
      removeListener: vi.fn((cb: ChromeListener) => {
        const i = messageListeners.indexOf(cb);
        if (i >= 0) messageListeners.splice(i, 1);
      }),
    },
  },
};

(globalThis as unknown as { chrome: typeof mockChrome }).chrome = mockChrome;

// ---------------------------------------------------------------------------
// Hoisted module mocks — must match `Bridge` / `OffscreenClient`
// import shapes.
// ---------------------------------------------------------------------------

const { mockSessionStore, mockHandleAction } = vi.hoisted(() => ({
  mockSessionStore: vi.fn(function (this: Record<string, Mock>) {
    this.init = vi.fn().mockResolvedValue(undefined);
    this.saveMessages = vi.fn().mockResolvedValue(undefined);
    this.delete = vi.fn().mockResolvedValue(undefined);
  }),
  mockHandleAction: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/scoops/chat-session-store.js', () => ({
  SessionStore: mockSessionStore,
}));

vi.mock('../../src/tools/tool-ui.js', () => ({
  toolUIRegistry: {
    handleAction: mockHandleAction,
    // `Bridge.handleToolUIAction` short-circuits on the reserved
    // `__mounted` ack and calls `markMounted` instead — provide a stub so
    // the import resolves under the strict mock.
    markMounted: vi.fn(),
  },
  TOOL_UI_MOUNTED_ACTION: '__mounted',
}));

const { Bridge } = await import('../../src/kernel/facade.js');
const { SEVEN_REQUIRED_MESSAGE, SevenRequiredError, TurnRefusedError, turnRefusalCodeOf } =
  await import('../../src/core/seven-required.js');
const { SEVEN_REQUIRED_REJECT_CODE } = await import('@slicc/shared-ts');
const { OffscreenClient } = await import('../../src/ui/offscreen-client.js');

import type {
  KernelClientCallbacks,
  KernelClientFacade,
  KernelFacade,
} from '../../src/kernel/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeOrchestratorMock() {
  return {
    getScoops: vi.fn((): RegisteredScoop[] => [
      {
        jid: 'cone_1',
        name: 'Cone',
        folder: 'cone',
        parentJid: null,
        requiresTrigger: false,
        assistantLabel: 'sliccy',
        addedAt: new Date().toISOString(),
        model: { provider: 'anthropic', id: 'claude-opus-4-6' },
      },
      {
        jid: 'scoop_test',
        name: 'Test',
        folder: 'test-scoop',
        parentJid: 'cone_1',
        requiresTrigger: true,
        assistantLabel: 'test-scoop',
        addedAt: new Date().toISOString(),
        config: { thinkingLevel: 'max' as const },
      },
    ]),
    handleMessage: vi.fn().mockResolvedValue(undefined),
    assertTurnsAllowed: vi.fn(),
    createScoopTab: vi.fn(),
    registerScoop: vi.fn().mockResolvedValue(undefined),
    unregisterScoop: vi.fn().mockResolvedValue(undefined),
    stopScoop: vi.fn(),
    clearQueuedMessages: vi.fn().mockResolvedValue(undefined),
    deleteQueuedMessage: vi.fn().mockResolvedValue(undefined),
    clearAllMessages: vi.fn().mockResolvedValue(undefined),
    clearScoopMessages: vi.fn().mockResolvedValue(undefined),
    delegateToScoop: vi.fn().mockResolvedValue(undefined),
    refreshModels: vi.fn(),
    setScoopModel: vi.fn().mockResolvedValue(true),
    setScoopThinkingLevel: vi.fn().mockResolvedValue(undefined),
    resetFilesystem: vi.fn().mockResolvedValue(undefined),
    reloadAllSkills: vi.fn().mockResolvedValue(undefined),
    getSessionCosts: vi.fn(() => ({})),
    getWorkUnits: vi.fn(() => ({
      close: vi.fn().mockResolvedValue(undefined),
    })),
  };
}

function makeClientCallbacks(): KernelClientCallbacks & {
  agentEvents: unknown[];
  scoopMessagesReplaced: Array<{ scoopJid: string; messages: unknown[] }>;
} {
  const agentEvents: unknown[] = [];
  const scoopMessagesReplaced: Array<{ scoopJid: string; messages: unknown[] }> = [];
  return {
    agentEvents,
    scoopMessagesReplaced,
    onStatusChange: vi.fn(),
    onScoopCreated: vi.fn(),
    onScoopListUpdate: vi.fn(),
    onIncomingMessage: vi.fn(),
    onScoopMessagesReplaced: (scoopJid, messages) =>
      void scoopMessagesReplaced.push({ scoopJid, messages }),
    onReady: vi.fn(),
  };
}

async function tick(ms = 10): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Kernel facade parity', () => {
  let facade: KernelFacade;
  let client: KernelClientFacade;
  let offscreen: InstanceType<typeof OffscreenClient>;
  let orchestrator: ReturnType<typeof makeOrchestratorMock>;
  let callbacks: ReturnType<typeof makeClientCallbacks>;

  beforeEach(async () => {
    sentMessages.length = 0;
    messageListeners.length = 0;
    vi.clearAllMocks();

    // Construct bridge — it registers a chrome.runtime listener eagerly
    // for emit (no-op until bind), but the panel-side listener it
    // installs lives inside `bind()`.
    const bridge = new Bridge();
    facade = bridge;

    orchestrator = makeOrchestratorMock();
    await bridge.bind(orchestrator as unknown as Parameters<typeof bridge.bind>[0]);

    // Construct client — registers its own panel-side listener eagerly.
    callbacks = makeClientCallbacks();
    const offscreenClient = new OffscreenClient(callbacks);
    client = offscreenClient;
    offscreen = offscreenClient;
  });

  // 1. request-state snapshot shape
  it('client.requestState → bridge.buildStateSnapshot reaches the panel intact', async () => {
    client.requestState();
    await tick();

    const snapshot = facade.buildStateSnapshot();
    expect(snapshot.type).toBe('state-snapshot');
    expect(snapshot.scoops).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ jid: 'cone_1', parentId: null }),
        expect.objectContaining({
          jid: 'scoop_test',
          parentId: 'cone_1',
          config: { thinkingLevel: 'max' },
        }),
      ])
    );
    // Bridge sent the same snapshot to the panel as a side-effect of
    // handling `request-state`.
    expect(sentMessages).toContainEqual(
      expect.objectContaining({
        source: 'offscreen',
        payload: expect.objectContaining({ type: 'state-snapshot' }),
      })
    );
  });

  it('client forwards pi-ai max thinking levels over the extension bridge', async () => {
    client.setScoopThinkingLevel('scoop_test', 'max');
    await tick();

    expect(orchestrator.setScoopThinkingLevel).toHaveBeenCalledWith('scoop_test', 'max', undefined);
  });

  // 2. scoop-drop deletes the right session id
  it('client.unregisterScoop("scoop_test") triggers SessionStore.delete("session-test-scoop")', async () => {
    await client.unregisterScoop('scoop_test');
    await tick();

    const sessionStore = (facade as unknown as { sessionStore: { delete: Mock } }).sessionStore;
    expect(sessionStore.delete).toHaveBeenCalledWith('session-test-scoop');
    expect(orchestrator.unregisterScoop).toHaveBeenCalledWith('scoop_test');
  });

  // 2c. Dropping a cone with an onParentClose:'detach' child must not forget
  //     the promoted survivor's session (#2278).
  it('cone drop with detach survivor keeps the survivor session', async () => {
    const keeper = {
      jid: 'scoop_keeper',
      name: 'Keeper',
      folder: 'keeper',
      parentJid: 'cone_1' as string | null,
      requiresTrigger: true,
      assistantLabel: 'keeper',
      addedAt: new Date().toISOString(),
      onParentClose: 'detach' as const,
    };
    const otherRoot = {
      jid: 'cone_2',
      name: 'Other',
      folder: 'cone-other',
      parentJid: null as string | null,
      requiresTrigger: false,
      assistantLabel: 'Other',
      addedAt: new Date().toISOString(),
    };
    let scoops: RegisteredScoop[] = [
      {
        jid: 'cone_1',
        name: 'Cone',
        folder: 'cone',
        parentJid: null,
        requiresTrigger: false,
        assistantLabel: 'sliccy',
        addedAt: new Date().toISOString(),
      },
      keeper,
      otherRoot,
    ];
    orchestrator.getScoops.mockImplementation(() => scoops);
    orchestrator.getWorkUnits.mockReturnValue({
      close: vi.fn(async (jid: string) => {
        // Promote detach child, drop the cone.
        scoops = scoops
          .filter((s) => s.jid !== jid)
          .map((s) =>
            s.jid === keeper.jid ? { ...s, parentJid: null, requiresTrigger: false } : s
          );
      }),
    });

    await client.unregisterScoop('cone_1');
    await tick();

    const sessionStore = (facade as unknown as { sessionStore: { delete: Mock } }).sessionStore;
    expect(sessionStore.delete).toHaveBeenCalledWith('session-cone');
    expect(sessionStore.delete).not.toHaveBeenCalledWith('session-keeper');
  });

  // 2b. delete-queued-message: dismissing a queued card on the panel
  //     drops the matching id from the orchestrator queue (and IndexedDB
  //     via deleteMessage), leaving neighbouring queued items intact.
  it('client.deleteQueuedMessage(jid, id) → orchestrator.deleteQueuedMessage(jid, id)', async () => {
    await client.deleteQueuedMessage('cone_1', 'msg-42');
    await tick();
    expect(orchestrator.deleteQueuedMessage).toHaveBeenCalledWith('cone_1', 'msg-42');
    expect(orchestrator.clearQueuedMessages).not.toHaveBeenCalled();
  });

  // 3. clear-chat is cone-only by design: only the cone's session row
  //    is deleted from the SessionStore and only the cone's runtime
  //    state is reset via clearScoopMessages. Scoops survive.
  it('client.clearAllMessages() → SessionStore.delete called only for the cone session', async () => {
    void client.clearAllMessages();
    await tick();

    const sessionStore = (facade as unknown as { sessionStore: { delete: Mock } }).sessionStore;
    expect(sessionStore.delete).toHaveBeenCalledWith('session-cone');
    expect(sessionStore.delete).not.toHaveBeenCalledWith('session-test-scoop');
    expect(orchestrator.clearScoopMessages).toHaveBeenCalledWith('cone_1');
    expect(orchestrator.clearAllMessages).not.toHaveBeenCalled();
  });

  // 3b. With several roots, clear-chat targets the one the panel names
  //     (#2272): cone B's session and runtime state are reset, cone A's are
  //     untouched. An unknown jid falls back to the default root.
  it('client.clearAllMessages(jid) → clears that root only', async () => {
    orchestrator.getScoops.mockReturnValue([
      ...orchestrator.getScoops(),
      {
        jid: 'cone_2',
        name: 'Research',
        folder: 'cone-research',
        parentJid: null,
        requiresTrigger: false,
        assistantLabel: 'Research',
        addedAt: new Date().toISOString(),
      },
    ]);

    void client.clearAllMessages('cone_2');
    await tick();

    const sessionStore = (facade as unknown as { sessionStore: { delete: Mock } }).sessionStore;
    expect(sessionStore.delete).toHaveBeenCalledWith('session-cone-research');
    expect(sessionStore.delete).not.toHaveBeenCalledWith('session-cone');
    expect(orchestrator.clearScoopMessages).toHaveBeenCalledWith('cone_2');
    expect(orchestrator.clearScoopMessages).not.toHaveBeenCalledWith('cone_1');
  });

  // 3d. "Erase" carries the discard intent through to the orchestrator so the
  //     kernel deletes the live compaction snapshot inside the writer's own
  //     index transaction; a plain clear does not name the option at all.
  it('client.clearAllMessages(jid, { discardLiveSnapshot }) → forwards the erase intent', async () => {
    void client.clearAllMessages('cone_1', { discardLiveSnapshot: true });
    await tick();

    expect(orchestrator.clearScoopMessages).toHaveBeenCalledWith('cone_1', {
      discardLiveSnapshot: true,
    });
  });

  // 3c. cone-create with a purpose and a first message (#2272): the purpose
  //     lands on the record's system-prompt hook, the message goes through
  //     the ordinary user-message path into the NEW cone's buffer.
  it('cone-create with description + prompt registers the purpose and starts the first turn', async () => {
    await client.registerScoop(
      {
        jid: 'temp',
        name: 'Research',
        folder: 'cone-pending-2',
        parentJid: null,
        requiresTrigger: false,
        assistantLabel: 'Research',
        addedAt: '',
      },
      { description: ' Paper survey ', prompt: 'Start with the abstracts.' }
    );
    await tick();

    expect(orchestrator.registerScoop).toHaveBeenCalledOnce();
    const record = orchestrator.registerScoop.mock.calls[0][0] as RegisteredScoop;
    expect(record.parentJid).toBeNull();
    expect(record.folder).toBe('cone-research');
    expect(record.config?.systemPromptAppend).toBe('This cone is for: Paper survey');
    expect(orchestrator.handleMessage).toHaveBeenCalledOnce();
    const channelMsg = orchestrator.handleMessage.mock.calls[0][0] as {
      chatJid: string;
      content: string;
      senderId: string;
    };
    expect(channelMsg.chatJid).toBe(record.jid);
    expect(channelMsg.content).toBe('Start with the abstracts.');
    expect(channelMsg.senderId).toBe('user');
  });

  it('cone-create with a prompt while seven-required is closed: the cone, an error card, no turn', async () => {
    orchestrator.assertTurnsAllowed.mockImplementation(() => {
      throw new SevenRequiredError();
    });
    sentMessages.length = 0;
    await client.registerScoop(
      {
        jid: 'temp',
        name: 'Research',
        folder: 'cone-pending-2',
        parentJid: null,
        requiresTrigger: false,
        assistantLabel: 'Research',
        addedAt: '',
      },
      { prompt: 'Start with the abstracts.' }
    );
    await tick();

    expect(orchestrator.registerScoop).toHaveBeenCalledOnce();
    const record = orchestrator.registerScoop.mock.calls[0][0] as RegisteredScoop;
    expect(orchestrator.handleMessage).not.toHaveBeenCalled();
    expect((facade as InstanceType<typeof Bridge>).getMessagesForJid(record.jid)).toEqual([]);
    expect(sentMessages).toContainEqual(
      expect.objectContaining({
        payload: { type: 'error', scoopJid: record.jid, error: SEVEN_REQUIRED_MESSAGE },
      })
    );
  });

  // 3d. A new cone starts on the model of the cone the page has selected
  //      (#2310); a page that sends none falls back to the default root's.
  it('cone-create starts the new cone on the model the page sent', async () => {
    await client.registerScoop({
      jid: 'temp',
      name: 'Research',
      folder: 'cone-pending-2',
      parentJid: null,
      requiresTrigger: false,
      assistantLabel: 'Research',
      addedAt: '',
      model: { provider: 'adobe', id: 'claude-sonnet-4-6' },
    });
    await tick();

    const record = orchestrator.registerScoop.mock.calls[0][0] as RegisteredScoop;
    expect(record.model).toEqual({ provider: 'adobe', id: 'claude-sonnet-4-6' });
  });

  it('cone-create falls back to the default root’s model when the page sends none', async () => {
    await client.registerScoop({
      jid: 'temp',
      name: 'Research',
      folder: 'cone-pending-2',
      parentJid: null,
      requiresTrigger: false,
      assistantLabel: 'Research',
      addedAt: '',
    });
    await tick();

    const record = orchestrator.registerScoop.mock.calls[0][0] as RegisteredScoop;
    expect(record.model).toEqual({ provider: 'anthropic', id: 'claude-opus-4-6' });
  });

  it('cone-create without extras registers a plain root and starts nothing', async () => {
    await client.registerScoop({
      jid: 'temp',
      name: 'Plain',
      folder: 'cone-pending-2',
      parentJid: null,
      requiresTrigger: false,
      assistantLabel: 'Plain',
      addedAt: '',
    });
    await tick();
    const record = orchestrator.registerScoop.mock.calls[0][0] as RegisteredScoop;
    expect(record.config).toBeUndefined();
    expect(orchestrator.handleMessage).not.toHaveBeenCalled();
  });

  it('client.clearAllMessages(unknown jid) falls back to the default root', async () => {
    void client.clearAllMessages('cone_gone');
    await tick();

    const sessionStore = (facade as unknown as { sessionStore: { delete: Mock } }).sessionStore;
    expect(sessionStore.delete).toHaveBeenCalledWith('session-cone');
    expect(orchestrator.clearScoopMessages).toHaveBeenCalledWith('cone_1');
  });

  // 4. panel-cdp-command round-trip
  it('panel-cdp-command goes through BrowserAPI and returns panel-cdp-response', async () => {
    const send = vi.fn().mockResolvedValue({ ok: true, foo: 1 });
    const browser = {
      getTransport: () => ({ send }),
    };

    // Re-bind with a BrowserAPI stub. Contract: rebind is allowed
    // and must not double-listen — the bridge's own `transportUnsubscribe`
    // is what guarantees that.
    type BindFn = (
      orch: ReturnType<typeof makeOrchestratorMock>,
      browserAPI?: typeof browser
    ) => Promise<void>;
    await (facade.bind as unknown as BindFn)(orchestrator, browser);

    // Simulate a panel-cdp-command — go directly through the
    // chrome.runtime mock to mimic the panel sending it.
    sentMessages.length = 0;
    for (const listener of messageListeners) {
      listener(
        {
          source: 'panel',
          payload: {
            type: 'panel-cdp-command',
            id: 42,
            method: 'Page.navigate',
            params: { url: 'https://example.com' },
          },
        },
        {},
        () => {}
      );
    }
    await tick();

    expect(send).toHaveBeenCalledWith('Page.navigate', { url: 'https://example.com' }, undefined);
    expect(sentMessages).toContainEqual(
      expect.objectContaining({
        source: 'offscreen',
        payload: expect.objectContaining({
          type: 'panel-cdp-response',
          id: 42,
          result: { ok: true, foo: 1 },
        }),
      })
    );
  });

  // 5. tool-ui-action routing
  it('tool-ui-action routes to toolUIRegistry.handleAction', async () => {
    for (const listener of messageListeners) {
      listener(
        {
          source: 'panel',
          payload: {
            type: 'tool-ui-action',
            requestId: 'req-9',
            action: 'submit',
            data: { value: 'hello' },
          },
        },
        {},
        () => {}
      );
    }
    await tick();

    expect(mockHandleAction).toHaveBeenCalledWith('req-9', {
      action: 'submit',
      data: { value: 'hello' },
    });
  });

  // 6. agent-event text_delta ordering preserved through facade emit
  it('text_delta deltas appear in order on the wire and reach the client agent handle in order', async () => {
    // Subscribe via the typed handle, capture events.
    const handle = client.createAgentHandle();
    client.setSelectedScoopJid('cone_1');
    const events: Array<{ type: string; text?: string }> = [];
    handle.onEvent((event) => {
      events.push({ type: event.type, text: 'text' in event ? event.text : undefined });
    });

    // Bridge-side: invoke the streaming callbacks in the order an LLM
    // would produce them. The bridge's `createCallbacks` is the only
    // place that knows how to wire orchestrator events into the wire,
    // so we go through it here.
    const orchCallbacks = Bridge.createCallbacks(facade as InstanceType<typeof Bridge>);
    orchCallbacks.onResponse?.('cone_1', 'Hel', true);
    orchCallbacks.onResponse?.('cone_1', 'lo ', true);
    orchCallbacks.onResponse?.('cone_1', 'world', true);
    orchCallbacks.onResponseDone?.('cone_1');
    await tick();

    const deltaTexts = events.filter((e) => e.type === 'content_delta').map((e) => e.text);
    expect(deltaTexts).toEqual(['Hel', 'lo ', 'world']);
    expect(events.some((e) => e.type === 'content_done')).toBe(true);
  });

  // 7. follower-sync user-message diversion
  it('user-message is diverted to followerSync.sendMessage when a follower is attached', async () => {
    const followerSendMessage = vi.fn();
    facade.setFollowerSync({
      sendMessage: followerSendMessage,
    } as unknown as Parameters<typeof facade.setFollowerSync>[0]);

    // Simulate the panel sending a user message.
    for (const listener of messageListeners) {
      listener(
        {
          source: 'panel',
          payload: {
            type: 'user-message',
            scoopJid: 'cone_1',
            text: 'follower hi',
            messageId: 'msg-follower-1',
          },
        },
        {},
        () => {}
      );
    }
    await tick();

    expect(followerSendMessage).toHaveBeenCalledWith('follower hi', 'msg-follower-1', undefined);
    // The local orchestrator must NOT have seen the message in follower mode.
    expect(orchestrator.handleMessage).not.toHaveBeenCalled();
  });

  it('answers a user-message requestId with ok once the kernel takes the prompt', async () => {
    sentMessages.length = 0;
    for (const listener of messageListeners) {
      listener(
        {
          source: 'panel',
          payload: {
            type: 'user-message',
            requestId: 'um-1',
            scoopJid: 'cone_1',
            text: 'hi',
            messageId: 'msg-1',
          },
        },
        {},
        () => {}
      );
    }
    await tick();

    expect(orchestrator.handleMessage).toHaveBeenCalled();
    expect(sentMessages).toContainEqual(
      expect.objectContaining({
        source: 'offscreen',
        payload: {
          type: 'user-message-ack',
          requestId: 'um-1',
          messageId: 'msg-1',
          scoopJid: 'cone_1',
          ok: true,
        },
      })
    );
  });

  it('answers a user-message requestId with the kernel error when handleMessage refuses', async () => {
    orchestrator.handleMessage.mockRejectedValueOnce(new Error('gelatiere has no model'));
    sentMessages.length = 0;
    for (const listener of messageListeners) {
      listener(
        {
          source: 'panel',
          payload: {
            type: 'user-message',
            requestId: 'um-2',
            scoopJid: 'cone_1',
            text: 'hi',
            messageId: 'msg-2',
          },
        },
        {},
        () => {}
      );
    }
    await tick();

    expect(sentMessages).toContainEqual(
      expect.objectContaining({
        source: 'offscreen',
        payload: {
          type: 'user-message-ack',
          requestId: 'um-2',
          messageId: 'msg-2',
          scoopJid: 'cone_1',
          ok: false,
          error: 'gelatiere has no model',
        },
      })
    );
  });

  it('refuses a user-message while seven-required is closed: typed ack, nothing buffered', async () => {
    orchestrator.assertTurnsAllowed.mockImplementation(() => {
      throw new SevenRequiredError();
    });
    const panelAck = offscreen.sendUserMessage({
      scoopJid: 'cone_1',
      text: 'one more thing',
      messageId: 'msg-7',
    });
    const refused = await panelAck.then(
      () => null,
      (err: unknown) => err
    );

    // The kernel never saw the prompt, and it joined no transcript.
    expect(orchestrator.handleMessage).not.toHaveBeenCalled();
    expect((facade as InstanceType<typeof Bridge>).getMessagesForJid('cone_1')).not.toContainEqual(
      expect.objectContaining({ id: 'msg-7' })
    );
    expect(sentMessages).toContainEqual(
      expect.objectContaining({
        source: 'offscreen',
        payload: expect.objectContaining({
          type: 'user-message-ack',
          messageId: 'msg-7',
          ok: false,
          error: SEVEN_REQUIRED_MESSAGE,
          code: SEVEN_REQUIRED_REJECT_CODE,
        }),
      })
    );
    // The panel-RPC rejection keeps the code for the tray leader to forward.
    expect(refused).toBeInstanceOf(TurnRefusedError);
    expect(turnRefusalCodeOf(refused)).toBe(SEVEN_REQUIRED_REJECT_CODE);
  });

  it('keeps a plain kernel refusal uncoded', async () => {
    orchestrator.handleMessage.mockRejectedValueOnce(new Error('kernel busy'));
    const refused = await offscreen
      .sendUserMessage({ scoopJid: 'cone_1', text: 'hi', messageId: 'msg-8' })
      .then(
        () => null,
        (err: unknown) => err
      );
    expect(refused).toBeInstanceOf(Error);
    expect(refused).not.toBeInstanceOf(TurnRefusedError);
    expect(turnRefusalCodeOf(refused)).toBeUndefined();
  });

  it('surfaces a refused composer send (no requestId) as an error card', async () => {
    orchestrator.assertTurnsAllowed.mockImplementation(() => {
      throw new SevenRequiredError();
    });
    sentMessages.length = 0;
    for (const listener of messageListeners) {
      listener(
        {
          source: 'panel',
          payload: { type: 'user-message', scoopJid: 'cone_1', text: 'hi', messageId: 'msg-9' },
        },
        {},
        () => {}
      );
    }
    await tick();
    expect(orchestrator.handleMessage).not.toHaveBeenCalled();
    expect(sentMessages).toContainEqual(
      expect.objectContaining({
        payload: { type: 'error', scoopJid: 'cone_1', error: SEVEN_REQUIRED_MESSAGE },
      })
    );
  });

  it('acks a user-message requestId on handoff without waiting for the agent turn', async () => {
    // Idle handleMessage awaits the full turn — the panel's ~5s ack bound
    // must not race that (#3516).
    let resolveTurn!: () => void;
    orchestrator.handleMessage.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveTurn = resolve;
      })
    );
    sentMessages.length = 0;
    for (const listener of messageListeners) {
      listener(
        {
          source: 'panel',
          payload: {
            type: 'user-message',
            requestId: 'um-3',
            scoopJid: 'cone_1',
            text: 'long turn',
            messageId: 'msg-3',
          },
        },
        {},
        () => {}
      );
    }
    await tick();

    expect(sentMessages).toContainEqual(
      expect.objectContaining({
        source: 'offscreen',
        payload: {
          type: 'user-message-ack',
          requestId: 'um-3',
          messageId: 'msg-3',
          scoopJid: 'cone_1',
          ok: true,
        },
      })
    );
    expect(orchestrator.createScoopTab).not.toHaveBeenCalled();
    resolveTurn();
    await tick();
    expect(orchestrator.createScoopTab).toHaveBeenCalledWith('cone_1');
  });
});
