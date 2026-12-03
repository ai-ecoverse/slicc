/**
 * `seven-required` (W1 item 2): while the gate is closed the orchestrator
 * refuses every new turn, whatever its source, before anything is saved or
 * queued, and with a typed error a client can show. With the gate open (the
 * flag off, or an exempt float) nothing changes.
 */
import 'fake-indexeddb/auto';
import { SEVEN_REQUIRED_REJECT_CODE } from '@slicc/shared-ts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type FeatureFlagFloat,
  getFeatureFlagFloat,
  initFeatureFlags,
  listFlags,
} from '../../src/core/feature-flags.js';
import {
  isSevenRequired,
  SEVEN_REQUIRED_MESSAGE,
  SevenRequiredError,
} from '../../src/core/seven-required.js';
import { defaultLickEventHandler } from '../../src/kernel/host.js';
import {
  clearAllMessages,
  deleteScoop,
  getAllScoops,
  getMessagesForScoop,
  initDB,
  saveScoop,
} from '../../src/scoops/db.js';
import type { LickEvent } from '../../src/scoops/lick-manager.js';
import { Orchestrator } from '../../src/scoops/orchestrator.js';
import { TurnJournal } from '../../src/scoops/scoop-context/turn-journal.js';
import type { ChannelMessage, RegisteredScoop } from '../../src/scoops/types.js';

const cone: RegisteredScoop = {
  jid: 'cone_seven_1',
  name: 'Cone',
  folder: 'cone',
  parentJid: null,
  requiresTrigger: false,
  assistantLabel: 'sliccy',
  addedAt: new Date().toISOString(),
};

function callbacks() {
  return {
    onResponse: vi.fn(),
    onResponseDone: vi.fn(),
    onSendMessage: vi.fn(),
    onStatusChange: vi.fn(),
    onError: vi.fn(),
    onIncomingMessage: vi.fn(),
    getBrowserAPI: vi.fn(() => ({}) as never),
  };
}

const container = { appendChild: () => {} } as unknown as HTMLElement;

function message(channel: string, overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    id: `${channel}-${Math.random().toString(36).slice(2)}`,
    chatJid: cone.jid,
    senderId: channel,
    senderName: channel,
    content: `a ${channel} turn`,
    timestamp: new Date().toISOString(),
    fromAssistant: false,
    channel,
    ...overrides,
  };
}

/** Every channel a turn can arrive on: the composer, followers, licks, scoop notifications. */
const TURN_CHANNELS = [
  'web', // the composer, tray followers (browser, iOS, CLI, extension side panel), biscotti
  'cron', // crontask
  'webhook',
  'fswatch',
  'sprinkle',
  'navigate',
  'cherry',
  'workflow',
  'bash',
  'upgrade',
  'session-reload',
  'preview',
  'discovery',
  'jshd',
  'sudo-request',
  'browser.websocket',
  'delegation',
  'scoop-notify',
  'scoop-idle',
  'scoop-wait',
  'scoop-error',
] as const;

/** The gate `createKernelHost` installs: the flag for this realm's float. */
function flagBackedGate(): () => boolean {
  return () => isSevenRequired(getFeatureFlagFloat());
}

function setFlag(float: FeatureFlagFloat, value: 'on' | 'off' | undefined): void {
  initFeatureFlags(float, value === undefined ? {} : { 'seven-required': value });
}

describe('Orchestrator seven-required gate', () => {
  let orch: Orchestrator;
  let cbs: ReturnType<typeof callbacks>;

  beforeEach(async () => {
    await initDB();
    await clearAllMessages();
    cbs = callbacks();
    orch = new Orchestrator(container, cbs);
  });

  afterEach(() => {
    initFeatureFlags('standalone', {});
  });

  describe('closed', () => {
    beforeEach(() => {
      setFlag('standalone', 'on');
      orch.setSevenRequiredGate(flagBackedGate());
    });

    it.each(TURN_CHANNELS)(
      'refuses a %s turn with the typed error and saves nothing',
      async (channel) => {
        const refused = orch.handleMessage(message(channel));
        await expect(refused).rejects.toBeInstanceOf(SevenRequiredError);
        await expect(refused).rejects.toMatchObject({
          code: SEVEN_REQUIRED_REJECT_CODE,
          message: SEVEN_REQUIRED_MESSAGE,
        });
        expect(await getMessagesForScoop(cone.jid)).toEqual([]);
        // An external lick would normally surface as a chat chip at once.
        expect(cbs.onIncomingMessage).not.toHaveBeenCalled();
      }
    );

    it('refuses a prompt sent straight to a unit (scheduled tasks, `agent`)', async () => {
      await expect(
        orch.sendPrompt(cone.jid, 'run it', 'scheduler', 'Scheduled Task')
      ).rejects.toMatchObject({
        code: SEVEN_REQUIRED_REJECT_CODE,
      });
    });

    it('refuses feed_scoop before it records a delegation', async () => {
      await expect(orch.delegateToScoop(cone.jid, 'go', 'sliccy')).rejects.toBeInstanceOf(
        SevenRequiredError
      );
      expect(await getMessagesForScoop(cone.jid)).toEqual([]);
    });

    it.each([
      ['crontask', { type: 'cron', cronName: 'nightly', body: {} }],
      ['webhook', { type: 'webhook', webhookName: 'gh', webhookId: 'w1', body: { ok: 1 } }],
      ['fswatch lick', { type: 'fswatch', fswatchName: 'src', body: { path: '/workspace/a' } }],
    ] as const)('refuses a %s routed through the lick pipeline', async (_label, partial) => {
      const warn = vi.fn();
      defaultLickEventHandler(
        { ...partial, timestamp: new Date().toISOString() } as unknown as LickEvent,
        {
          // The routing reads the roster; the turn goes to the real orchestrator.
          orchestrator: {
            getScoops: () => [cone],
            handleMessage: (msg: ChannelMessage) => orch.handleMessage(msg),
          } as never,
          lickManager: {} as never,
          log: { info: vi.fn(), warn, debug: vi.fn() },
        }
      );
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith(
          'Lick message routing failed',
          expect.objectContaining({ error: expect.stringContaining('SLICC 6 no longer') })
        )
      );
      expect(await getMessagesForScoop(cone.jid)).toEqual([]);
    });

    it('follows a central refresh: the gate opens without a reload', async () => {
      await expect(orch.handleMessage(message('web'))).rejects.toBeInstanceOf(SevenRequiredError);
      setFlag('standalone', 'off');
      await orch.handleMessage(message('web'));
      expect(await getMessagesForScoop(cone.jid)).toHaveLength(1);
    });
  });

  describe('open', () => {
    it.each([
      ['the flag is off', 'standalone', 'off'],
      ['cloud-core hosted leader, flag on', 'hosted-leader', 'on'],
      ['Cherry embed, flag on', 'cherry', 'on'],
    ] as const)('takes turns as before when %s', async (_label, float, value) => {
      setFlag(float, value);
      orch.setSevenRequiredGate(flagBackedGate());
      expect(() => orch.assertTurnsAllowed()).not.toThrow();
      for (const channel of ['web', 'cron', 'webhook', 'cherry'] as const) {
        await orch.handleMessage(message(channel));
      }
      const saved = (await getMessagesForScoop(cone.jid)).map((m) => m.channel);
      expect(saved.sort()).toEqual(['cherry', 'cron', 'web', 'webhook']);
    });

    it('follows the bundled default when the worker sends nothing (off while dark)', async () => {
      setFlag('standalone', undefined);
      orch.setSevenRequiredGate(flagBackedGate());
      const bundledOn =
        listFlags().find((flag) => flag.id === 'seven-required')?.defaultValue === 'on';
      const outcome = await orch.handleMessage(message('web')).then(
        () => 'taken',
        (err: unknown) => (err instanceof SevenRequiredError ? 'refused' : String(err))
      );
      expect(outcome).toBe(bundledOn ? 'refused' : 'taken');
    });

    it('never refuses without an installed gate (a bare orchestrator)', async () => {
      setFlag('standalone', 'on');
      await orch.handleMessage(message('web'));
      expect(await getMessagesForScoop(cone.jid)).toHaveLength(1);
    });
  });
});

describe('Orchestrator seven-required gate and reload recovery', () => {
  let orch: Orchestrator | undefined;
  let windowWasShimmed = false;

  beforeAll(() => {
    if (typeof (globalThis as { window?: unknown }).window === 'undefined') {
      (globalThis as { window?: unknown }).window = globalThis;
      windowWasShimmed = true;
    }
  });

  afterAll(() => {
    if (windowWasShimmed) delete (globalThis as { window?: unknown }).window;
  });

  beforeEach(async () => {
    await initDB();
    for (const jid of Object.keys(await getAllScoops())) await deleteScoop(jid);
  });

  afterEach(async () => {
    await orch?.shutdown();
    orch = undefined;
    await new TurnJournal().clear(cone.jid);
  });

  it('resumes nothing and keeps the journal for a boot with the gate open', async () => {
    await saveScoop(cone);
    const previous = new TurnJournal();
    previous.begin(cone.jid, cone.folder);
    await previous.flush();

    orch = new Orchestrator(container, callbacks());
    orch.setSevenRequiredGate(() => true);
    await orch.init();

    const emitLick = vi.fn();
    expect(await orch.recoverInterruptedWork(emitLick)).toEqual([]);
    expect(emitLick).not.toHaveBeenCalled();
    expect((await new TurnJournal().readAll()).map((t) => t.jid)).toEqual([cone.jid]);
  });
});
