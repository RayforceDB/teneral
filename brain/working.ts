import type { JournalEvent } from './journal';
import { QUIET_REPLY } from './quiet';
import { tokenCount } from './idle';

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
  /** Workers it started: all of them, and those of another kind than its own. */
  started: number;
  other: number;
}

/** The workers started since a time, from the notes of them: each is counted once, by its name, however often it was started again. */
export function workersOf(notes: JournalEvent[], since: number, calls: number): Workers {
  const seen = new Map<string, { other: boolean }>();
  for (const e of notes) {
    if (e.type !== 'note' || e.kind !== WORKER_NOTE || Date.parse(e.ts) < since) continue;
    const d = e.data as { name?: unknown; state?: unknown; who?: unknown } | null;
    if (typeof d !== 'object' || d === null || typeof d.name !== 'string' || d.state !== 'running') continue;
    seen.set(d.name, { other: typeof d.who === 'string' });
  }
  const all = [...seen.values()];
  return { calls, started: all.length, other: all.filter((w) => w.other).length };
}

/** How often the tools were called, and which of `tools` never were: null while there are too few calls to say anything of any one tool. */
export function neverCalled(calls: { name: string; n: number }[], tools: string[]): { total: number; never: string[] } | null {
  const total = calls.reduce((sum, c) => sum + c.n, 0);
  if (total < CALLS_MIN) return null;
  const called = new Set(calls.filter((c) => c.n > 0).map((c) => c.name));
  return { total, never: tools.filter((name) => !called.has(name)).sort() };
}

/** The kind of the note a count leaves when the agent is shown it: what each measure counted, by the measure's id (brain/measures.ts). */
export const WORKING_KIND = 'working.counted.v1';

/** The last count in a few characters, for a status line, from what the measures `tools` and `lessons` left in it: empty when nothing was counted yet or there is nothing to remark. */
export function workingBadge(events: JournalEvent[]): string {
  const last = events.findLast((e) => e.type === 'note' && e.kind === WORKING_KIND && typeof e.data === 'object' && e.data !== null);
  if (last === undefined) return '';
  const { tools, lessons } = (last as { data: { tools?: { never?: unknown }; lessons?: { kept?: unknown; waiting?: unknown } } }).data;
  const parts: string[] = [];
  if (Array.isArray(tools?.never) && tools.never.length > 0) parts.push(`${tools.never.length} ${tools.never.length === 1 ? 'tool' : 'tools'} unused`);
  if (typeof lessons?.kept === 'number' && typeof lessons.waiting === 'number') parts.push(lessons.kept + lessons.waiting === 0 ? 'no lessons' : `lessons ${lessons.kept} kept${lessons.waiting > 0 ? `, ${lessons.waiting} waiting` : ''}`);
  return parts.join(' · ');
}

/**
 * What the agent did itself against what it gave to workers, with a decision asked where it did
 * nearly all of it alone; empty where it has no tool for workers, did too little to judge by, or
 * gave enough away. A count alone is passed over: an agent shown for weeks that it never called a
 * tool did nothing about it, so what is asked for here is two decisions, each to be recorded.
 */
export function aloneText(k: Workers, tools: string[]): string {
  if (!tools.includes('subagent') || k.calls < OWN_MIN || k.started * CALLS_A_WORKER >= k.calls) return '';
  const kinds = k.other > 0 ? `${k.other} of another kind` : '';
  return `in the last ${WORKERS_DAYS} days you made ${k.calls} tool calls yourself and started ${k.started === 0 ? 'no worker' : `${k.started} ${k.started === 1 ? 'worker' : 'workers'}${kinds === '' ? '' : ` (${kinds})`}`}. `
    + 'Look back over those days for two things. Parts you did one after another that did not depend on each other: they could have gone side by side. '
    + 'And a change offered to the species that nobody else reviewed. '
    + 'For each of the two, name the last case and say what a worker would take next time, or why working alone was right there';
}

/** One kind of thing that woke the agent in the stretch looked at: how often, the tokens its turns read, and how many of those turns ended with an explicit quiet reply and no tool calls. */
export interface Woke { what: string; turns: number; input: number; quiet: number }

/** Fewer wakes than this in a day say nothing of what wakes the agent. */
const WAKES_MIN = 40;
/** A kind of wake is remarked on when at least this many of it came and this share ended in nothing. */
const QUIET_MIN = 8;
const QUIET_SHARE = 0.25;
/** And when one kind that is not the owner took this share of everything read. */
const HEAVY_SHARE = 0.4;

/** What a thing said to the agent is, by where it came from: the owner, the agent's own work by what of it came due, or the service it arrived by. */
export function wakeOf(source: string, text: string): string {
  if (source === 'terminal' || source.startsWith('owner')) return 'your owner';
  if (source === 'work') return text.startsWith('The background job') || / background jobs? you left running/.test(text.slice(0, 80)) ? 'a job of yours ending' : /subagent/.test(text.slice(0, 120)) ? 'a worker of yours ending' : 'your own work coming due';
  if (source === 'clock') {
    // Classify the offer in this tick, not the current agenda. Unfamiliar formats are unknown.
    if (/(?:^|\n)Otherwise this is time of your own\. Your agenda, in the order to take it(?: \([^\n]*\))?:\nI[a-zA-Z0-9]{1,8} /.test(text)) return 'the clock (ready items offered)';
    // A follow-up-only offer has something to check, but no ready agenda row.
    const followUp = /(?:^|\n)(?:The time you set to look again at what waits has come|These wait for something to arrive and have no time set to look again, and have stood so for a day or more):\nI[a-zA-Z0-9]{1,8} [^\n]*\nIt waits for: /.test(text);
    if (followUp && (text.endsWith(`If nothing has changed and nothing is to be recorded, answer exactly ${QUIET_REPLY}.`)
      || text.endsWith(`If nothing has changed, answer exactly ${QUIET_REPLY}.`))) return 'the clock (no ready agenda items)';
    if (/(?:^|\n)Nothing (?:else )?is on your agenda(?: that is ready now; what it holds waits for what it names, and you are woken when that arrives)?\. (?:Answer exactly |When that is done, answer exactly |(?:This|When that is done, this) is time of your own\.)/.test(text)) return 'the clock (no ready agenda items)';
    return 'the clock (readiness unknown)';
  }
  if (source === 'species') return 'the species';
  return source.startsWith('agent:') ? source.slice('agent:'.length, 40) : source.slice(0, 40);
}

/**
 * What woke the agent since a time, from that stretch of its journal: every thing said to it begins
 * a turn, and the replies up to the next one are that turn's. A turn is quiet when it called no
 * tool and its last word was to say nothing. Most first.
 */
export function wokeOf(events: JournalEvent[], since: number): Woke[] {
  const by = new Map<string, Woke>();
  let turn: Woke | null = null;
  let did = false, quietReply = false;
  const close = (): void => { if (turn !== null && !did && quietReply) turn.quiet += 1; };
  for (const e of events) {
    if (Date.parse(e.ts) < since) continue;
    if (e.type === 'stimulus') {
      close();
      const what = wakeOf(e.source, e.text);
      turn = by.get(what) ?? { what, turns: 0, input: 0, quiet: 0 };
      by.set(what, turn);
      turn.turns += 1;
      did = false; quietReply = false;
    } else if (e.type === 'tool.intent' && turn !== null) {
      did = true;
    } else if (e.type === 'assistant' && turn !== null) {
      turn.input += tokenCount(e.usage?.input);
      if ((e.toolCalls?.length ?? 0) > 0) did = true;
      const words = e.text.trim();
      quietReply = words === QUIET_REPLY;
    }
  }
  close();
  return [...by.values()].sort((a, b) => b.input - a.input || b.turns - a.turns);
}

/**
 * The same in words, with a decision asked for what stands out: a kind of wake that mostly ends in
 * nothing, and a kind other than the owner that took most of what was read. Empty when too little
 * woke it to judge by. A whole turn is read for every wake, so what wakes the agent is what it
 * spends, and nothing else showed it which of its wakes bought anything.
 */
export function wokeText(woke: Woke[]): string {
  const turns = woke.reduce((sum, w) => sum + w.turns, 0), input = woke.reduce((sum, w) => sum + w.input, 0);
  if (turns < WAKES_MIN || input === 0) return '';
  const share = (w: Woke): number => Math.round((100 * w.input) / input);
  const rows = woke.slice(0, 6).map((w) => `${w.what} ${w.turns} ${w.turns === 1 ? 'time' : 'times'} (${share(w)}% of the tokens)`).join(', ');
  const oftenQuiet = woke.filter((w) => w.turns >= QUIET_MIN && w.quiet / w.turns >= QUIET_SHARE && w.what !== 'your owner');
  const heavy = woke.filter((w) => w.what !== 'your owner' && w.input / input >= HEAVY_SHARE);
  const asked = [
    ...oftenQuiet.map((w) => `Of the ${w.turns} wakes by ${w.what}, ${w.quiet} ended with a quiet reply and no tool calls. Inspect what was offered before deciding whether to change those wakes; silence alone does not show they were wasted.`),
    ...heavy.map((w) => `${w.what[0]!.toUpperCase()}${w.what.slice(1)} took ${share(w)}% of everything you read: look at what one such wake costs at its first request and at what it did, and decide whether fewer and longer turns, or an ending that tells you its result, would have done the same work for less; record what you decide.`),
  ];
  return `in the last day you were woken ${turns} times: ${rows}${asked.length === 0 ? '' : `. ${asked.join(' ')}`}`;
}
