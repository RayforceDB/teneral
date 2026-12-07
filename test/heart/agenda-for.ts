import { offered, reportAsk } from '../../brain/agenda';
import { idleTicks } from '../../brain/idle';
import type { JournalEvent } from '../../brain/journal';
import { known } from '../../brain/known';
import { standing } from '../../brain/owned';

/** The agenda a body would have its past make, made here from the events of a journal read through. */
export function agendaFor(events: JournalEvent[], now = Date.now()): string {
  const current = standing(events), held = known(current);
  return offered(held, now, idleTicks(current), reportAsk(current, now));
}
