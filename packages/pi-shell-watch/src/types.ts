/** Run a bounded POSIX-shell command and fire whenever it exits. */
export interface CommandWatchSpec {
  mode: 'command';
  command: string;
  timeoutMs: number;
  note?: string;
  wake: boolean;
}

export type WatchStatus = 'armed' | 'fired' | 'stopped';

/** Public snapshot with no handle to the child process. */
export interface WatchRecordPublic {
  id: number;
  spec: CommandWatchSpec;
  startedAt: number;
  status: WatchStatus;
}

/** Final result, emitted once by the manager, including on explicit stops. */
export interface WatchOutcome {
  kind: 'fired' | 'timeout' | 'killed' | 'error';
  exitCode: number | null;
  signal?: NodeJS.Signals;
  durationMs: number;
  stdout: string;
  stderr: string;
}
