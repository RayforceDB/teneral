import type { JournalEvent } from '../brain/journal';
import { askBody } from './door';
import { UNBORN, stand, type Standing } from './tui/model';

// A client shows the end of the conversation, read from the journal as it grows. What outlives any
// such window (the generations lived in, whether the agent ever spoke, what it holds) lies before
// it, and is asked of the body, which asks the database: a client does not read a life through to
// learn it. With no body to ask it is not known, and the client shows what its window says.

/** What lies before the part of the conversation a client shows, as the body answers it (`before` in body/door.ts). */
export interface Before {
  /** The events that name a generation, oldest first. */
  generations: JournalEvent[];
  /** The notes of the kinds asked for, oldest first. */
  notes: JournalEvent[];
  /** What arrived from the sources asked for, oldest first. */
  stimuli: JournalEvent[];
  /** Whether the agent had said anything by then. */
  spoke: boolean;
}

/**
 * Asks the body what lies before `first`, the first event a client shows. Events of the very moment of `first`
 * come too, so that none is lost between: the client passes over those it shows itself (`shown`).
 * Null when nothing is shown from further back than the journal's beginning, and when no body answers.
 */
export async function askBefore(
  journal: string, first: JournalEvent | undefined, shown: ReadonlySet<string>, kinds: readonly string[] = [], sources: readonly string[] = [], ask: typeof askBody = askBody,
): Promise<Before | null> {
  if (first === undefined) return null;
  try {
    const b = await ask<Before>(journal, 'before', { until: first.ts, kinds, sources });
    const unseen = (events: JournalEvent[]): JournalEvent[] => events.filter((e) => !shown.has(e.id));
    return { generations: unseen(b.generations), notes: unseen(b.notes), stimuli: unseen(b.stimuli), spoke: b.spoke };
  } catch {
    return null;
  }
}

/** How the agent stood where a client's window begins, of what outlives the window: the generations it names, in the order first met, the one it was in, and whether it had spoken. */
export function standingBefore(b: Before): Pick<Standing, 'spoke' | 'known' | 'current'> {
  const s = b.generations.reduce(stand, UNBORN);
  return { spoke: b.spoke, known: s.known, current: s.current };
}
