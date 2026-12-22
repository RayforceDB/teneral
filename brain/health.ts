import { PASSED_TICKS, idleTicks } from './agenda';
import { episodes } from './episodes';
import { QUESTIONS_MIN, RESULT_KIND, lastResult, rate, type Result } from './exam';
import type { JournalEvent } from './journal';
import type { Past } from './past';
import { agenda, known, type Known } from './known';
import { countsOf, type MemoryCounts } from './memory-table';

export { countsOf };
import { remembered } from './remembered';

// How the agent's memory stands, as one word with its reasons. A memory fails quietly: episodes
// pile up unremembered, a model that will not answer in form leaves stretches with no memory at
// all, promises go past their day, a change to recall finds less than it did. None of that stops
// the agent from answering, so none of it is noticed unless something looks. This looks, from the
// journal alone, and says the same thing to the owner (in their terminal's status line and on
// `/memory`) and to the agent (in every request, while anything is wrong).
//
// The thresholds are judgements, and are here to be changed by whoever finds them wrong.

/** `well`: nothing to do. `behind`: it works, and something has fallen back. `failing`: part of it does not do what it is for. */
export type State = 'well' | 'behind' | 'failing';

/** This many episodes waiting to be remembered, the oldest for this long, is behind; the larger pair is failing. */
const WAITING_BEHIND = { count: 3, hours: 6 };
const WAITING_FAILING = { count: 10, hours: 48 };
/** No memory could be formed of this share of the stretches, and of at least this many: the model does not answer in form. */
const QUARANTINED = { count: 3, share: 0.2 };
/** This share of the wider memories, of at least this many, were made without a model, as lists of titles. */
const MECHANICAL = { count: 2, share: 0.5 };
/** The memories tell less than this share of what the agent's own questions ask: what mattered did not get into them. */
const TOLD_LOW = 0.5;
/** Twelve idle ticks (four times PASSED_TICKS) mean the agenda is stuck. Read lazily: health and agenda import each other indirectly. */
const stuckTicks = (): number => PASSED_TICKS * 4;

export interface Health {
  state: State;
  /** What is wrong, each in a clause that reads after "because". Empty when well. */
  reasons: string[];
  remembered: number;
  waiting: number;
  /** The end of the oldest episode still waiting, or null. */
  oldest: string | null;
  quarantined: number;
  /** Intentions whose day has passed. */
  overdue: number;
  /** What the last exam came to, or null when none was sat. */
  exam: (Result & { at: string }) | null;
}

/** A length of time in the coarse words a status needs: it should not change with every minute. */
function since(hours: number): string {
  return hours >= 48 ? `${Math.floor(hours / 24)} days` : hours >= 24 ? 'a day' : `${Math.floor(hours)} hours`;
}

/** How the memory stands in `events`, as of `now`. The same journal and the same moment always give the same answer. */
export function health(events: JournalEvent[], now: number, of: Known = known(events)): Health {
  const all = remembered(events);
  return healthOf({ ...countsOf(episodes(events, all.spans), all), known: of, exam: lastResult(events), idle: idleTicks(events) }, now);
}

/** What the health of the memory is read from. A journal held whole gives it in `health`; the tables of the database give the same (brain/frame.ts). */
export interface HealthParts extends MemoryCounts {
  known: Known;
  exam: ReturnType<typeof lastResult>;
  /** `idleTicks` of the conversation. */
  idle: number;
}

/** How the memory stands as of `now`, asked of the past. */
export function healthFrom(past: Pick<Past, 'counts' | 'notes' | 'stands'>, now: number, of: Known): Health {
  return healthOf({ ...past.counts(), known: of, exam: lastResult(past.notes([RESULT_KIND])), idle: past.stands().idle }, now);
}

export function healthOf(parts: HealthParts, now: number): Health {
  const { oldest } = parts;
  const hours = oldest === null ? 0 : Math.max(0, (now - Date.parse(oldest)) / 3_600_000);
  const today = new Date(now).toISOString().slice(0, 10);
  const overdue = parts.known.intentions.filter((i) => i.due !== undefined && i.due < today).length;
  const exam = parts.exam;
  const formed = parts.remembered + parts.quarantined;
  const mechanical = parts.mechanical;

  const failing: string[] = [];
  const behind: string[] = [];
  if (parts.waiting >= WAITING_FAILING.count && hours >= WAITING_FAILING.hours) failing.push(`${parts.waiting} episodes wait to be remembered, the oldest for ${since(hours)}`);
  else if (parts.waiting >= WAITING_BEHIND.count && hours >= WAITING_BEHIND.hours) behind.push(`${parts.waiting} episodes wait to be remembered, the oldest for ${since(hours)}`);
  if (parts.quarantined >= QUARANTINED.count && parts.quarantined / formed > QUARANTINED.share) failing.push(`of ${parts.quarantined} stretches in ${formed} no memory could be formed`);
  if (mechanical >= MECHANICAL.count && mechanical / parts.merges > MECHANICAL.share) failing.push(`${mechanical} of ${parts.merges} wider memories are only lists of titles`);
  if (exam !== null && exam.recall.questions >= QUESTIONS_MIN && rate(exam.recall) < rate(exam.plain)) failing.push('recall finds less than looking for the words as they stand');
  if (exam !== null && exam.written && rate(exam.told) < TOLD_LOW) behind.push(`the memories tell ${Math.round(rate(exam.told) * 100)}% of what the exam asks`);
  const idle = parts.idle;
  // Keep the documented threshold and all open commitments. Current readiness
  // (as in offered) is not evidence that a task was ready throughout the streak.
  const listed = agenda(parts.known, today);
  const open = listed.length;
  if (idle >= stuckTicks() && open > 0) {
    const ready = listed.filter(i => !i.work || (i.work.status === 'queued' && i.work.resumeAt <= now)).length;
    behind.push(`agenda: ${idle} idle ticks, ${open} open, ${ready || 'none'} ready now`);
  }
  if (overdue > 0) behind.push(`${overdue} ${overdue === 1 ? 'thing' : 'things'} meant to be done ${overdue === 1 ? 'is' : 'are'} past the day`);

  return {
    state: failing.length > 0 ? 'failing' : behind.length > 0 ? 'behind' : 'well',
    reasons: [...failing, ...behind],
    remembered: parts.remembered, waiting: parts.waiting, oldest, quarantined: parts.quarantined, overdue, exam,
  };
}

/** What the agent is told of its memory in a request, while anything is wrong; null while it is well. */
export function healthNote(h: Health, mark: string): string | null {
  if (h.state === 'well') return null;
  return `${mark} Your memory is ${h.state}: ${h.reasons.join('; ')}.`;
}

/** What `healthNote` says in a text that holds it, without its numbers, which move by the hour; empty where it says nothing. */
export const healthSaid = (text: string): string => (/^\S+ Your memory is .*$/m.exec(text)?.[0] ?? '').replace(/\d+/g, '');

/**
 * The memory in a few characters, for a status line: its state, and the two numbers of the last
 * exam. `event` is the share of the questions for which `recall` found the very event that
 * answers; `episode` is the share for which a memory of the stretch that holds it was found, so
 * that the answer is one `open` away. The second is said only of questions the agent wrote: of
 * questions made from the journal it means nothing. Empty while nothing has been remembered yet
 * and nothing is wrong: there is nothing to say of a memory that has not begun.
 */
export function healthBadge(h: Health): string {
  if (h.state === 'well' && h.remembered + h.quarantined === 0) return '';
  const share = (score: Result['recall']): string => `${Math.round(rate(score) * 100)}%`;
  const exam = h.exam === null ? '' : ` · event ${share(h.exam.recall)}${h.exam.written && h.exam.told.questions > 0 ? ` · episode ${share(h.exam.told)}` : ''}`;
  return `memory ${h.state}${exam}`;
}
