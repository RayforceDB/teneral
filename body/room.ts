import { opendirSync, statSync, statfsSync } from 'node:fs';
import { roomLow, type Room } from '../brain/measures';

/** How a place is asked for its room and its disk: the free and all bytes, and which disk it is. */
export type Asked = (place: string) => { free: number; total: number; disk: number };
const ofDisk: Asked = (place) => {
  const s = statfsSync(place);
  return { free: s.bavail * s.bsize, total: s.blocks * s.bsize, disk: statSync(place).dev };
};
/** The most entries of the temporary directory that are counted. */
export const ENTRIES_MOST = 100_000;

/** How many entries lie in a directory, up to `most`; 0 when it is not there. */
export function entriesIn(dir: string, most = ENTRIES_MOST): number {
  let n = 0;
  try {
    const open = opendirSync(dir);
    try { while (n < most && open.readSync() !== null) n += 1; } finally { open.closeSync(); }
  } catch { /* not there: nothing lies in it */ }
  return n;
}

/**
 * How much room is left where the agent writes. Each place is held to the rule by itself (`roomLow`): of those that run
 * out the one with the fewest bytes left is told, and when none does the one with the smallest share. The smallest
 * share alone would let a very large disk with plenty left hide a small one that is nearly full. With it come the
 * entries of the temporary directory, when that lies on the same disk. The sizes under it are not added up: with a
 * million files that takes most of a minute, and the body waits meanwhile. Null when no place can be asked.
 */
export function roomOf(places: readonly string[], temp: string, ask: Asked = ofDisk): Room | null {
  const at = places.flatMap((place) => {
    try { const s = ask(place); return s.total > 0 ? [{ place, ...s }] : []; } catch { return []; /* a place that is not there has no room to tell of */ }
  });
  const low = at.filter(roomLow).sort((a, b) => a.free - b.free);
  const told = low[0] ?? at.sort((a, b) => a.free / a.total - b.free / b.total)[0];
  if (told === undefined) return null;
  let same = false;
  try { same = ask(temp).disk === told.disk; } catch { /* no temporary directory */ }
  return { place: told.place, free: told.free, total: told.total, ...(same ? { temp, entries: entriesIn(temp) } : {}) };
}
