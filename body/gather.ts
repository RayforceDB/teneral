import type { Stimulus } from './sensors';

/**
 * How long the endings of the agent's own work (its background jobs, its subagents) are gathered before it is
 * woken for them, while more of that work is still running. Each wake is a turn of four or five requests, each of
 * which sends the whole conversation again; told one by one, endings that come close together cost a turn each.
 * Measured on an individual's journal for 2026-12-08: 187 such wakes in a day, 111 of them within two minutes of the
 * one before, half of everything it read that day.
 */
export const GATHER_MS = 2 * 60_000;

/**
 * Whether what has ended is told now: at once when nothing more of the agent's own work runs, otherwise once the
 * first ending has waited `GATHER_MS`. `firstSeen` is when an ending was first seen and not yet told.
 */
export function gathered(firstSeen: number, now: number, stillRunning: boolean): boolean {
  return !stillRunning || now - firstSeen >= GATHER_MS;
}

/** Several things to be told as one wake: one message, each part as it would have been told alone. */
export function together(parts: (Stimulus | null)[]): Stimulus | null {
  const told = parts.filter((p): p is Stimulus => p !== null);
  if (told.length <= 1) return told[0] ?? null;
  return { source: 'work', text: told.map((p) => p.text).join('\n\n') };
}
