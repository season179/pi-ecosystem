import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'vitest';
import type { CommandWatchSpec, WatchOutcome, WatchRecordPublic } from '../src/types.js';
import { WatchManager } from '../src/watches.js';

const managers: WatchManager[] = [];
const pidFiles: string[] = [];

type OutcomeEvent = { record: WatchRecordPublic; outcome: WatchOutcome };

function commandSpec(overrides: Partial<CommandWatchSpec> = {}): CommandWatchSpec {
  return {
    mode: 'command',
    command: 'exit 0',
    timeoutMs: 2_000,
    wake: true,
    ...overrides,
  };
}

function createHarness(options: { maxWatches?: number; killGraceMs?: number } = {}) {
  const events: OutcomeEvent[] = [];
  const waiters: Array<(event: OutcomeEvent) => void> = [];
  const manager = new WatchManager({
    maxWatches: options.maxWatches ?? 8,
    killGraceMs: options.killGraceMs ?? 100,
    onOutcome: (record, outcome) => {
      const event = { record, outcome };
      events.push(event);
      waiters.shift()?.(event);
    },
  });
  managers.push(manager);
  return {
    manager,
    events,
    nextOutcome: () => new Promise<OutcomeEvent>((resolve) => waiters.push(resolve)),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function pidFile(): string {
  const file = join(
    tmpdir(),
    `pi-shell-watch-descendant-${process.pid}-${Date.now()}-${pidFiles.length}.pid`,
  );
  pidFiles.push(file);
  return file;
}

function readPid(file: string): number {
  assert.ok(existsSync(file), 'descendant pid file was not written');
  return Number(readFileSync(file, 'utf8'));
}

/**
 * Shell snippet: a TERM-honoring foreground parent waiting on a same-group worker that ignores
 * TERM and has redirected its output, so it holds no pipe. The worker writes its pid after
 * installing the trap.
 */
function sameGroupTermIgnorer(file: string): string {
  return `sh -c 'trap "" TERM; echo $$ >"$0"; exec sleep 30' '${file}' >/dev/null 2>&1 & wait`;
}

/** Shell snippet: wait until the worker has written its pid, so it has already installed its trap. */
function untilWritten(file: string): string {
  return `while [ ! -e '${file}' ]; do sleep 0.01; done`;
}

/**
 * Shell snippet: the command exits 4 while a same-group worker that ignores TERM still holds its
 * stdout/stderr. Once `gate` exists the worker redirects its output to /dev/null and keeps
 * running, so the pipes close long before the worker dies.
 */
function heldOutputWorkerDroppingPipes(file: string, gate: string): string {
  return (
    `sh -c 'trap "" TERM; echo $$ >"$0"; while [ ! -e "$1" ]; do sleep 0.02; done; ` +
    `exec sleep 30 >/dev/null 2>&1' '${file}' '${gate}' & ` +
    `${untilWritten(file)}; echo parent-output; exit 4`
  );
}

/** Shell snippet: the command exits 0 after starting a TERM-ignoring same-group worker that never held our pipes. */
function redirectedWorker(file: string): string {
  return (
    `sh -c 'trap "" TERM; echo $$ >"$0"; exec sleep 30' '${file}' >/dev/null 2>&1 & ` +
    `${untilWritten(file)}; exit 0`
  );
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await sleep(10);
}

afterEach(async () => {
  while (managers.length > 0) await managers.pop()?.shutdown();
  // Only descendants this file started on purpose, by the pid they reported.
  while (pidFiles.length > 0) {
    const file = pidFiles.pop() as string;
    if (existsSync(file)) {
      try {
        process.kill(Number(readFileSync(file, 'utf8')), 'SIGKILL');
      } catch {
        // Already gone.
      }
      rmSync(file, { force: true });
    }
    rmSync(`${file}.gate`, { force: true });
  }
});

describe('WatchManager', () => {
  for (const cause of ['stop', 'timeout'] as const) {
    it.skipIf(process.platform === 'win32')(
      `${cause} kills a TERM-ignoring same-group worker after its parent honored SIGTERM`,
      async () => {
        const file = pidFile();
        const harness = createHarness({ killGraceMs: 200 });
        const completed = harness.nextOutcome();
        const started = harness.manager.start(
          commandSpec({
            command: sameGroupTermIgnorer(file),
            timeoutMs: cause === 'timeout' ? 300 : 10_000,
          }),
        );
        await waitFor(() => existsSync(file));
        const worker = readPid(file);
        assert.ok(isAlive(worker));

        if (cause === 'stop') {
          const stopped = await harness.manager.stop(started.id);
          assert.deepEqual(
            stopped.map((record) => record.id),
            [started.id],
          );
        }
        const event = await completed;

        // The parent itself died from SIGTERM, so the pipes closed before the group was dead.
        assert.equal(event.outcome.signal, 'SIGTERM');
        assert.equal(event.outcome.kind, cause === 'stop' ? 'killed' : 'timeout');
        assert.equal(event.record.status, cause === 'stop' ? 'stopped' : 'fired');
        await waitFor(() => !isAlive(worker), cause === 'timeout' ? 4_000 : 2_000);
        assert.ok(!isAlive(worker), 'same-group worker should be SIGKILLed after the grace');
      },
    );
  }

  for (const cause of ['stop', 'shutdown', 'timeout', 'natural'] as const) {
    it.skipIf(process.platform === 'win32')(
      `${cause} after exit still kills a held-output worker that drops the pipes before the grace`,
      async () => {
        const file = pidFile();
        const gate = `${file}.gate`;
        const harness = createHarness({ killGraceMs: 500 });
        const completed = harness.nextOutcome();
        const started = harness.manager.start(
          commandSpec({
            command: heldOutputWorkerDroppingPipes(file, gate),
            timeoutMs: cause === 'timeout' ? 250 : 10_000,
          }),
        );
        await waitFor(() => existsSync(file));
        const worker = readPid(file);
        // The command has exited; its worker still holds the pipes, so nothing has settled.
        await sleep(cause === 'timeout' ? 300 : 20);
        assert.equal(harness.events.length, 0);
        assert.ok(isAlive(worker));

        let pending: Promise<unknown> = Promise.resolve();
        if (cause === 'stop') pending = harness.manager.stop(started.id);
        if (cause === 'shutdown') pending = harness.manager.shutdown();
        const expectedStatus = cause === 'stop' || cause === 'shutdown' ? 'stopped' : 'armed';
        assert.equal(harness.manager.get(started.id)?.status, expectedStatus);

        writeFileSync(gate, '');
        const event = await completed;
        await pending;

        assert.equal(event.outcome.kind, 'fired');
        assert.equal(event.outcome.exitCode, 4);
        assert.match(event.outcome.stdout, /parent-output/u);
        assert.equal(event.record.status, expectedStatus === 'armed' ? 'fired' : 'stopped');
        await waitFor(() => !isAlive(worker));
        assert.ok(!isAlive(worker), 'held-output worker should be SIGKILLed after the grace');
        // Settled by the grace timer's SIGKILL, not by the pipes closing.
        assert.ok(event.outcome.durationMs >= 500, `settled after ${event.outcome.durationMs}ms`);
      },
    );
  }

  it.skipIf(process.platform === 'win32')(
    'terminates a redirected TERM-ignoring same-group worker when the command completes',
    async () => {
      const file = pidFile();
      const harness = createHarness({ killGraceMs: 300 });
      const completed = harness.nextOutcome();
      harness.manager.start(commandSpec({ command: redirectedWorker(file), timeoutMs: 10_000 }));
      const event = await completed;

      assert.equal(event.outcome.kind, 'fired');
      assert.equal(event.outcome.exitCode, 0);
      assert.equal(event.record.status, 'fired');
      const worker = readPid(file);
      await waitFor(() => !isAlive(worker));
      assert.ok(!isAlive(worker), 'same-group worker should be SIGKILLed after the grace');
      assert.ok(event.outcome.durationMs >= 300, `settled after ${event.outcome.durationMs}ms`);
      assert.ok(event.outcome.durationMs < 3_000, `took ${event.outcome.durationMs}ms`);
    },
  );
});
