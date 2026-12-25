import { offered, reportAsk, shownSince, ticksRead } from '../../brain/agenda';
import type { JournalEvent } from '../../brain/journal';
import { known } from '../../brain/known';
import { standing } from '../../brain/owned';

/** The agenda a body would have its past make, made here from the events of a journal read through. */
export function agendaFor(events: JournalEvent[], now = Date.now()): string {
  const current = standing(events), held = known(current);
  return offered(held, now, shownSince(current.filter((e) => e.type === 'stimulus' && e.source === 'clock').slice(-ticksRead(held)), held), reportAsk(current, now));
}
