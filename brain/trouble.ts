import type { JournalEvent } from './journal';

// What went wrong in the agent's own working, as notes in its journal.
//
// A body says what it does in lines on its standard error: `[memory] formed a memory`, `[tool]
// bash`. Among them are the ones that say something failed: the database could not be used, the
// store could not be written, a turn failed. Those lines went to the log of whatever started the
// body and nowhere else, so an owner at the terminal saw an agent that still answered and nothing
// of what it was working around. A line that says something failed is now also a note, and the
// owner's terminal shows that there are such, and each in full (keeper/tui/talk.ts).

/** Something failed in the body's own working: `{ where, text }`, the part that said so and what it said. */
export const TROUBLE_KIND = 'body.trouble.v1';
/** The same trouble said again within this long is not set down again: a thing that fails every few seconds is one trouble. */
export const SAME_MS = 10 * 60_000;
/** The most of one line that is kept. */
const TEXT_CHARS = 4000;

/** The parts whose lines never say a failure of the agent's working: what it is doing, and waits that are meant. */
const NOT_TROUBLE = new Set(['tool', 'thinking', 'interrupted', 'retry', 'glance', 'teneral']);
/** The parts whose every line is one. */
const ALWAYS = new Set(['turn failed', 'giving up']);
const SAYS_FAILED = /\b(failed|could not|cannot be|can not be|not seeded|not imported|not gone over|was dropped)\b/i;

/**
 * A trouble that was a state and is over: `{ where, was }`, the part that said it and how the
 * text of what is over begins. A day is how long a trouble is shown, and a state that ended an
 * hour after it began would be shown for the twenty-three after: an owner reads "the database
 * failed" of a database that has long run again. What happened and is not a state (a process
 * that was killed, a turn that failed) is over by nothing, and is shown its day.
 */
export const OVER_KIND = 'body.trouble.over.v1';
/** The lines that say a state is over, and the troubles each ends. */
const ENDS: { where: string | null; says: RegExp; was: string[] }[] = [
  // The database is asked again, by this body or the next: nothing is read through the journal any more. Only the lines
  // that say it answers: that its process was started says nothing yet of whether the store in it could be opened.
  {
    where: 'memory', says: /^the database (answers\b|runs again, and is asked\b)/,
    was: ['the database failed, the journal is read through', 'the database is gone, the journal is read through', 'the database could not be used, the journal is read through'],
  },
  // A service that could not be reached is reached again, whichever it is: the line is said under the same name the trouble was.
  { where: null, says: /^connected again\b/, was: ['the service could not be reached'] },
];

/** What a line the body says ends, when it says that something is well again. */
export function overOf(line: string): { where: string; was: string }[] {
  const m = /^\[([a-z][a-z ]{0,30})\]\s*([\s\S]+)$/.exec(line.trim());
  if (m === null) return [];
  return ENDS.filter((end) => (end.where === null ? !NOT_TROUBLE.has(m[1]!) : end.where === m[1]) && end.says.test(m[2]!.trim())).flatMap((end) => end.was.map((was) => ({ where: m[1]!, was })));
}

/** What a line the body says comes to as a trouble, or null when it only tells what the body is doing. */
export function troubleOf(line: string): { where: string; text: string } | null {
  const m = /^\[([a-z][a-z ]{0,30})\]\s*([\s\S]+)$/.exec(line.trim());
  if (m === null) return null;
  const [where, text] = [m[1]!, m[2]!.trim()];
  if (NOT_TROUBLE.has(where) || text === '') return null;
  return ALWAYS.has(where) || SAYS_FAILED.test(text) ? { where, text: text.slice(0, TEXT_CHARS) } : null;
}

/**
 * Says a line as a body always did, and sets it down when it says something failed. Returns the
 * function to say lines with; `note` writes the note, and a failure to write it is not a trouble
 * of its own. `over` writes the note of a state that has ended (`OVER_KIND`).
 */
export function teller(
  note: (data: { where: string; text: string }) => void, out: (line: string) => void = (line) => console.error(line), now: () => number = Date.now,
  over: (data: { where: string; was: string }) => void = () => {},
): (line: string) => void {
  const said = new Map<string, number>();
  return (line) => {
    out(line);
    for (const ended of overOf(line)) {
      // Said again after it, the same trouble is a new one, and is set down at once.
      for (const key of [...said.keys()]) if (key.startsWith(`${ended.where}\n${ended.was}`)) said.delete(key);
      try { over(ended); } catch { /* the journal could not be written: the line was still said */ }
    }
    const trouble = troubleOf(line);
    if (trouble === null) return;
    const key = `${trouble.where}\n${trouble.text.slice(0, 200)}`;
    const at = now();
    if (at - (said.get(key) ?? -Infinity) < SAME_MS) return;
    said.set(key, at);
    try { note(trouble); } catch { /* the journal could not be written: the line was still said */ }
  };
}

/**
 * Whether a state that is said to be over was a trouble at all, by the journal's own notes: one
 * that began, in this body or one before it, and was not said to be over since. A body says at
 * every start that its database answers, and that ends something only when something was wrong.
 */
export function open(events: JournalEvent[], ended: { where: string; was: string }): boolean {
  return troubles(events, Number.NEGATIVE_INFINITY).some((t) => t.where === ended.where && t.text.startsWith(ended.was));
}

/**
 * What writes the notes of states that are over, for a body: only of those that were open. The
 * notes are read where the body reads its past, which it has only once its database is open, and
 * the first line that ends anything is said while that is still being opened: what is said to be
 * over until then is held, and settled when `from` gives the way to read the notes.
 */
export function ender(write: (data: { where: string; was: string }) => void): { over: (data: { where: string; was: string }) => void; from: (read: () => JournalEvent[]) => void } {
  let notes: (() => JournalEvent[]) | null = null;
  const held: { where: string; was: string }[] = [];
  const over = (data: { where: string; was: string }): void => {
    if (notes === null) { held.push(data); return; }
    if (open(notes(), data)) write(data);
  };
  return { over, from(read) { notes = read; for (const data of held.splice(0)) over(data); } };
}

/** One trouble as the owner is shown it: what failed, how often since `since`, and when first and last. */
export interface Trouble { where: string; text: string; times: number; first: string; last: string }

/** The troubles journaled since `since` that are not over, the same one once with how often it was said, the latest first. */
export function troubles(events: JournalEvent[], since: number): Trouble[] {
  const by = new Map<string, Trouble>();
  for (const e of events) {
    if (e.type === 'note' && e.kind === OVER_KIND && typeof e.data === 'object' && e.data !== null) {
      const d = e.data as { where?: unknown; was?: unknown };
      if (typeof d.where !== 'string' || typeof d.was !== 'string' || d.was === '') continue;
      // What was said before this is over; said after it, it is a trouble again.
      for (const [key, held] of [...by]) if (held.where === d.where && held.text.startsWith(d.was)) by.delete(key);
      continue;
    }
    if (e.type !== 'note' || e.kind !== TROUBLE_KIND || typeof e.data !== 'object' || e.data === null || Date.parse(e.ts) < since) continue;
    const d = e.data as { where?: unknown; text?: unknown };
    if (typeof d.where !== 'string' || typeof d.text !== 'string') continue;
    const key = `${d.where}\n${d.text.slice(0, 200)}`;
    const held = by.get(key);
    if (held === undefined) by.set(key, { where: d.where, text: d.text, times: 1, first: e.ts, last: e.ts });
    else { held.times += 1; held.last = e.ts; held.text = d.text; }
  }
  return [...by.values()].sort((a, b) => b.last.localeCompare(a.last));
}
