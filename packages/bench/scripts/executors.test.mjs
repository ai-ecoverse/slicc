import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  assertCliSupports,
  callLabel,
  connectionLost,
  createLeader,
  DEFAULT_CALL_TIMEOUT_MS,
  KILL_GRACE_MS,
  runProcess,
  unreachable,
} from './executors.mjs';

describe('assertCliSupports', () => {
  it('passes a CLI whose help lists every option the runner uses', () => {
    const run = vi.fn(() => ({ stdout: 'slicc <join-url> prompt [--allsettled <dur>] "<text>"' }));
    expect(() => assertCliSupports('/tmp/new-slicc', ['--allsettled'], run)).not.toThrow();
    // Checked once per binary.
    assertCliSupports('/tmp/new-slicc', ['--allsettled'], run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('/tmp/new-slicc', ['--help'], expect.any(Object));
  });

  it('requires the passive wait verb for a recovered run', () => {
    const old = vi.fn(() => ({ stdout: 'slicc <join-url> prompt [--allsettled <dur>] "<text>"' }));
    expect(() => assertCliSupports('/tmp/no-wait-slicc', undefined, old)).toThrow(
      /wait --allsettled/
    );
    const current = vi.fn(() => ({
      stdout: 'prompt [--allsettled <dur>] wait --allsettled <duration> <join-url> abort',
    }));
    expect(() => assertCliSupports('/tmp/wait-slicc', undefined, current)).not.toThrow();
    expect(() =>
      assertCliSupports('/tmp/no-abort-slicc', undefined, () => ({
        stdout: 'prompt [--allsettled <dur>] wait --allsettled <duration>',
      }))
    ).toThrow(/abort/);
  });

  it('refuses an older CLI, which would send the option as the prompt text', () => {
    const run = vi.fn(() => ({ stdout: 'slicc <join-url> prompt "<text>"' }));
    expect(() => assertCliSupports('/tmp/old-slicc', ['--allsettled'], run)).toThrow(
      /\/tmp\/old-slicc does not support --allsettled; build the CLI from this checkout/
    );
  });

  it('refuses a CLI that cannot be run', () => {
    const run = vi.fn(() => ({ error: new Error('ENOENT'), stdout: '', stderr: '' }));
    expect(() => assertCliSupports('/tmp/missing-slicc', ['--allsettled'], run)).toThrow(
      /does not support/
    );
  });
});

describe('createLeader', () => {
  it('puts the join URL before every verb, wraps exec, and bounds every call', async () => {
    const run = vi.fn(async () => ({ stdout: 'ok', stderr: '', status: 0, timedOut: false }));
    const leader = createLeader({ url: 'https://x/join/t', cli: '/bin/slicc', run });
    expect(await leader.exec('ls /', { stdin: 'in', timeoutMs: 5 })).toMatchObject({
      stdout: 'ok',
      status: 0,
      leaderDown: false,
    });
    expect(run).toHaveBeenLastCalledWith('/bin/slicc', ['https://x/join/t', 'exec', 'ls /'], {
      stdin: 'in',
      timeoutMs: 5,
    });
    await leader.cli(['prompt', '-'], { stdin: 'task', interrupt: true, timeoutMs: 900_000 });
    expect(run).toHaveBeenLastCalledWith('/bin/slicc', ['https://x/join/t', 'prompt', '-'], {
      stdin: 'task',
      interrupt: true,
      timeoutMs: 900_000,
    });
    await leader.cli(['model', 'claude-sonnet-5']);
    expect(run).toHaveBeenLastCalledWith(
      '/bin/slicc',
      ['https://x/join/t', 'model', 'claude-sonnet-5'],
      { timeoutMs: DEFAULT_CALL_TIMEOUT_MS }
    );
    expect(leader.url).toBe('https://x/join/t');
    leader.setUrl('https://x/join/u');
    await leader.exec('true');
    expect(run.mock.lastCall[1][0]).toBe('https://x/join/u');
    expect(() => leader.setUrl('')).toThrow(/join URL/);
  });

  it('retries dial failures with debug output, logs every call, and flags a dead leader', async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: '', stderr: 'tray connect timed out', status: 1 })
      .mockResolvedValueOnce({ stdout: 'fine', stderr: '', status: 0 });
    const onCall = vi.fn();
    const leader = createLeader({ url: 'https://x', run, retryDelayMs: 0, onCall });
    expect((await leader.cli(['new-session', '--erase'])).stdout).toBe('fine');
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][2].env).toBeUndefined();
    expect(run.mock.calls[1][2].env).toEqual({ SLICC_DEBUG: '1' });
    expect(onCall).toHaveBeenLastCalledWith(
      expect.objectContaining({
        call: 'new-session --erase',
        status: 0,
        attempts: 2,
        leaderDown: false,
        timedOut: false,
      })
    );
    expect(onCall.mock.lastCall[0].diagnostics).toBeUndefined();

    const failing = vi.fn(async () => ({ stdout: '', stderr: 'no model matches', status: 1 }));
    const log = vi.fn();
    const r = await createLeader({
      url: 'https://x',
      run: failing,
      retryDelayMs: 0,
      onCall: log,
    }).cli(['model', 'x']);
    expect(r).toMatchObject({ status: 1, leaderDown: false });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(log.mock.lastCall[0]).toMatchObject({ call: 'model x', stderr: 'no model matches' });

    const alwaysDown = vi.fn(async (_cli, _args, opts) => ({
      stdout: '',
      stderr: opts.env?.SLICC_DEBUG ? 'debug: ice failed\nsignaling failed' : 'signaling failed',
      status: 1,
    }));
    const down = vi.fn();
    const dead = await createLeader({
      url: 'https://x',
      run: alwaysDown,
      retryDelayMs: 0,
      onCall: down,
    }).exec('rm -rf /tmp/x');
    expect(dead).toMatchObject({ status: 1, leaderDown: true });
    expect(alwaysDown).toHaveBeenCalledTimes(3);
    expect(down.mock.lastCall[0]).toMatchObject({ call: 'exec rm', attempts: 3, leaderDown: true });
    expect(down.mock.lastCall[0].diagnostics).toEqual([
      'debug: ice failed\nsignaling failed',
      'debug: ice failed\nsignaling failed',
    ]);
  });

  it('treats a leader that never opened a terminal as down, and retries', async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce({
        stdout: '',
        stderr: 'slicc exec: terminal-open timed out after 10000ms',
        status: 1,
      })
      .mockResolvedValueOnce({ stdout: 'ran', stderr: '', status: 0 });
    const leader = createLeader({ url: 'https://x', run, retryDelayMs: 0 });
    expect(await leader.exec('rm -rf /tmp/x')).toMatchObject({ stdout: 'ran', leaderDown: false });
    expect(run.mock.calls[1][2].env).toEqual({ SLICC_DEBUG: '1' });
    expect(unreachable(1, 'terminal-open timed out after 10000ms')).toBe(true);
    expect(unreachable(0, 'terminal-open timed out')).toBe(false);
    expect(unreachable(1, 'no model matches')).toBe(false);
  });

  it('marks a call whose connection closed as leader-down, without repeating it', async () => {
    const run = vi.fn(async () => ({
      stdout: '',
      stderr: 'slicc new-session: io: read/write on closed pipe\n',
      status: 1,
    }));
    const onCall = vi.fn();
    const leader = createLeader({ url: 'https://x', run, retryDelayMs: 0, onCall });
    expect(await leader.cli(['new-session', '--erase'])).toMatchObject({
      status: 1,
      leaderDown: true,
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(onCall.mock.lastCall[0]).toMatchObject({ attempts: 1, leaderDown: true });
    expect(onCall.mock.lastCall[0]).not.toHaveProperty('connectionLost');
    const closed = createLeader({
      url: 'https://x',
      run: async () => ({ stdout: '', stderr: 'slicc exec: connection closed\n', status: 1 }),
      retryDelayMs: 0,
    });
    expect(await closed.exec('base64 /p')).toMatchObject({
      leaderDown: true,
      connectionLost: true,
    });
    const dial = createLeader({
      url: 'https://x',
      run: async () => ({ stdout: '', stderr: 'signaling failed', status: 1 }),
      retryDelayMs: 0,
    });
    expect(await dial.exec('ls')).not.toHaveProperty('connectionLost');
    expect(connectionLost(1, 'slicc model: the leader sent no model list within 20s')).toBe(true);
    expect(connectionLost(0, 'read/write on closed pipe')).toBe(false);
    expect(connectionLost(1, 'no model matches')).toBe(false);
  });

  it('names calls without their arguments', () => {
    expect(callLabel(['exec', '  base64 /tmp/secret.png'])).toBe('exec base64');
    expect(callLabel(['exec'])).toBe('exec ');
    expect(callLabel(['model', 'claude-sonnet-5'])).toBe('model claude-sonnet-5');
  });

  it('needs a join URL', () => {
    expect(() => createLeader({ url: '' })).toThrow(/join URL/);
  });
});

function fakeCli(script) {
  const dir = mkdtempSync(join(tmpdir(), 'bench-cli-'));
  const cli = join(dir, 'fake-slicc');
  writeFileSync(cli, `#!/bin/sh\n${script}\n`);
  chmodSync(cli, 0o755);
  return cli;
}

/**
 * Bound on a test that spawns a fake CLI. Each spawn waits on a shell starting, and on a loaded
 * release runner one such test ran past vitest's 5s default (#4489). Below KILL_GRACE_MS, so a
 * CLI that ignores its stop still fails here instead of waiting for the SIGKILL.
 */
const SPAWN_TEST_TIMEOUT_MS = 15_000;

/** A CLI that traps SIGINT, then marks itself ready, then runs until stopped. */
function readyCli() {
  const cli = fakeCli(`trap 'exit 130' INT\n: > "$0.ready"\nwhile true; do sleep 0.05; done`);
  return { cli, ready: `${cli}.ready` };
}

describe('runProcess', () => {
  it('leaves the CLI long enough to hear whether the leader stopped the turn', () => {
    // slicc prompt waits up to 12s (SLICC_ABORT_CONFIRM) before it gives up.
    expect(KILL_GRACE_MS).toBeGreaterThanOrEqual(15_000);
  });

  it('survives a CLI that exits without reading its stdin', async () => {
    const cli = fakeCli('echo early; exit 1');
    const r = await runProcess(cli, [], { stdin: 'x'.repeat(4 * 1024 * 1024) });
    expect(r).toMatchObject({ stdout: 'early\n', status: 1 });
  });

  it('passes extra environment to the CLI', async () => {
    const cli = fakeCli('echo "debug=$SLICC_DEBUG tui=$SLICC_NO_TUI"');
    expect((await runProcess(cli, [], { env: { SLICC_DEBUG: '1' } })).stdout).toBe(
      'debug=1 tui=1\n'
    );
  });

  it('passes stdin and reports stdout, stderr and the exit status', async () => {
    const cli = fakeCli('cat\necho "args:$1:$2" >&2\nexit 3');
    expect(await runProcess(cli, ['https://x', 'exec'], { stdin: 'hello' })).toEqual({
      stdout: 'hello',
      stderr: 'args:https://x:exec\n',
      status: 3,
      timedOut: false,
    });
  });

  it('interrupts a prompt at the timeout so the CLI can send the leader an abort', async () => {
    const cli = fakeCli("trap 'echo aborted; exit 130' INT\nwhile true; do sleep 0.05; done");
    const r = await runProcess(cli, [], { timeoutMs: 200, interrupt: true });
    // 130 either way: the trap's own exit, or death by SIGINT before the trap was set. SIGTERM
    // would be 143. The trap's output is not asserted, because that races the shell's startup.
    expect(r).toMatchObject({ status: 130, timedOut: true });
  });

  it(
    'stops the CLI when its signal aborts during the call',
    async () => {
      const { cli, ready } = readyCli();
      const ac = new AbortController();
      const running = runProcess(cli, [], { interrupt: true, signal: ac.signal });
      // Abort once the CLI has trapped SIGINT, not after a fixed delay that races its startup,
      // and leave 5s of the bound for the stop. Abort even when the wait fails, so no looping CLI
      // is left behind.
      try {
        await vi.waitFor(
          () => {
            if (!existsSync(ready)) throw new Error('the fake CLI has not started');
          },
          { timeout: SPAWN_TEST_TIMEOUT_MS - 5_000, interval: 10 }
        );
      } finally {
        ac.abort();
      }
      // 130 is the trap's exit: SIGINT, which lets `slicc prompt` send the leader an abort.
      expect(await running).toMatchObject({ status: 130, timedOut: false, aborted: true });
    },
    SPAWN_TEST_TIMEOUT_MS
  );

  it(
    'stops the CLI when its signal aborted before the call',
    async () => {
      const pre = new AbortController();
      pre.abort();
      expect(await runProcess(readyCli().cli, [], { signal: pre.signal })).toMatchObject({
        aborted: true,
      });
    },
    SPAWN_TEST_TIMEOUT_MS
  );

  it(
    'leaves the call alone when its signal aborts after it finished',
    async () => {
      const done = new AbortController();
      expect(await runProcess(fakeCli('echo ok'), [], { signal: done.signal })).toEqual({
        stdout: 'ok\n',
        stderr: '',
        status: 0,
        timedOut: false,
      });
      done.abort();
    },
    SPAWN_TEST_TIMEOUT_MS
  );

  it('terminates other verbs at the timeout, even when a child holds the pipes', async () => {
    const cli = fakeCli('sleep 5');
    const r = await runProcess(cli, [], { timeoutMs: 100 });
    expect(r.timedOut).toBe(true);
    expect(r.status).not.toBe(0);
  });
});
