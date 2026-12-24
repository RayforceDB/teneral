import type { JournalEvent } from '../brain/journal';
import type { Past } from '../brain/past';
import { readsState } from '../brain/states-table';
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

/**
 * What a kit tells of the agent's own work (body/kit-core.ts, `about`) is gathered in the same way. One individual that
 * led a hub was told of 654 such events in a day, each at once and by itself, where what was said to it was gathered
 * already: they came a few seconds apart and made most of its 782 wakes. Gathered for `GATHER_MS` they would have made
 * some 190 fewer, for a wait of about a minute and a half. What the kit says to the agent itself waits for nothing,
 * and takes with it what was gathered.
 *
 * An event is a note from the moment it comes: `{ source, about, text }`, waiting until a note names it as told. That note and the
 * stimuli are one write (`recordStimulus`), so a process killed at any point loses none and tells none twice. Each event stays a
 * stimulus of its own, since a kit knows what it told by how the text begins; written together they are one wake.
 */
export const GATHERING_KIND = 'kit.gathering.v1';
/** The gathered events that were told: `{ of }`, the ids of their notes. */
export const GATHERED_KIND = 'kit.gathered.v1';
const GATHERING = 'gathering';
const dataOf = (e: JournalEvent): Record<string, unknown> | null => {
  const d = e.type === 'note' ? e.data : null;
  return typeof d === 'object' && d !== null && !Array.isArray(d) ? d as Record<string, unknown> : null;
};
readsState(GATHERING_KIND, GATHERING, (e) => { const d = dataOf(e); return typeof d?.source === 'string' && typeof d.text === 'string' ? { key: e.id, state: 'waiting' } : null; });
readsState(GATHERED_KIND, GATHERING, (e) => { const of = dataOf(e)?.of; return Array.isArray(of) ? of.filter((id): id is string => typeof id === 'string').map((key) => ({ key, state: 'told' })) : null; });

export interface Waiting { id: string; at: number; source: string; text: string }

/** What kits told that waits to be told on, oldest first; of one source when it is named. */
export function waitingEvents(past: Pick<Past, 'states'>, source?: string): Waiting[] {
  return past.states(GATHERING, { state: 'waiting' }).map(({ event }) => {
    const d = dataOf(event)!;
    return { id: event.id, at: Date.parse(event.ts), source: d.source as string, text: d.text as string };
  }).filter((one) => source === undefined || one.source === source);
}

/** Of what waits, that of the source whose first event has waited `GATHER_MS`, as one stimulus, or null. */
export function dueEvents(waiting: Waiting[], now: number): Stimulus | null {
  const first = waiting.find((one) => now - one.at >= GATHER_MS);
  if (first === undefined) return null;
  const own = waiting.filter((one) => one.source === first.source), last = own.pop()!;
  return { source: last.source, text: last.text, gathered: { before: own.map(({ source, text }) => ({ source, text })), of: [...own, last].map((one) => one.id) } };
}

/** `s`, told now, with what waited before it. */
export function withWaiting(s: Stimulus, waiting: { id: string; source: string; text: string }[]): Stimulus {
  return waiting.length === 0 ? s : { ...s, gathered: { before: waiting.map(({ source, text }) => ({ source, text })), of: waiting.map((one) => one.id) } };
}

/**
 * What the agent is woken for of its own work (an ending, work come due), with all that waits to be told: it wakes
 * anyway, and what is left waiting would be a wake of its own right after. Told only when it was due and nothing of the
 * agent's own was, an event waited behind every such wake: on the first day one individual's waited 440 seconds, not 120.
 */
export function alongWith(own: Stimulus | null, waiting: Waiting[]): Stimulus | null {
  return own === null ? null : withWaiting(own, waiting);
}
