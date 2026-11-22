import type { DeliveryReason } from './policy.js';
import type { WatchOutcome, WatchRecordPublic } from './types.js';

export interface WatchCardDelivery {
  reason: DeliveryReason;
  wakesUsedAfter: number;
  wakeBudget: number;
  countsAsWake: boolean;
}

const MAX_TAIL_LINES = 20;
const MAX_NOTE_CHARS = 40;
const MAX_COMMAND_CHARS = 60;

/** Compact duration: `41s`, `3m41s`, `1h02m`. */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m${String(seconds).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${String(minutes % 60).padStart(2, '0')}m`;
}

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/** Normalize and bound a command before showing it in tool or UI text. */
export function summarizeCommand(command: string): string {
  return truncate(command.trim().replace(/\s+/gu, ' '), MAX_COMMAND_CHARS);
}

/**
 * Multi-line wake card for a watch outcome. Line 1 adapts to
 * outcome.kind; the note and tail sections are omitted when absent.
 */
export function formatWatchCard(
  record: WatchRecordPublic,
  outcome: WatchOutcome,
  tail?: string,
  delivery?: WatchCardDelivery,
): string {
  const header = `watch #${record.id} command`;
  const duration = formatDuration(outcome.durationMs);
  const lines: string[] = [];
  switch (outcome.kind) {
    case 'fired':
      lines.push(`${header} completed (exit ${outcome.exitCode ?? '?'}) after ${duration}`);
      break;
    case 'timeout':
      lines.push(`${header} timed out after ${duration}`);
      break;
    case 'error': {
      lines.push(`${header} failed (exit ${outcome.exitCode ?? '?'}) after ${duration}`);
      const stderrLines = outcome.stderr
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .slice(0, 2);
      for (const line of stderrLines) lines.push(`  ${line}`);
      break;
    }
    case 'killed':
      lines.push(`${header} stopped after ${duration}`);
      break;
  }
  lines.push(`command: ${summarizeCommand(record.spec.command)}`);
  if (record.spec.note) lines.push(`note: ${record.spec.note}`);
  if (delivery?.reason === 'budget-exhausted') {
    lines.push(
      `wake budget exhausted (${delivery.wakesUsedAfter}/${delivery.wakeBudget}) — this and further wake-enabled watches will not wake an idle session until interactive or RPC input`,
    );
  } else if (delivery?.countsAsWake && delivery.wakesUsedAfter === delivery.wakeBudget) {
    lines.push(
      `wake budget: final attempted idle wake (${delivery.wakesUsedAfter}/${delivery.wakeBudget})`,
    );
  }
  if (tail) {
    const tailLines = tail.replace(/\n+$/, '').split('\n').slice(-MAX_TAIL_LINES);
    lines.push('last lines:');
    for (const line of tailLines) lines.push(`  ${line}`);
  }
  return lines.join('\n');
}

/** One compact row for the `shell_watches` tool. */
export function formatWatchLine(record: WatchRecordPublic, nowMs: number): string {
  const elapsed = record.status === 'armed' ? formatDuration(nowMs - record.startedAt) : '-';
  let line = `#${record.id} ${record.status}  command "${summarizeCommand(record.spec.command)}"  ${elapsed}`;
  if (!record.spec.wake) line += ' [no wake]';
  if (record.spec.note) line += `  — ${truncate(record.spec.note, MAX_NOTE_CHARS)}`;
  return line;
}
