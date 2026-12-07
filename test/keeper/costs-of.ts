import { costStart, costStep, costsOf, type Cost } from '../../brain/costs-table';
import { health } from '../../brain/health';
import type { JournalEvent } from '../../brain/journal';
import { known } from '../../brain/known';
import { livedOf, livedStart, livedStep, type LivedRow } from '../../brain/lived-table';
import type { UsageAnswer } from '../../keeper/usage';

/** What a body answers `usage` with, made here from events held here: as a journal read through gives it. */
export function usageReport(events: JournalEvent[], now: number, generation: string | null): UsageAnswer {
  const state = costStart();
  const rows: Cost[] = [];
  for (const e of events) { const cost = costStep(state, e); if (cost !== null) rows.push(cost); }
  const held = known(events);
  return { ...costsOf(rows, now, generation), health: health(events, now, held), facts: held.facts.length, intentions: held.intentions.length };
}

/** The generations lived in, from events held here. */
export function livedIn(events: JournalEvent[]): LivedRow[] {
  const state = livedStart();
  for (const e of events) livedStep(state, e);
  return livedOf(state);
}
