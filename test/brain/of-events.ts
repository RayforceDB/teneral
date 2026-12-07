import { DAY_MS, initiativeOf, reflectionDueOf, type Initiative } from '../../brain/agenda';
import { idleTicks, ownStart, ownStep } from '../../brain/idle';
import type { JournalEvent } from '../../brain/journal';
import { known } from '../../brain/known';

// What a body asks of its past, made here from events a test holds: as a journal read through gives it.

/** The tokens the agent's own time took in the day before `now`. */
export function ownSpend(events: JournalEvent[], now: number): number {
  const state = ownStart();
  let spent = 0;
  for (const e of events) {
    const tokens = ownStep(state, e);
    if (tokens > 0 && Date.parse(e.ts) >= now - DAY_MS) spent += tokens;
  }
  return spent;
}

/** Whether it is time to look ahead. */
export function reflectionDue(events: JournalEvent[], now = Date.now()): boolean {
  return reflectionDueOf(events, known(events), (last) => idleTicks(events.filter((e) => e.ts > last)), now);
}

export function initiative(events: JournalEvent[]): Initiative {
  return initiativeOf(known(events), events.filter((e) => e.type === 'generation.rolledback'), idleTicks(events));
}
