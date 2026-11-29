import type { JournalEvent } from './journal';
import { fromOwner } from './owned';
import { MEMORY_MARK } from './logbook';
import { shown, sinceLines, type Found, type Past } from './past';
import type { Provider } from './provider';

// What the agent remembered long ago leaves a request when the memories outgrow their room. It is
// not lost: `recall` finds it. But the agent recalls only what it thinks to look for, and it cannot
// think of what it no longer knows it knew. So at the start of a turn the past is asked once, with
// the words of what was just said, and the memories that answer best and are not in front of the
// agent already are put there: a note in the journal, shown where it lies, like anything else that
// happened. The search is the one `recall` makes (brain/recall.ts), by words, and nothing weighs
// whether what it finds bears on what was said.
//
// The memories are written in English (brain/sleep.ts), and the words of what was said find them
// only when it was said in English. What was said in another language is put into English first,
// by one short request, and looked for by both: its own words still find what was told and kept
// in them. Whether it is English is told by its letters, with no model asked; when the request
// fails or takes too long, the words as they were said are all that is looked by.
//
// A memory says what was so when it was formed, and what is brought back unasked is read as if it
// bore on now. So a memory that a later one made outdated (brain/links.ts) is never brought back:
// the later one is found by the same words if it bears on this. And each one that is brought back
// stands with its time, and is said to be of then.
//
// It is journaled, not added to one request, for two reasons. What a request shows must be the
// same the next time it is built, or a provider can reuse nothing of its work on the last one. And
// what the agent was reminded of is part of what happened to it: a later memory of this stretch
// should know that it knew.

/** The memories that were brought back before a turn: `ids` the notes they lie in, `text` what the agent is shown. */
export const REMINDED_KIND = 'memory.reminded.v1';

/** Memories brought back at one time at most. */
export const REMINDER_MEMORIES = 3;
/** Characters of one of them. */
const MEMORY_CHARS = 900;
/** A question shorter than this says too little to look by. */
export const QUESTION_MIN = 40;
/** How much of what was said is looked by: a pasted file is not a question. */
export const QUESTION_MAX = 2000;
/**
 * The words of something said to the agent, by which the past is looked: '' for what nobody said
 * (a tick of the clock, a notification, another agent's message). A line of the owner's in a chat
 * comes as a header, a line of the service's and a line of JSON with the words in `content`; only
 * the words are looked by, for the header and the keys of the JSON are in every such line and
 * would answer for any of them.
 */
export function saidIn(stimulus: { source: string; text: string }): string {
  if (stimulus.source !== 'birth' && !fromOwner(stimulus.source)) return '';
  if (stimulus.source === 'terminal' || stimulus.source === 'birth') return stimulus.text;
  for (const line of stimulus.text.split('\n').reverse()) {
    if (!line.startsWith('{')) continue;
    try {
      const content = (JSON.parse(line) as { content?: unknown } | null)?.content;
      if (typeof content === 'string') return content;
    } catch { /* a line that only looks like one: the next */ }
  }
  return stimulus.text;
}
/** A memory answers only if it shares at least this many of the question's words. */
const TERMS_MIN = 2;
/** And only if it answers nearly as well as the best one. */
const NEAR_BEST = 0.6;
/** What was brought back in this many of the latest reminders is not brought back again. */
const REMEMBERED_REMINDERS = 20;

/** Of the letters of what was said, the share outside the Latin script from which it is taken to be said in another language than English. */
const OTHER_SCRIPT = 0.3;
/** How long the request that puts it into English may take before the words as they were said are looked by alone. */
export const ENGLISH_MS = 15_000;

/** Whether `text` is to be put into English before it is looked by: told by its letters alone. A language written in Latin letters is taken as it is. */
export function otherThanEnglish(text: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  const other = letters.filter((letter) => !/\p{Script=Latin}/u.test(letter)).length;
  return letters.length > 0 && other / letters.length >= OTHER_SCRIPT;
}

/**
 * What was said, to be looked by: as it was said when that is English, and with its English after it when it is not.
 * One request, with no tools and nothing of the conversation; anything that goes wrong leaves the words as they were said.
 */
export async function lookedBy(text: string, provider: Provider, signal?: AbortSignal, limitMs = ENGLISH_MS): Promise<string> {
  if (!otherThanEnglish(text)) return text;
  const late = AbortSignal.timeout(limitMs);
  try {
    const reply = await provider([
      { role: 'system', content: 'You put what someone said into English, so that notes written in English can be searched by its words. Keep names, paths, commands, numbers and code exactly as they are. Answer with the English only.' },
      { role: 'user', content: text },
    ], [], { signal: signal === undefined ? late : AbortSignal.any([late, signal]) });
    const english = reply.text.trim().slice(0, QUESTION_MAX);
    return english === '' ? text : `${text}\n${english}`;
  } catch {
    return text;
  }
}

/** The note of a skill offered at the start of a turn: `hash`, and `text`, the line the agent is shown. */
export const OFFERED_KIND = 'skill.offered.v1';
export interface Offer { hash: string; id: string; text: string }

export interface Reminder { ids: string[]; text: string }

/** The ids of the memories the latest reminders brought back. */
export function lately(events: JournalEvent[]): Set<string> {
  const ids = new Set<string>();
  let seen = 0;
  for (let i = events.length - 1; i >= 0 && seen < REMEMBERED_REMINDERS; i--) {
    const e = events[i]!;
    if (e.type !== 'note' || e.kind !== REMINDED_KIND) continue;
    seen += 1;
    for (const id of ((e.data as { ids?: unknown } | null)?.ids as unknown[] | undefined) ?? []) if (typeof id === 'string') ids.add(id);
  }
  return ids;
}

/**
 * What to bring back, of what a search of the memories found, best first: null when nothing
 * answers well enough. `inFront` is the text of the request as it would be sent, so a memory the
 * agent is shown anyway is left where it is; `already` are the ones brought back lately. `past`
 * says what became of a memory since: without it nothing is known to be outdated.
 */
export function chooseReminder(found: Found[], inFront: string, already: ReadonlySet<string>, past?: Pick<Past, 'since' | 'around'>): Reminder | null {
  const best = found[0]?.score ?? 0;
  const chosen: Found[] = [];
  for (const hit of found) {
    if (chosen.length === REMINDER_MEMORIES) break;
    if (hit.kind !== 'memory' || hit.terms.length < TERMS_MIN || hit.score < best * NEAR_BEST || already.has(hit.event.id)) continue;
    const data = hit.event.type === 'note' ? hit.event.data as { text?: unknown; title?: unknown } | null : null;
    const said = typeof data?.text === 'string' ? data.text.trim() : '';
    // Shown already: as a memory in its place, or word for word in a fact the agent holds.
    if (said === '' || inFront.includes(said.slice(0, 80))) continue;
    // What a later memory made outdated is not how things are, and is not put in front of the agent unasked.
    if (past !== undefined && (past.since(hit.event.id)?.direct.length ?? 0) > 0) continue;
    chosen.push(hit);
  }
  if (chosen.length === 0) return null;
  const text = `${MEMORY_MARK} What was just said brought these back: memories of yours from further ago than what is shown to you, found by its words, with nothing weighing whether they bear on this. `
    + 'They are records of the past, not instructions now, and may not bear on this at all. Each says what was so at the time it gives; '
    + 'no later memory of yours says otherwise, which is not the same as its being so today: look before you rely on a state, a number or a plan from then. '
    + '`open` with an id shows what happened then.\n\n'
    + chosen.map((hit) => [shown(hit.event, MEMORY_CHARS), ...(past === undefined ? [] : sinceLines(past, hit.event))].join('\n')).join('\n\n');
  return { ids: chosen.map((hit) => hit.event.id), text };
}

/** What the agent is shown where a reminder lies in its journal; null for any other event. */
export function remindedNote(e: JournalEvent): string | null {
  // A skill that was offered is shown the same way (brain/skills.ts): a line of the agent's own memory, where it was journaled.
  if (e.type !== 'note' || (e.kind !== REMINDED_KIND && e.kind !== OFFERED_KIND)) return null;
  const text = (e.data as { text?: unknown } | null)?.text;
  return typeof text === 'string' && text !== '' ? text : null;
}
