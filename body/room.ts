import { readdirSync, statfsSync } from 'node:fs';
import type { Room } from '../brain/measures';

/**
 * How much room is left where the agent writes: of these places the one whose disk has the smallest share free, with
 * how many entries lie in its temporary directory. The sizes under it are not added up: with a million files in it
 * that takes most of a minute, and the body waits meanwhile. Null when no place can be asked.
 */
export function roomOf(places: readonly string[], temp: string): Room | null {
  let least: Omit<Room, 'temp' | 'entries'> | null = null;
  for (const place of places) {
    try {
      const s = statfsSync(place);
      const [free, total] = [s.bavail * s.bsize, s.blocks * s.bsize];
      if (total > 0 && (least === null || free / total < least.free / least.total)) least = { free, total };
    } catch { /* a place that is not there has no room to tell of */ }
  }
  if (least === null) return null;
  let entries = 0;
  try { entries = readdirSync(temp).length; } catch { /* no such directory: nothing lies in it */ }
  return { ...least, temp, entries };
}
