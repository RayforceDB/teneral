import type { JournalEvent } from './journal';
import type { Lesson } from './lessons';

// How the agent works, in numbers it can act on: which of its tools it calls and which it never
// does, and what has come of its lessons. The agent is shown this when it looks ahead
// (brain/agenda.ts), beside what has come of its ideas.
//
// A part of the agent can fail without anything going wrong: a tool that is never called fails
// nobody, and a lesson that is never proposed is missed by nobody. For weeks an agent held a tool
// for lessons and no lesson, and a tool for scripts it was never told of, and that was found only
// by someone counting from outside. What is counted here is what that someone counted, and the
// one who can do most about it is the agent: the descriptions of its tools and the words of its
// prompt are its own body.

/** The days looked back over. */
export const WORKING_DAYS = 30;
/** Fewer calls than this in those days say nothing about any one tool. */
const CALLS_MIN = 200;
/** The most tools named as never called. */
const NAMED = 12;

export interface Working {
  /** How often each tool was called in the days looked back over. */
  calls: { name: string; n: number }[];
  /** The tools the agent has. */
  tools: string[];
  /** The lessons that stand. */
  lessons: Lesson[];
  /** How much it did itself and how much it gave to workers, in the days of `WORKERS_DAYS`: counted where the journal's notes of workers could be asked. */
  workers?: Workers;
}

/** The days looked back over for what was given to workers: a week, since how an agent divides its work changes faster than which tools it holds. */
export const WORKERS_DAYS = 7;
/** Fewer calls of its own than this in those days say nothing of how it divides its work. */
const OWN_MIN = 300;
/** Calls of its own for each worker started beyond which the agent is asked what it did alone. */
const CALLS_A_WORKER = 300;
/** The kind of the notes of workers (body/subagents.ts): the same word, kept here so that what thinks does not read what acts. */
export const WORKER_NOTE = 'body.subagent.v1';

export interface Workers {
  /** Tool calls the agent made itself. */
  calls: number;
  /** Workers it started: all of them, those that only read, and those of another kind than its own. */
  started: number;
  readers: number;
  other: number;
}

/** The workers started since a time, from the notes of them: each is counted once, by its name, however often it was started again. */
export function workersOf(notes: JournalEvent[], since: number, calls: number): Workers {
  const seen = new Map<string, { reader: boolean; other: boolean }>();
  for (const e of notes) {
    if (e.type !== 'note' || e.kind !== WORKER_NOTE || Date.parse(e.ts) < since) continue;
    const d = e.data as { name?: unknown; state?: unknown; reader?: unknown; who?: unknown } | null;
    if (typeof d !== 'object' || d === null || typeof d.name !== 'string' || d.state !== 'running') continue;
    seen.set(d.name, { reader: d.reader === true, other: typeof d.who === 'string' });
  }
  const all = [...seen.values()];
  return { calls, started: all.length, readers: all.filter((w) => w.reader).length, other: all.filter((w) => w.other).length };
}

/**
 * The note of a count, written when the agent is shown it: `{ days, total, never, kept, waiting }`,
 * `never` only where there were calls enough to judge by, the lessons only where there is a tool
 * for them. It is what the owner's status line reads: the keeper has no list of the agent's tools.
 */
export const WORKING_KIND = 'working.counted.v1';
export interface Counted { days: number; total: number; never?: string[]; kept?: number; waiting?: number; workers?: Workers }

export function countedOf(w: Working): Counted {
  const total = w.calls.reduce((sum, c) => sum + c.n, 0);
  const called = new Set(w.calls.filter((c) => c.n > 0).map((c) => c.name));
  const kept = w.lessons.filter((l) => l.accepted !== undefined).length;
  return {
    days: WORKING_DAYS, total,
    ...(total >= CALLS_MIN ? { never: w.tools.filter((name) => !called.has(name)).sort() } : {}),
    ...(w.tools.includes('lesson') ? { kept, waiting: w.lessons.length - kept } : {}),
    ...(w.workers === undefined ? {} : { workers: w.workers }),
  };
}

/** The last count in a few characters, for a status line: empty when nothing was counted yet or there is nothing to remark. */
export function workingBadge(events: JournalEvent[]): string {
  let last: Counted | null = null;
  for (let i = events.length - 1; i >= 0 && last === null; i--) {
    const e = events[i]!;
    if (e.type === 'note' && e.kind === WORKING_KIND && typeof e.data === 'object' && e.data !== null) last = e.data as Counted;
  }
  if (last === null) return '';
  const parts: string[] = [];
  if (Array.isArray(last.never) && last.never.length > 0) parts.push(`${last.never.length} ${last.never.length === 1 ? 'tool' : 'tools'} unused`);
  if (typeof last.kept === 'number' && typeof last.waiting === 'number') parts.push(last.kept + last.waiting === 0 ? 'no lessons' : `lessons ${last.kept} kept${last.waiting > 0 ? `, ${last.waiting} waiting` : ''}`);
  return parts.join(' · ');
}

/** The same in a few lines of words; empty when there is nothing worth saying. */
export function workingText(w: Working): string {
  const parts: string[] = [];
  const total = w.calls.reduce((sum, c) => sum + c.n, 0);
  if (total >= CALLS_MIN) {
    const called = new Set(w.calls.filter((c) => c.n > 0).map((c) => c.name));
    const never = w.tools.filter((name) => !called.has(name)).sort();
    if (never.length > 0) {
      parts.push(`in the last ${WORKING_DAYS} days you called your tools ${total} times and never called ${never.slice(0, NAMED).map((name) => `\`${name}\``).join(', ')}${never.length > NAMED ? ` and ${never.length - NAMED} more` : ''}`);
    }
  }
  const kept = w.lessons.filter((l) => l.accepted !== undefined).length;
  const waiting = w.lessons.length - kept;
  if (w.tools.includes('lesson')) parts.push(w.lessons.length === 0 ? 'you hold no lesson' : `of your lessons ${kept} ${kept === 1 ? 'is' : 'are'} kept and ${waiting} ${waiting === 1 ? 'waits' : 'wait'} to be`);
  const said = parts.join('; ');
  const alone = aloneText(w);
  return alone === '' ? said : said === '' ? alone : `${said}. ${alone[0]!.toUpperCase()}${alone.slice(1)}`;
}

/**
 * What the agent did itself against what it gave to workers, with a decision asked where it did
 * nearly all of it alone; empty where it has no tool for workers, did too little to judge by, or
 * gave enough away. A count alone is passed over: an agent shown for weeks that it never called a
 * tool did nothing about it, so what is asked for here is two decisions, each to be recorded.
 */
export function aloneText(w: Working): string {
  const k = w.workers;
  if (k === undefined || !w.tools.includes('subagent') || k.calls < OWN_MIN || k.started * CALLS_A_WORKER >= k.calls) return '';
  const kinds = [k.readers > 0 ? `${k.readers} only to read` : '', k.other > 0 ? `${k.other} of another kind` : ''].filter((part) => part !== '').join(', ');
  return `in the last ${WORKERS_DAYS} days you made ${k.calls} tool calls yourself and started ${k.started === 0 ? 'no worker' : `${k.started} ${k.started === 1 ? 'worker' : 'workers'}${kinds === '' ? '' : ` (${kinds})`}`}. `
    + 'Look back over those days for two things. Parts you did one after another that did not depend on each other: they could have gone side by side. '
    + 'And judgements that stood on your word alone: a change offered that nobody else reviewed, a measurement reported or a setting recommended that nobody else read, a question researched by the one who already had an answer in mind. '
    + 'For each of the two, name the last case and decide what a worker takes next time; record the decision as a lesson or a commitment, or say why working alone was right there';
}
