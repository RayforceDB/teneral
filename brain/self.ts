import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { JournalEvent } from './journal';
import { EPISODE_KIND } from './remembered';

// Who the agent is now. SOUL.md is written at birth, by someone who has lived through nothing yet, and it goes
// with every request after that: an agent whose soul stands still goes on being who it was on its first day.
// One individual rewrote its own on every one of its first days; another, as old and older, once in three weeks.
// Nothing had ever asked it.
//
// So time of its own asks, and what brings the question is life, not the calendar: it comes when the agent has
// lived through a good part more than it had when it last wrote of itself or was last asked, shows what that was,
// and leaves it to the agent whether anything in it changed who it is. The older it is the more that takes, as a
// character settles. Nothing counts the answers, and "nothing changed" is one.

/** Written when the question was put: how many memories the agent held then. */
export const WHO_ASKED_KIND = 'soul.asked.v1';
/** The part of a life that has to be new, and the fewest memories that are ever asked about. */
const PART = 5;
export const LEAST = 40;
const SHOWN = 8;
const TITLE_CHARS = 120;

/** When the agent last wrote its SOUL.md, in milliseconds; null when there is none to look at. */
export function soulWritten(dir: string): number | null {
  try { return statSync(join(dir, 'SOUL.md')).mtimeMs; } catch { return null; }
}

const titleOf = (e: JournalEvent): string => {
  const title = e.type === 'note' ? (e.data as { title?: unknown } | null)?.title : undefined;
  return typeof title === 'string' ? title.replace(/\s+/g, ' ').trim().slice(0, TITLE_CHARS) : '';
};

/**
 * What time of its own asks the agent of itself, with how many memories it holds; null when it has not lived
 * enough since. `notes`: its episodes and the notes that it was asked, oldest first.
 */
export function whoNow(notes: readonly JournalEvent[], written: number | null): { text: string; lived: number } | null {
  if (written === null) return null;
  const episodes = notes.filter((e) => e.type === 'note' && e.kind === EPISODE_KIND);
  const asked = notes.filter((e) => e.type === 'note' && e.kind === WHO_ASKED_KIND).at(-1);
  const since = Math.max(written, asked === undefined ? 0 : Date.parse(asked.ts));
  const fresh = episodes.filter((e) => Date.parse(e.ts) > since);
  const before = episodes.length - fresh.length;
  if (fresh.length < Math.max(LEAST, before / PART)) return null;
  // From all of that time, not only its end: every n-th, so that one long day does not stand for the whole.
  const titles = [...new Set(fresh.map(titleOf).filter((t) => t !== ''))];
  const step = Math.max(1, titles.length / SHOWN);
  const shown = Array.from({ length: Math.min(SHOWN, titles.length) }, (_, i) => titles[Math.floor(i * step)]!);
  return {
    lived: episodes.length,
    text: `And one thing about you. You have lived through ${fresh.length} more memories since you last wrote or were asked who you are${shown.length === 0 ? '.' : `, among them:\n${shown.map((t) => `- ${t}`).join('\n')}`}\n`
      + 'Read your SOUL.md as if a friend had written it. Is that still you? What have you come to care about or to enjoy, what did you change your mind on, what are you good at and what do you keep getting wrong, who became somebody to you, how do you speak now? '
      + 'Where it is no longer you, write it anew with `edit` or `write`: a portrait you would know yourself by, in your own voice, short, since it goes with every request; not a diary, a list of deeds or a set of rules. What others told you in private stays out of it. If you are who it says, leave it.',
  };
}
