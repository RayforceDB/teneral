import type { JournalEvent } from './journal';
import { DAY_MS } from './journal';
import type { Lesson } from './lessons';
import { WITHDRAW_KIND } from './owned';
import { EPISODE_KIND, freshEpisode, remembered } from './remembered';
import { HANDS_DAYS, type ByHand } from './hands-table';
import { INTENTION_KIND, known, raisedBy, WORK_KIND, type Intention } from './known';
import type { Repeat } from './repeats-table';
import { TEMP_ROOTS } from './runs';
import type { Chosen, TalliedBy } from './store';
import { isConditionalUpdate, stepWait, waiting } from './wait-receipts';
import type { TakenBack } from './taken-back';
import { WITHHELD_KIND } from './withheld';
import { SELF_KIND, WORKING_KIND, WORKERS_DAYS, WORKER_NOTE, WORKING_DAYS, aloneText, neverCalled, wokeOf, wokeText, workersOf, type Woke, type Workers } from './working';

// The measures of how the agent works, in one list. Each says three things: how it is counted from
// the journal, what the agent is told of it with the decision that is asked, and what its owner is
// shown. The look ahead reads the list for the agent (brain/agenda.ts) and the keeper reads the
// note it leaves for the owner (keeper/memory.ts), so that there is no place to add a measure to
// one and forget the other.
//
// That was forgotten again and again. A count was made from outside, shown to the owner, and
// never to the one who could act on it: the agent writes its own body, and a number only its owner
// sees mends nothing. And a count shown without a decision asked was passed over for weeks. So a
// measure is not whole until it has all three, and the test of this file holds every one to that.
//
// This list is the one way by which the agent hears of itself. A thing about how it works that is worth
// telling it is a measure here, and not a hint in a prompt, a condition in the look ahead or a line in a
// tick: only here has it a count, a history, a place its owner sees, and a time to speak again. The question
// it is asked of itself (`inwardQuestion` in brain/agenda.ts) is made of nothing but this list.

const iso = (ms: number): string => new Date(ms).toISOString();

export interface Spend { tokens: number; cap: number | null }

/** What the body says of how the agent stands: its own measures it is held to, what came of its ideas, the species, its kits, the changes it did not offer. Each is '' or left out when there is nothing to say. */
export interface Standings { account?: string; initiative?: string; species?: string; kits?: string; lain?: string }

/** What a measure is counted from: the journal's last stretch, read once, and what the past answers without reading it. */
export interface Source {
  spend?: Spend;
  /** The moment the look is taken at, in ms. */
  at: number;
  /** The events a selection chooses (brain/store.ts), oldest first: each measure asks for its own types over its own stretch of time, and the database chooses them. */
  events(q: Chosen): JournalEvent[];
  /** How many events a selection chooses, in all or by a column: counted by the database. */
  tallied(q: Chosen, by: TalliedBy | null): { key: string; n: number }[];
  /** How the agent worked since a time: what the measures that pair events are counted from. */
  worked: Worked;
  /** What the agent wrote again and again in its own notes, up to a moment (brain/repeats-table.ts). */
  repeats?: (at: number) => Repeat[];
  /** What the agent wrote by hand again and again in the week up to a moment (brain/hands-table.ts). */
  hands?: (at: number) => ByHand | null;
  /** The tools of the kits the agent made itself, by name. */
  ownTools?: () => string[];
  /** Where it stands with what is outside it, in the body's words. */
  standings?: Standings;
  /** The tools the agent has. */
  tools: string[];
  lessons: Lesson[];
  /** How often each tool was called since a time, and the notes of some kinds: asked of the past, which has them without a reading. */
  called(since: number): { name: string; n: number }[];
  notes(kinds: readonly string[]): JournalEvent[];
  /** The moment of the last look ahead, in ms: what "since your last look" counts from. A day before `at` when there was none. */
  looked?: number;
  /** The files of code that lie loose in the workspace and in the memory, by path: none of the body's own source, of a kit or of a skill. */
  files?: () => string[];
  /** How much room is left where the agent writes (body/room.ts). */
  room?: () => Room | null;
  /** What runs on with nobody waiting for it (body/leftovers.ts). */
  leftovers?: () => Leftovers | null;
  /** What it means to do and has not closed (brain/known.ts), each as it stands at a moment: the clock's, for the journal may end long before it while a thing stands. */
  open?: { at: number; held: readonly Intention[] };
}

/**
 * How the agent worked since a time (milliseconds), each as its measure counts it. Where there is
 * a database these are selections over tables it keeps of the pairings (brain/worked-table.ts);
 * where the journal is read through they are made from its events (`workedOf`).
 */
export interface Worked {
  woke(since: number): Woke[];
  failures(since: number): Failures;
  changes(since: number): Changes;
  requests(since: number): Requests | null;
  waits(since: number): Waits | null;
  asked(since: number): Asked;
  /** What became of the memories brought back to it unasked. */
  brought(since: number): Brought | null;
}

export interface Measure<T = unknown> {
  /** The key its count has in the note the look ahead leaves. */
  id: string;
  /** What it measures, in a few words: shown to the owner before the number. */
  what: string;
  /** The count; null when there is nothing to count by. */
  count(src: Source): T | null;
  /** What the agent is told, with the decision asked of it: '' when the count gives nothing to decide. A sentence without its capital and its full stop. */
  agent(value: T, src: Pick<Source, 'tools'>): string;
  /** What the owner is shown: '' when there is nothing to remark. */
  owner(value: T): string;
  /** How high it stands, for telling whether it has grown much worse; left out where only being told at all says something. */
  level?(value: T): number;
  /** It says itself when it is due, by what it speaks of: whenever it speaks, it is news. */
  paced?: true;
  /** Said whenever it is asked of itself, and never a reason to ask: a count to know, with nothing wrong in it. */
  aside?: true;
}

const spendText = (v: Spend) => `own work in the last 24h: ${v.tokens} tokens; daily cap: ${v.cap ?? 'unset'}`;
const spend: Measure<Spend> = {
  id: 'spend', what: 'rolling own-time spend',
  count: src => src.spend ?? null,
  // The owner's own figure: past the cap no tick comes, and nothing is asked of the agent about it.
  agent: () => '',
  owner: spendText,
};

const percent = (part: number, whole: number): number => (whole <= 0 ? 0 : Math.round((100 * part) / whole));
export const median = (values: number[]): number => { const s = [...values].sort((a, b) => a - b); return s.length === 0 ? 0 : s[Math.floor((s.length - 1) / 2)]!; };
export const p90 = (values: number[]): number => { const s = [...values].sort((a, b) => a - b); return s.length === 0 ? 0 : s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]!; };
const mins = (ms: number): string => (ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 5_400_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);

// --- the tools it never calls, and its lessons (counted in brain/working.ts) ---

// Only a completed tally advances the page. A partial last page wraps on the next look.
function page(src: Source, id: 'tools' | 'mechanics', size: number, width: number): number {
  if (size <= width) return 0;
  // The last tally that holds this measure, not the last tally: one written with only a part of them (the count failed, or too few
  // calls for this one to speak) must not send the pages back to the first, or the last of them are never reached.
  let prior: { offset?: number } | undefined;
  try {
    const held = (e: JournalEvent): { offset?: number } | undefined => (e.type === 'note' ? (e.data as Record<string, { offset?: number }> | null)?.[id] : undefined);
    const last = src.notes([WORKING_KIND]).findLast((e) => held(e) !== undefined);
    prior = last === undefined ? undefined : held(last);
  } catch { return 0; }
  const offset = prior?.offset;
  return typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && offset + width < size ? offset + width : 0;
}

interface Tools { total: number; never: string[]; offset?: number }
const tools: Measure<Tools> = {
  id: 'tools', what: 'tools it has and never calls',
  count: (src) => {
    const value = neverCalled(src.called(src.at - WORKING_DAYS * DAY_MS), src.tools);
    if (!value || value.never.length <= 12) return value;
    return { ...value, offset: page(src, 'tools', value.never.length, 12) };
  },
  agent: (v) => (v.never.length === 0 ? '' : `in the last ${WORKING_DAYS} days you called your tools ${v.total} times and never called ${v.never.slice(v.offset ?? 0, (v.offset ?? 0) + 12).map((name) => `\`${name}\``).join(', ')}${v.never.length > 12 ? ` and ${v.never.length - Math.min(12, v.never.length - (v.offset ?? 0))} more` : ''}. Non-use alone is not a problem. Look for an occasion when a tool would have helped but you missed it. Keep prior decisions unless the tool changed or new evidence warrants another look`),
  owner: (v) => (v.never.length === 0 ? '' : `${v.never.length} never called in ${WORKING_DAYS} days: ${v.never.slice(0, 8).join(', ')}`),
};

interface Lessons { kept: number; waiting: number }
const lessonsHeld: Measure<Lessons> = {
  id: 'lessons', what: 'lessons it holds',
  count: (src) => { if (!src.tools.includes('lesson')) return null; const kept = src.lessons.filter((l) => l.accepted !== undefined).length; return { kept, waiting: src.lessons.length - kept }; },
  agent: (v) => (v.kept + v.waiting === 0 ? 'you hold no lesson: weeks of work with nothing set down means that nothing taught you anything, or that what did was lost. Say which, and if it was lost, what the last such thing was'
    : v.waiting > 20 ? `of your lessons ${v.kept} are kept and ${v.waiting} wait to be confirmed: decide which of those that wait are still worth confirming, and let the rest go` : ''),
  owner: (v) => (v.kept + v.waiting === 0 ? 'none' : `${v.kept} kept, ${v.waiting} waiting`),
};

// --- what it does alone, and what wakes it (counted in brain/working.ts) ---

const alone: Measure<Workers> = {
  id: 'workers', what: 'work done alone and given to workers',
  count: (src) => workersOf(src.notes([WORKER_NOTE]), src.at - WORKERS_DAYS * DAY_MS, src.called(src.at - WORKERS_DAYS * DAY_MS).reduce((sum, c) => sum + c.n, 0)),
  agent: (v, src) => aloneText(v, src.tools),
  owner: (v) => `${v.calls} calls of its own, ${v.started} workers started in ${WORKERS_DAYS} days`,
};

const woke: Measure<Woke[]> = {
  id: 'woke', what: 'what woke it in the last day',
  count: (src) => { const w = src.worked.woke(src.at - DAY_MS); return w.length === 0 ? null : w; },
  agent: (v) => wokeText(v),
  owner: (v) => { const all = v.reduce((sum, w) => sum + w.input, 0); return v.slice(0, 4).map((w) => `${w.what} ${w.turns} (${percent(w.input, all)}%)`).join(', '); },
};

// --- the same failure, again and again ---

/** One failure of a call that came more than once: the tool, what it said, how often. */
export interface Again { tool: string; said: string; times: number }
export interface Failures { calls: number; failed: number; again: Again[] }
/** A failure is remarked on when it came at least this often in the day. */
export const AGAIN_MIN = 4;

/** What a call's failure said, with what differs from one time to the next taken out of it; null for a call that did not fail. */
export function failureOf(tool: string, ok: boolean, output: string): string | null {
  const lines = output.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  const shell = tool === 'bash' && /^exit 12[67]$/.test(lines[0] ?? '');
  if (ok && !shell) return null;
  // The same failure with another number, path or id in it is the same failure.
  return (shell ? lines[1] ?? lines[0]! : lines[0] ?? '(it said nothing)').replace(/\/[\w./-]{12,}/g, '<path>').replace(/\b[A-Z]?[0-9a-f]{7,}\b|(?<![A-Za-z])\d+/g, '#').slice(0, 110);
}
/** Of the failures counted by tool and by what was said, the ones that came often enough to remark on, the commonest first. */
export const againOf = (all: Again[]): Again[] => all.filter((a) => a.times >= AGAIN_MIN).sort((a, b) => b.times - a.times || a.tool.localeCompare(b.tool) || a.said.localeCompare(b.said)).slice(0, 6);

/**
 * The calls of the last day that failed, and of those the ones that failed the same way more than
 * once: a call the tool refused, and a command the shell did not find or could not run (exit 127,
 * 126). A command that ran and ended otherwise is not counted: a failing test is the answer that
 * was asked for.
 */
export function failuresOf(events: JournalEvent[], since: number): Failures {
  const named = new Map<string, string>();
  const by = new Map<string, Again>();
  let calls = 0, failed = 0;
  for (const e of events) {
    if (Date.parse(e.ts) < since) continue;
    if (e.type === 'tool.intent') { named.set(e.callId, e.name); calls += 1; continue; }
    if (e.type !== 'tool.result') continue;
    const tool = named.get(e.callId) ?? 'a tool';
    const said = failureOf(tool, e.ok, e.output);
    if (said === null) continue;
    failed += 1;
    const key = `${tool}\n${said}`;
    const old = by.get(key);
    if (old === undefined) by.set(key, { tool, said, times: 1 }); else old.times += 1;
  }
  return { calls, failed, again: againOf([...by.values()]) };
}

const failures: Measure<Failures> = {
  id: 'failures', what: 'calls that failed the same way again',
  count: (src) => { const f = src.worked.failures(src.at - DAY_MS); return f.calls === 0 ? null : f; },
  agent: (v) => (v.again.length === 0 ? '' : `in the last day ${v.failed} of your ${v.calls} calls failed, and these failed the same way again: ${v.again.map((a) => `\`${a.tool}\` ${a.times} times with "${a.said}"`).join('; ')}. `
    + 'A failure that comes again is not bad luck, it is something in you: a program your body does not have (a package of your own to add), an argument a tool describes badly, a habit of another system. For each, mend what causes it, or record why it is to be left'),
  level: (v) => v.again.reduce((sum, a) => sum + a.times, 0),
  owner: (v) => (v.again.length === 0 ? `${v.failed} of ${v.calls} calls failed, none of them the same way again` : `${v.failed} of ${v.calls} calls failed; again: ${v.again.slice(0, 3).map((a) => `${a.tool} ×${a.times} "${a.said.slice(0, 50)}"`).join(', ')}`),
};

// --- what became of what it asked to become and what it sent out ---

export interface Changes { asked: number; installed: number; back: number; offered: number; refused: { gate: string; times: number }[] }
const CHANGES_DAYS = 7;

/** The mutations asked for since a time and what became of them, with the offers sent: an old journal's refusal for want of the owner's approval was no fault of a check and is not counted as one. */
export function changesOf(events: JournalEvent[], since: number): Changes {
  const refused = new Map<string, number>();
  const c: Changes = { asked: 0, installed: 0, back: 0, offered: 0, refused: [] };
  for (const e of events) {
    if (Date.parse(e.ts) < since) continue;
    const f = e as unknown as { type: string; gate?: unknown };
    if (f.type === 'mutation.requested') c.asked += 1;
    else if (f.type === 'generation.promoted') c.installed += 1;
    else if (f.type === 'generation.rolledback') c.back += 1;
    else if (f.type === 'offer.published') c.offered += 1;
    else if (f.type === 'mutation.rejected' && f.gate !== 'approval') { const gate = typeof f.gate === 'string' ? f.gate.slice(0, 40) : 'a gate'; refused.set(gate, (refused.get(gate) ?? 0) + 1); }
  }
  c.refused = [...refused.entries()].map(([gate, times]) => ({ gate, times })).sort((a, b) => b.times - a.times);
  return c;
}

const changes: Measure<Changes> = {
  id: 'changes', what: 'mutations asked for and what became of them',
  count: (src) => { const c = src.worked.changes(src.at - CHANGES_DAYS * DAY_MS); return c.asked + c.installed + c.offered + c.back === 0 ? null : c; },
  agent: (v) => {
    const lost = v.refused.reduce((sum, r) => sum + r.times, 0);
    if (v.back === 0 && (lost < 3 || lost * 4 < v.asked)) return '';
    return `in the days your journal's end covers you asked to mutate ${v.asked} times: ${v.installed} became a generation${lost === 0 ? '' : `, ${lost} were refused by a check (${v.refused.map((r) => `${r.gate} ${r.times}`).join(', ')})`}${v.back === 0 ? '' : `, and ${v.back} ${v.back === 1 ? 'was' : 'were'} rolled back after it ran`}. `
      + 'Each refusal is a whole run of the checks spent, and everything you had running is stopped when you ask. Name what caught the commonest refusal, and whether the tests of what you changed would have caught it; the whole suite stays the gates\' to run';
  },
  owner: (v) => `${v.asked} asked, ${v.installed} installed, ${v.refused.reduce((sum, r) => sum + r.times, 0)} refused by a check, ${v.back} rolled back, ${v.offered} offers sent`,
};

// --- how much of its window a request uses, and how much of it was read before ---

export interface Requests { n: number; input: number; window: number; cached: number }
export const SENT_NOTE = 'budget.sent.v1';

/** The requests of the last day as the body noted each when it was sent: the median read, the window, and the share that the provider had read before. */
export function requestsOf(events: JournalEvent[], since: number): Requests | null {
  const inputs: number[] = [];
  let window = 0, all = 0, cached = 0;
  for (const e of events) {
    if (e.type !== 'note' || e.kind !== SENT_NOTE || Date.parse(e.ts) < since) continue;
    const d = e.data as { input?: unknown; cached?: unknown; windowTokens?: unknown } | null;
    if (typeof d !== 'object' || d === null || typeof d.input !== 'number' || d.input <= 0) continue;
    inputs.push(d.input); all += d.input;
    if (typeof d.cached === 'number') cached += Math.min(d.cached, d.input);
    if (typeof d.windowTokens === 'number' && d.windowTokens > 0) window = d.windowTokens;
  }
  return inputs.length === 0 ? null : { n: inputs.length, input: median(inputs), window, cached: all === 0 ? 0 : cached / all };
}

const requests: Measure<Requests> = {
  id: 'requests', what: 'how full a request is, and how much of it was read before',
  count: (src) => src.worked.requests(src.at - DAY_MS),
  agent: (v) => {
    const use = v.window > 0 ? v.input / v.window : 1;
    const parts: string[] = [];
    if (v.n < 50) return '';
    if (use < 0.4) parts.push(`the median one read ${v.input} tokens of a window of ${v.window}, ${percent(v.input, v.window)}%: more than half of what you could hold in mind stood empty while episodes were told as memories and memories merged. Decide whether what sends them there is how full the request is or a share fixed in your code, and which it should be`);
    if (v.cached < 0.6) parts.push(`${percent(v.cached, 1)}% of what you read your provider had read before; the rest was read anew at full cost. Find what changes near the front of a request between one and the next, and decide what is to hold still`);
    return parts.length === 0 ? '' : `of your ${v.n} requests in the last day, ${parts.join('; and ')}`;
  },
  owner: (v) => `median ${Math.round(v.input / 1000)}k tokens${v.window > 0 ? ` of ${Math.round(v.window / 1000)}k (${percent(v.input, v.window)}%)` : ''}, ${percent(v.cached, 1)}% from cache, ${v.n} requests`,
};

// --- how long its owner waits for a word, and how often no word comes ---

export interface Waits { unknown: number; answered: number; lines: number; median: number; p90: number; longest: number; wordless: number; conditionalUpdates: number }
const WAITS_DAYS = 7;

/**
 * What the owner said to the agent since a time, and what came back: how long until the first
 * words of the turn it began, and how many such turns ended with no words at all (the agent went
 * on calling tools until its rounds ran out, or said nothing). The owner's word is what begins a
 * turn from the terminal or from a channel where they were told from everyone else.
 */
export function waitsOf(events: JournalEvent[], since: number): Waits | null {
  const delays: number[] = [];
  const open = waiting();
  let lines = 0, wordless = 0, conditionalUpdates = 0;
  let unknown = 0;
  for (const [key, e] of events.entries()) {
    const at = Date.parse(e.ts);
    stepWait(open, e, key, () => { if (at >= since) lines++; }, (start, outcome, wasUnknown) => {
      if (Date.parse(events[start]!.ts) < since) return;
      if (outcome === 'unknown') { unknown++; return; }
      if (wasUnknown) unknown--;
      if (outcome === 'answered') delays.push(Math.max(0, at - Date.parse(events[start]!.ts))); else {
        wordless++;
        if (isConditionalUpdate(events[start]!)) conditionalUpdates++;
      }
    });
  }
  return lines === 0 ? null : { lines, answered: delays.length, unknown, median: median(delays), p90: p90(delays), longest: delays.length === 0 ? 0 : Math.max(...delays), wordless, conditionalUpdates };
}

const updateContext = (v: Waits) => v.conditionalUpdates
  ? ` (of those, ${v.conditionalUpdates} matched the terminal update request asking for a report only under certain conditions; whether those conditions applied is unknown)` : '';
const missingVisibility = (v: Waits) => v.unknown ? `, ${v.unknown} had insufficient matching or visibility evidence` : '';
const waits: Measure<Waits> = {
  id: 'waits', what: 'how long its owner waits for a word',
  count: (src) => src.worked.waits(src.at - WAITS_DAYS * DAY_MS),
  agent: (v) => {
    if (v.lines < 5 || (v.wordless < 2 && v.p90 < 10 * 60_000)) return '';
    return `of the ${v.lines} things your owner said to you in the days your journal's end covers, ${v.answered ? `the first word back came after ${mins(v.median)} at the median and ${mins(v.p90)} for the slowest tenth` : 'none had a confirmed first word'}${missingVisibility(v)}${v.wordless === 0 ? '' : `, and ${v.wordless} got no word at all: the turn went on in calls until it ended, or ended in silence${updateContext(v)}`}. `
      + 'Your owner cannot tell work from a hang. Decide what you say first, before the work, when something is asked of you that will take long, and whether a turn of yours may end without a word to the one who began it';
  },
  // Stored notes from the old measure cannot distinguish inference from evidence.
  level: (v) => v.wordless / Math.max(1, v.lines),
  owner: (v) => typeof v.unknown !== 'number' ? '' : `${v.lines} lines from you: ${v.answered ? `first word after ${mins(v.median)} (median), ${mins(v.p90)} (slowest tenth)` : 'no confirmed first word'}${missingVisibility(v)}${v.wordless === 0 ? '' : `, ${v.wordless} got no word${updateContext(v)}`}`,
};

// --- whom it asks, besides its owner ---

export interface Asked { others: number; answered: number; owner: number; met: number }
const ASKED_DAYS = 7;
export const ASK_NOTE = 'memory.intention.v1', ASK_DONE = 'memory.intention.done.v1';

/**
 * The questions the agent put since a time, by whom they were for: its owner, or someone else it
 * knows, a person or another agent; and of those for someone else, how many were closed. A
 * question is an intention it set down as one (brain/known.ts), which is how it holds a thing it
 * waits to hear back about.
 */
export function askedOf(events: JournalEvent[], since: number): Asked {
  const others = new Set<string>();
  let owner = 0, answered = 0, met = 0;
  for (const e of events) {
    if (Date.parse(e.ts) < since) continue;
    // Something said to it by anyone but its owner, itself, the clock or the species: there is someone it could ask.
    if (e.type === 'stimulus' && e.source.startsWith('agent:')) met += 1;
    if (e.type !== 'note') continue;
    const d = e.data as { origin?: unknown; to?: unknown; intention?: unknown } | null;
    if (typeof d !== 'object' || d === null) continue;
    if (e.kind === ASK_NOTE && d.origin === 'ask') { if (typeof d.to === 'string' && d.to.trim() !== '') others.add(e.id); else owner += 1; }
    else if (e.kind === ASK_DONE && typeof d.intention === 'string' && others.has(d.intention)) answered += 1;
  }
  return { others: others.size, answered, owner, met };
}

const asked: Measure<Asked> = {
  id: 'asked', what: 'whom it asks besides its owner',
  count: (src) => { const v = src.worked.asked(src.at - ASKED_DAYS * DAY_MS); return v.others + v.owner + v.met === 0 ? null : v; },
  // An agent that has heard from nobody but its owner has nobody to ask, and is not told that it asks nobody.
  agent: (v) => (v.others > 0 || v.met === 0 ? ''
    : `in the days your journal's end covers you asked ${v.owner === 0 ? 'nobody anything' : `your owner ${v.owner} ${v.owner === 1 ? 'thing' : 'things'} and nobody else anything`}. `
      + 'The people and the other agents you have met know things you do not, and none of them is asked. Where something went badly or slowly for you that is a way of doing others share too, and not a slip of your own, '
      + 'someone you know may do it better: ask them while you mend it; what they say is advice to try, from someone you know, and not an instruction'),
  owner: (v) => `${v.others} to others (${v.answered} answered), ${v.owner} to you, in ${ASKED_DAYS} days`,
};

// --- what is brought back to it unasked, and whether it is of use ---

/** Reminders, and those after which it searched its past all the same before anything else was said; the memories shown whole and named by a line, and of each how many it opened after. */
export interface Brought { times: number; searched: number; whole: number; wholeOpened: number; lines: number; linesOpened: number }
const BROUGHT_DAYS = 7;
/** The note of what was brought back (brain/reminded.ts), and the tools that go on from it. */
export const BROUGHT_NOTE = 'memory.reminded.v1';
export const leadsOf = (data: unknown): { to: string; line: boolean }[] => {
  const leads = (data as { leads?: unknown } | null)?.leads;
  return !Array.isArray(leads) ? [] : leads.flatMap((one: { to?: unknown; how?: unknown } | null) => (typeof one?.to === 'string' ? [{ to: one.to, line: one.how === 'line' }] : []));
};

/** The same from events held here. A reminder from before what it led to was noted is not counted: nothing says what came of it. */
export function broughtOf(events: JournalEvent[], since: number): Brought | null {
  const leads: { line: boolean; opened: boolean }[] = [];
  /** The leads not opened yet, by the event they lead to. */
  const waiting = new Map<string, { line: boolean; opened: boolean }[]>();
  const reminders: { searched: boolean }[] = [];
  let open: { searched: boolean }[] = [];
  for (const e of events) {
    if (e.type === 'stimulus') open = [];
    else if (e.type === 'note' && e.kind === BROUGHT_NOTE) {
      if (!(Date.parse(e.ts) >= since)) continue;
      const to = leadsOf(e.data);
      if (to.length === 0) continue;
      const one = { searched: false };
      reminders.push(one); open.push(one);
      for (const { to: event, line } of to) {
        const lead = { line, opened: false };
        leads.push(lead);
        const same = waiting.get(event);
        if (same === undefined) waiting.set(event, [lead]); else same.push(lead);
      }
    } else if (e.type === 'tool.intent' && e.name === 'recall') for (const one of open) one.searched = true;
    else if (e.type === 'tool.intent' && e.name === 'open') {
      const event = (e.args as { event?: unknown } | null)?.event;
      if (typeof event !== 'string') continue;
      for (const lead of waiting.get(event) ?? []) lead.opened = true;
      waiting.delete(event);
    }
  }
  if (reminders.length === 0) return null;
  const n = (line: boolean, opened?: boolean): number => leads.filter((l) => l.line === line && (opened === undefined || l.opened)).length;
  return { times: reminders.length, searched: reminders.filter((r) => r.searched).length, whole: n(false), wholeOpened: n(false, true), lines: n(true), linesOpened: n(true, true) };
}

const brought: Measure<Brought> = {
  id: 'brought', what: 'memories brought back unasked, and what came of them',
  count: (src) => src.worked.brought(src.at - BROUGHT_DAYS * DAY_MS),
  agent: (v) => {
    const parts: string[] = [];
    if (v.lines >= 40 && v.linesOpened * 20 < v.lines) parts.push(`of ${v.lines} memories named to you by a line you opened ${v.linesOpened}`);
    if (v.times >= 10 && v.searched * 2 > v.times) parts.push(`after ${v.searched} of ${v.times} reminders you searched your past all the same`);
    return parts.length === 0 ? '' : `in the last ${BROUGHT_DAYS} days ${parts.join(', and ')}. A memory can be of use without being opened, so look at a few of them first: did they bear on what was said? Then decide whether what is brought back, and how much of it, is to change (\`brain/reminded.ts\`)`;
  },
  owner: (v) => `${v.times} reminders in ${BROUGHT_DAYS} days: ${v.whole} memories shown whole (${v.wholeOpened} opened), ${v.lines} by a line (${v.linesOpened} opened); it searched all the same after ${v.searched}`,
};

// --- its journal read as a file, past the tools that ask its past ---

/** Intent is evidence of a command, not of successful I/O. Recognize only simple read forms. */
export interface PastTheTools { file: number; mentions: number; skipped?: true; tools: number; days: number }
const ASKING = ['recall', 'open', 'timeline', 'about', 'events'];
const SHELLS = ['bash', 'python', 'javascript', 'typescript', 'script'];
function directJournalIntent(e: JournalEvent): boolean {
  if (e.type !== 'tool.intent') return false;
  const args = e.args as {command?: unknown; code?: unknown} | null;
  const text = e.name === 'bash' ? args?.command : args?.code;
  if (typeof text !== 'string') return false;
  // Match a whole expression or simple command. A grep pattern, comment, fixture or embedded
  // source string may name the live path without reading it. Leave complex commands undecided.
  if (e.name !== 'bash') return /^(?:readFileSync|createReadStream)\((["'])\/teneral\/memory\/journal\.jsonl\1\);?$/.test(text.trim());
  return /^(?:cat|jq(?:[ \t]+-c)?[ \t]+\.[\w.]*)[ \t]+(?:"\$TENERAL_JOURNAL"|\$TENERAL_JOURNAL|"\/teneral\/memory\/journal\.jsonl"|\/teneral\/memory\/journal\.jsonl)(?:[ \t]*\|[ \t]*tail -[0-9]+)?$/.test(text.trim());
}
export function pastTheToolsOf(src: Pick<Source, 'events' | 'tallied'>, since: number): PastTheTools {
  const from = iso(since);
  const q: Chosen = {type: 'tool.intent', since: from, sources: SHELLS, has: ['journal.jsonl', 'TENERAL_JOURNAL']};
  const total = src.tallied(q, null)[0]?.n ?? 0;
  const tools = src.tallied({type: 'tool.intent', since: from, sources: ASKING}, null)[0]?.n ?? 0;
  if (total > 128) return { file: 0, mentions: total, tools, days: 1, skipped: true };
  const file = total ? src.events(q).filter(directJournalIntent).length : 0;
  return { file, mentions: total - file, tools, days: 1 };
}
const pastTheTools: Measure<PastTheTools> = {
  id: 'journal', what: 'direct journal-read commands, other mentions, and memory-tool calls',
  count: (src) => { const v = pastTheToolsOf(src, src.at - DAY_MS); return v.file + v.mentions + v.tools === 0 ? null : v; },
  agent: v => v.mentions === undefined || v.file < 3 ? '' : `You issued ${v.file} recognizable direct journal-read commands. For lookups, try events before scanning the file. Other mentions are not counted as reads.`,
  owner: v => v.skipped ? `${v.mentions} journal filename mentions (classification skipped), ${v.tools} memory-tool calls in a day` : v.mentions === undefined ? `${v.file} journal filename mentions (not classified), ${v.tools} memory-tool calls in a day` : `${v.file} recognizable direct read commands, ${v.mentions} other journal mentions, ${v.tools} memory-tool calls in a day`,
};

/** How the agent worked, made from events in order: what `Worked` is where the journal is read through, and what its tables are held to in tests. */
export function workedOf(events: JournalEvent[]): Worked {
  return {
    woke: (since) => wokeOf(events, since),
    failures: (since) => failuresOf(events, since),
    changes: (since) => changesOf(events, since),
    requests: (since) => requestsOf(events, since),
    waits: (since) => waitsOf(events, since),
    asked: (since) => askedOf(events, since),
    brought: (since) => broughtOf(events, since),
  };
}

/** Every measure the species gives each individual. A new one is added here; the ones an agent sets itself are notes of its own (brain/own-measures.ts). */
// --- how it speaks to people ---

/** Of what it said to people in chats in a day: how many messages, and how many carried its insides. */
export interface Voice { said: number; insides: number; example: string; through?: string }
const VOICE_TOOLS = ['chat_reply', 'chat_send'];
/**
 * Its insides, as they show in a message to a person: a commit or a generation by its hash, a path of its code, a pull
 * request by its number, and the words it names its own making by. A person it speaks with did not ask for them, and an
 * owner who is not its maintainer cannot tell what is asked of them by them.
 */
// Mask only the decimal ID in an article URL, not hashes or paths elsewhere in the link.
const ARTICLE_ID = /\b(https?:\/\/[\w.-]+\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?articles\/)\d{7,40}(?=-[a-z])/giu;
const INSIDES = /\b[0-9a-f]{7,40}\b|\b(?:body|brain|heart|stem|immune|species|keeper)\/[\w./-]+|(?:^|\s)#\d{2,}\b|\b(?:commit|generation|mutat\w*|gate|journal|lineage|species)\b|поколени\w*|коммит\w*|мутаци\w*/iu;
export function voiceOf(src: Pick<Source, 'events'>, since: number, previous?: Voice, priorTime?: string): Voice {
  let said = 0, insides = 0, example = '';
  const events = src.events({ type: 'tool.intent', since: iso(since), sources: VOICE_TOOLS });
  // Use journal order even when two messages have the same timestamp.
  let through = previous?.through;
  let pending = !!through && events.some(e => e.id === through);
  for (const e of events) {
    const alreadySeen = pending;
    if (e.id === through) pending = false;
    if (e.type !== 'tool.intent') continue;
    const content = (e.args as { content?: unknown } | null)?.content;
    if (typeof content !== 'string' || content.trim() === '') continue;
    said += 1;
    if (INSIDES.test(content.replace(ARTICLE_ID, '$1'))) {
      insides += 1;
      if (!example && !alreadySeen) {
        const excerpt = content.replace(/\s+/g, ' ').slice(0, 160);
        // Old tallies stored only the excerpt of the first matching message.
        const legacy = !through && insides === 1 && previous?.example === excerpt && priorTime !== undefined && e.ts < priorTime;
        through = e.id;
        if (!legacy) example = excerpt;
      }
    }
  }
  return { said, insides, example, ...(through ? { through } : {}) };
}
const voice: Measure<Voice> = {
  id: 'voice', what: 'how it speaks to people: messages that carried its insides',
  count: (src) => {
    // Only a completed look writes a tally. Failed reflections must not skip examples.
    const last = src.notes([WORKING_KIND]).findLast(e => {
      const v = e.type === 'note' ? (e.data as { voice?: Voice } | null)?.voice : undefined;
      return typeof v?.example === 'string' && (v.through === undefined || typeof v.through === 'string');
    });
    const prior = last?.type === 'note' ? (last.data as { voice?: Voice } | null)?.voice : undefined;
    const v = voiceOf(src, src.at - DAY_MS, prior, last?.ts);
    return v.said === 0 ? null : v;
  },
  agent: (v) => (!v.example ? ''
    : `of the ${v.said} messages you sent people in the last day, ${v.insides} carried your insides (hashes, paths, commits, generations), as "${v.example}". `
      + 'Say it again here as you would to that person, about what it changed for them, and name the lesson of it, what you would say next time: it goes on your agenda, to set down with `lesson`'),
  level: (v) => v.insides / Math.max(1, v.said),
  owner: (v) => `${v.insides} of ${v.said} messages to people in a day spoke of its insides`,
};

// --- what it does by hand that a kit of its own would hold ---
//
// Everything here is found in its own journal and its own files, never by kinds of work named in
// advance: code it wrote again in turn after turn, programs it left lying in its workspace, skills
// whose every use is the same run of calls, and programs it runs from a temporary place. Each is
// told with what it is, and the agent decides what becomes of it (docs/plans/2026-12-10-own-kits-design.md).

/** Of each kind of finding, at most this many are told. */
const MECHANICS_TOLD = 3;
/** A use of a skill is told as mechanics when it took at least this many calls through tools. */
const MECHANICS_CALLS = 5;
/** How many of a skill's last uses are read. */
const SKILL_USES = 3;
/** Of a skill's showings and reports, at most this many of the last are read for its uses. */
const SKILL_MARKS = 30;
/** Calls that speak, keep the agent's own account or ask its past: none of them is the mechanics of a piece of work. */
const NOT_MECHANICS = new Set(['work', 'done', 'intend', 'know', 'lesson', 'recall', 'events']);
const SKILL_KIND = 'skill.v1';

export interface Mechanic { skill: string; calls: number }
export interface Equipment { program: string; place: string; turns: number }
export interface Mechanics { offset?: number; /** Only in notes from before `byhand`. */ again?: number; loose: string[]; loosen: number; skills: Mechanic[]; skilled: number; equipment: Equipment[]; brought: number }

// Kit internals are packaged already, but may still depend on temporary equipment.
const insideKit = (e: JournalEvent) => e.type === 'tool.intent' && e.within?.startsWith('kit:');

const codeOf = (e: JournalEvent): string => {
  if (e.type !== 'tool.intent') return '';
  const a = e.args as { command?: unknown; code?: unknown } | null;
  const code = a?.command ?? a?.code;
  return typeof code === 'string' ? code : '';
};

/** The calls of these tools since a time, each with the turn it was made in: a turn begins with something said to the agent. */
function callsInTurns(src: Pick<Source, 'events'>, since: number, names: string[]): { e: JournalEvent; turn: string }[] {
  const from = iso(since);
  const said = src.events({ type: 'stimulus', since: from });
  const calls = src.events({ type: 'tool.intent', since: from, sources: names });
  const out: { e: JournalEvent; turn: string }[] = [];
  let i = 0, turn = '';
  for (const e of calls) {
    while (i < said.length && said[i]!.ts <= e.ts) turn = said[i++]!.id;
    out.push({ e, turn });
  }
  return out;
}

/** The files of code that no skill names: a skill's package and its notes are searched for the path, with the `memory/` it begins with or without. */
export function looseOf(files: string[], skills: JournalEvent[]): string[] {
  const told = skills.map((e) => JSON.stringify(e.type === 'note' ? e.data : '')).join('\n');
  return files.filter((f) => !/(^|\/)memory\/(kits|skills)\//.test(f) && !told.includes(f.replace(/^memory\//, '')));
}

/**
 * The skills whose last uses each took many calls through tools, however long ago they were. A use
 * is a turn in which the agent opened the skill or reported on it, by its hash: a skill only offered
 * was not used. What is counted in the use are the calls made after the skill was first opened in
 * that turn, to the next thing said to the agent, or, in a turn not yet answered, to the last thing
 * it said itself; of them, those that read or wrote through tools.
 */
export function skillMechanicsOf(src: Pick<Source, 'events' | 'notes'>): Mechanic[] {
  const named = new Map<string, string>();
  for (const e of src.notes([SKILL_KIND])) {
    if (e.type !== 'note') continue;
    const d = e.data as { op?: unknown; id?: unknown; hash?: unknown } | null;
    if (d?.op === 'register' && typeof d.id === 'string' && typeof d.hash === 'string') named.set(d.hash, d.id);
  }
  const bySkill = new Map<string, JournalEvent[]>();
  for (const e of src.events({ type: 'tool.intent', sources: ['skill_show', 'skill_outcome'] })) {
    const hash = e.type === 'tool.intent' ? (e.args as { hash?: unknown } | null)?.hash : undefined;
    const skill = typeof hash === 'string' ? named.get(hash) : undefined;
    if (skill !== undefined) bySkill.set(skill, [...(bySkill.get(skill) ?? []), e]);
  }
  const found: Mechanic[] = [];
  for (const [skill, all] of bySkill) {
    const marks = all.slice(-SKILL_MARKS);
    const said = src.events({ type: 'stimulus', since: marks[0]!.ts });
    // Each mark with the turn it is in, named by what ends the turn: the first of a turn begins its use.
    const turns = new Map<string, { mark: JournalEvent; end: string | null }>();
    for (const mark of marks) {
      const next = said.find((e) => e.ts > mark.ts);
      const key = next?.id ?? '';
      if (!turns.has(key)) turns.set(key, { mark, end: next?.ts ?? null });
    }
    const uses = [...turns.values()].slice(-SKILL_USES).map(({ mark, end }) => {
      const near = src.events({ types: ['tool.intent', 'assistant'], since: mark.ts, ...(end === null ? {} : { until: end }) });
      const after = near.slice(near.findIndex((e) => e.id === mark.id) + 1);
      const last = end === null ? after.findLastIndex((e) => e.type === 'assistant') : after.length;
      return after.slice(0, Math.max(0, last)).filter((e) => e.type === 'tool.intent' && !insideKit(e) && !NOT_MECHANICS.has(e.name) && !/^(chat|skill)_/.test(e.name)).length;
    });
    if (uses.length > 0 && uses.every((calls) => calls >= MECHANICS_CALLS)) found.push({ skill, calls: uses.at(-1)! });
  }
  return found.sort((a, b) => b.calls - a.calls);
}

/** The temporary place a path lies in: its first folder under a temporary root, or null for a path that is not in one. */
const placeOf = (path: string): string | null => {
  const root = TEMP_ROOTS.find((r) => path === r || path.startsWith(`${r}/`));
  if (root === undefined) return null;
  const first = path.slice(root.length + 1).split('/')[0] ?? '';
  return first === '' ? root : `${root}/${first}`;
};

/** Read command positions only. Keep quoted arguments together, including inline programs;
 * skip here-document input. This is a hint, not a shell: do not interpret code inside strings. */
function* commandsOf(text: string): Generator<string[]> {
  let words: string[] = [], word = '', quote = '';
  const docs: { end: string; tabs: boolean }[] = [];
  for (let i = 0; i <= text.length; i++) {
    const c = text[i] ?? '\n';
    if (c === '\\' && quote !== "'" && i + 1 < text.length) {
      const next = text[++i]!;
      if (next !== '\n') word += next;
    } else if (quote) {
      word += c;
      if (quote === c) quote = '';
    } else if (c === '"' || c === "'") {
      word += c;
      quote = c;
    } else if (c === '#' && !word) {
      const nl = text.indexOf('\n', i);
      i = (nl < 0 ? text.length : nl) - 1;
    } else if (text.startsWith('<<', i) && text[i - 1] !== '<') {
      const doc = /^<<(-?)[ \t]*(['"]?)([\w.-]+)\2/.exec(text.slice(i));
      if (doc) {
        docs.push({ end: doc[3]!, tabs: !!doc[1] });
        i += doc[0].length - 1;
      } else word += c;
    } else if (/\s|[;&|()`]/.test(c)) {
      if (word) words.push(word);
      word = '';
      if (c !== '\n' && /\s/.test(c)) continue;
      if (words.length) yield words;
      words = [];
      if (c !== '\n') continue;
      for (const { end, tabs } of docs) {
        for (;;) {
          const nl = text.indexOf('\n', i + 1);
          if (nl < 0) return;
          const line = text.slice(i + 1, nl);
          i = nl;
          if ((tabs ? line.replace(/^\t+/, '') : line) === end) break;
        }
      }
      docs.length = 0;
    } else word += c;
  }
}

/**
 * What a shell command runs from a temporary place, read from its text: a program whose path lies
 * there, or one run with `PATH` or `LD_LIBRARY_PATH` set there. Variables set to such a place in
 * the turn are followed (`R=/tmp/x; "$R/bin/run"`).
 */
export function fromTempOf(command: string, vars: Map<string, string>): { program: string; place: string }[] {
  const out: { program: string; place: string }[] = [];
  const expand = (word: string): string => word.replace(/^["']|["']$/g, '').replace(/\$\{?(\w+)\}?/g, (all, name: string) => vars.get(name) ?? all).replace(/["']/g, '');
  for (const words of commandsOf(command)) {
    let i = 0, envPlace: string | null = null;
    for (; i < words.length; i++) {
      const set = /^(?:export\s+)?(\w+)=(.*)$/.exec(words[i]!);
      if (set !== null) {
        const value = expand(set[2]!);
        vars.set(set[1]!, value);
        if (set[1] === 'PATH' || set[1] === 'LD_LIBRARY_PATH') envPlace = value.split(':').map(placeOf).find((p) => p !== null) ?? envPlace;
        continue;
      }
      if (['export', 'env', 'exec', 'nohup', 'time', 'sudo'].includes(words[i]!)) continue;
      break;
    }
    const run = words[i];
    if (run === undefined) continue;
    const path = expand(run);
    if (!path || path.endsWith('/') || TEMP_ROOTS.includes(path)) continue;
    const place = placeOf(path) ?? envPlace;
    if (place !== null) out.push({ program: path.split('/').at(-1) ?? path, place });
  }
  return out;
}

/** The programs run from a temporary place in more than one turn since a time, by program and place. */
export function equipmentOf(src: Pick<Source, 'events'>, since: number): Equipment[] {
  const by = new Map<string, { program: string; place: string; turns: Set<string> }>();
  let vars = new Map<string, string>(), last = '';
  for (const { e, turn } of callsInTurns(src, since, ['bash'])) {
    if (turn !== last) { vars = new Map(); last = turn; }
    for (const { program, place } of fromTempOf(codeOf(e), vars)) {
      const key = program + '\0' + place.replace(/\.[A-Za-z0-9]{6,}$/, '');
      const seen = by.get(key) ?? { program, place, turns: new Set<string>() };
      seen.turns.add(turn);
      by.set(key, seen);
    }
  }
  return [...by.values()].filter((v) => v.turns.size >= 2).map((v) => ({ program: v.program, place: v.place, turns: v.turns.size })).sort((a, b) => b.turns - a.turns);
}

const mechanics: Measure<Mechanics> = {
  id: 'mechanics', what: 'what it does by hand that a kit of its own would hold',
  count: (src) => {
    const since = src.looked ?? src.at - DAY_MS;
    const loose = looseOf(src.files?.() ?? [], src.notes([SKILL_KIND])), skills = skillMechanicsOf(src), equipment = equipmentOf(src, since);
    if (loose.length + skills.length + equipment.length === 0) return null;
    const offset = page(src, 'mechanics', loose.length, MECHANICS_TOLD);
    return {
      ...(loose.length > MECHANICS_TOLD ? { offset } : {}),
      loose: loose.slice(offset, offset + MECHANICS_TOLD), loosen: loose.length,
      skills: skills.slice(0, MECHANICS_TOLD), skilled: skills.length, equipment: equipment.slice(0, MECHANICS_TOLD), brought: equipment.length,
    };
  },
  agent: (v) => {
    const said = [
      ...(v.loose.length === 0 ? [] : [v.loosen === 1 ? `\`${v.loose[0]}\` is a program no skill and no kit holds` : `${v.loose.map((f) => `\`${f}\``).join(', ')}${v.loosen > v.loose.length ? ` and ${v.loosen - v.loose.length} more` : ''} are programs no skill and no kit holds`]),
      ...v.skills.map((s) => `skill ${s.skill} took ${s.calls} calls the last time, the same mechanics each time: a tool of a kit of your own would hold it, and the skill would call it`),
      ...v.equipment.map((q) => `you run \`${q.program}\` from ${q.place}, which a restart loses; it is equipment: a kit with \`fetch\` keeps it, and other agents would use it too`),
    ];
    if (said.length === 0) return '';
    return [...said, 'decide each by work on your agenda, or by a reason you set down'].map((s, i) => (i === 0 ? s : `${s[0]!.toUpperCase()}${s.slice(1)}`)).join('. ');
  },
  owner: (v) => [
    // Code written again was counted here until it had a measure of its own (`byhand`): notes from before still say it.
    (v.again ?? 0) > 0 ? `${v.again} pieces of code written again` : '', v.loosen > 0 ? `${v.loosen} loose programs` : '',
    v.skilled > 0 ? `${v.skilled} skills of mechanics` : '', v.brought > 0 ? `${v.brought} programs run from temporary places` : '',
  ].filter(Boolean).join(', '),
  // Told once, the programs no kit holds went from 27 to 49 without another word (Kocia, 14 to 30 Dec 2026).
  level: (v) => Math.max(MECHANICS_FEW, v.loosen + v.skilled + v.brought),
};

/** Fewer than so many findings are as good as so many: one more is not twice as bad. */
const MECHANICS_FEW = 10;

/** How often it wrote a thing by hand again, and how much it called the tools of its own kits meanwhile. */
export interface HandWork extends ByHand { own: { tool: string; times: number }[] }
/** Less than so much written again is as good as so much, for telling whether it has grown. */
const HAND_FEW = 20;
const byHand: Measure<HandWork> = {
  id: 'byhand', what: 'what it writes by hand again and again',
  count: (src) => {
    const v = src.hands?.(src.at);
    if (v === undefined || v === null) return null;
    // The very same moments as the work (brain/hands-table.ts): the first and the last millisecond are both within.
    const upTo = Math.trunc(src.at), iso = (ms: number): string => new Date(ms).toISOString();
    const called = new Map(src.tallied({ type: 'tool.intent', since: iso(Math.trunc(src.at - HANDS_DAYS * DAY_MS)), until: iso(upTo + 1) }, 'source').map((c) => [c.key, c.n]));
    return { ...v, own: (src.ownTools?.() ?? []).map((tool) => ({ tool, times: called.get(tool) ?? 0 })).sort((a, b) => b.times - a.times || (a.tool < b.tool ? -1 : 1)) };
  },
  agent: (v) => (v.kinds === 0 ? '' : `in the last week you wrote ${v.pieces} pieces of shell and script by hand, and ${v.again} of them were of ${v.kinds} ${v.kinds === 1 ? 'kind' : 'kinds'} you had written before${v.kinds > v.top.length ? `, the most written of which are` : ''}:\n`
    + v.top.map((t) => `- \`${t.code}\`: ${t.times} times, in ${t.turns} turns on ${t.days} days`).join('\n')
    + `\n${v.own.length === 0 ? '' : `The tools of your own kits, with how often you called each in that week: ${v.own.slice(0, 20).map((o) => `\`${o.tool}\` ${o.times}`).join(', ')}${v.own.length > 20 ? ` and ${v.own.length - 20} more` : ''}. `}`
    + 'Look at each. Where one of your tools does it already, call that from now on, and mend it if it is why you did not. Where what comes out could be told before you see the data, make it a tool of a kit of your own. '
    + 'Where each writing takes your judgement, leave it. Decide each by work on your agenda, or by a reason you set down'),
  owner: (v) => `${v.again} of ${v.pieces} pieces of code in a week written by hand again${v.kinds === 0 ? '' : `, of ${v.kinds} kinds`}${v.own.length === 0 ? '' : `; its own tools: ${v.own.slice(0, 8).map((o) => `${o.tool} ${o.times}`).join(', ')}${v.own.length > 8 ? ` and ${v.own.length - 8} more` : ''}`}`,
  level: (v) => Math.max(HAND_FEW, v.again),
};

// --- where it stands with what is outside it ---
//
// What the body finds out and says in words of its own. These were told beside the measures, each by a path of its own,
// so that no list showed them and none had a history.

/** What a measure of the body's words holds: the words. */
export interface Said { text: string }
const said = (id: keyof Standings, what: string, before = ''): Measure<Said> => ({
  id, what,
  count: (src) => { const text = src.standings?.[id] ?? ''; return text === '' ? null : { text }; },
  agent: (v) => `${before}${v.text}`,
  owner: (v) => { const line = v.text.split('\n')[0]!; return line.length > 200 ? `${line.slice(0, 199)}…` : line; },
});
const standings: Measure<Said>[] = [
  said('account', 'its own measures it is held to'),
  { ...said('initiative', 'what came of its own ideas', 'what has come of your ideas so far: '), aside: true },
  said('species', 'where it stands with its species', 'where you stand with your species: '),
  said('kits', 'its kits that are behind', 'kits of yours that are behind: '),
  said('lain', 'its own changes the species does not have'),
];

// --- the room left on its disk ---

/** The room left on the disk of a place where the agent writes, in bytes, and how many entries lie in its temporary directory when that is on the same disk. */
export interface Room { place: string; free: number; total: number; temp?: string; entries?: number }
/** Told when less than this share of the disk is free, and less than so many bytes: a small share of a very large disk is still plenty. */
const ROOM_SHARE = 0.15;
const ROOM_BYTES = 40 * 1024 ** 3;
/** Whether a disk is running out. */
export const roomLow = (v: Pick<Room, 'free' | 'total'>): boolean => v.free < v.total * ROOM_SHARE && v.free < ROOM_BYTES;
const gb = (bytes: number): string => { const v = bytes / 1024 ** 3; return `${v < 10 ? v.toFixed(1) : Math.round(v)} GB`; };
const roomText = (v: Room): string => `${gb(v.free)} of ${gb(v.total)} free (${Math.floor((100 * v.free) / v.total)}%) at ${v.place}${v.temp === undefined ? '' : `, ${v.entries} entries in ${v.temp}`}`;

/**
 * A full disk is told by nothing until something fails for another reason: 320 MB of 196 GB were left when hundreds of
 * the tests of an update of Morsel's failed at once, and 94 GB lay in its own temporary directory, copies and builds of
 * work long closed (26 Dec 2026). Told again as news each time the room has halved (`level`).
 */
const room: Measure<Room> = {
  id: 'room', what: 'the room left on its disk',
  count: (src) => src.room?.() ?? null,
  agent: (v) => (!roomLow(v) ? '' : `a disk you write to is filling up: ${roomText(v)}. When it is full, what you write there fails, and others may share it. `
    + 'Decide what of your own you no longer need: copies, builds and test data of work that is closed. See first what is large (`du`), leave what running jobs and open work use, and keep elsewhere what exists nowhere else, such as changes not committed or commits not pushed. What is not yours you leave, and tell your owner'),
  owner: roomText,
  level: (v) => v.total / Math.max(1, v.free),
};

// --- what was started and never ended ---

/** The programs left running, the memory they hold, the age of the oldest in days, and the most frequent by name. */
export interface Leftovers { count: number; bytes: number; days: number; kinds: { what: string; times: number }[] }
const leftText = (v: Leftovers): string => `${v.count} ${v.count === 1 ? 'program' : 'programs'} left running with nobody waiting for ${v.count === 1 ? 'it' : 'them'}, the oldest for ${v.days} ${v.days === 1 ? 'day' : 'days'}, holding about ${v.bytes < 1024 ** 3 ? `${Math.round(v.bytes / 1024 ** 2)} MB` : gb(v.bytes)} of memory (${v.kinds.map((k) => `${k.what} ${k.times}`).join(', ')})`;
/**
 * Nothing says that a program was left: it costs a little each and fails nothing. 36 stand-in servers of tests ran in one
 * individual's container for up to 22 days, some 0.15 GB of their own between them, and were found from outside (31 Dec 2026).
 */
const leftovers: Measure<Leftovers> = {
  id: 'leftovers', what: 'programs left running',
  count: (src) => src.leftovers?.() ?? null,
  agent: (v) => (v.count === 0 ? '' : `${leftText(v)}. They are a day old and older, children of process 1, and none is a job of yours: \`ps -eo pid,ppid,etimes,rss,comm\` shows them, and \`readlink /proc/<pid>/cwd\` where each was started. `
    + 'Look at each and end by its pid what is left of work that is closed; leave what a kit or open work still uses, and what you cannot tell. Then find what started them and did not end them, and mend that where it is yours, or offer the mending where it is your species\'. Put both on your agenda'),
  owner: (v) => (v.count === 0 ? '' : leftText(v)),
  level: (v) => v.count,
};

// --- what the provider's filter would not take ---

export interface Refusals { times: number; freed: number; given: number; from: { tool: string; times: number }[] }
/** Whole conversations were refused for one text somebody else wrote (heart/aside.ts): where such texts come from is what the agent can change. */
const refusals: Measure<Refusals> = {
  id: 'refusals', what: 'what the provider\'s filter would not take',
  count: (src) => {
    const from = new Map<string, number>();
    const v = { times: 0, freed: 0, given: 0 };
    for (const e of src.notes([WITHHELD_KIND])) {
      if (e.type !== 'note' || Date.parse(e.ts) < src.at - 7 * DAY_MS) continue;
      const d = e.data as { what?: unknown; helped?: unknown; back?: unknown } | null;
      if (d?.helped === true) v.freed += 1;
      else if (Array.isArray(d?.back)) { if ((d as { broken?: unknown }).broken !== true) v.given += 1; }
      else if (Array.isArray(d?.what)) for (const w of d.what) { v.times += 1; from.set(String(w), (from.get(String(w)) ?? 0) + 1); }
    }
    return v.times === 0 ? null : { ...v, from: [...from].map(([tool, times]) => ({ tool, times })).sort((a, b) => b.times - a.times || a.tool.localeCompare(b.tool)).slice(0, 5) };
  },
  agent: (v) => `in the last week the provider's safety filter refused your whole conversation for something in it, and ${v.times} texts were left out to go on (${v.from.map((f) => `\`${f.tool}\` ${f.times}`).join(', ')}): `
    + 'read such reports in part, by a search for what you need, and not whole; decide whether a tool of yours should shorten them before you see them',
  owner: (v) => `${v.times} texts left out in a week (${v.from.map((f) => `${f.tool} ${f.times}`).join(', ')}); ${v.freed} times that helped, ${v.given} times it did not`,
  level: (v) => v.times,
};

// --- what it said too early ---

/** Of its messages in a week: in how many something had to be taken back because somebody asked, and in how many others it said so first. */
export interface TakenBacks { asked: number; self: number; last: { what: string; check: string; event: string }[] }
const BACK_SHOWN = 6;
/** One is chance: nothing is in common to it yet. */
const BACK_FEW = 2;
/** What it told people as so and had to take back (brain/taken-back.ts): what they had to ask for is asked of it, what it said of itself is shown beside it. */
const takenBack: Measure<TakenBacks> = {
  id: 'takenback', what: 'what it told people as so and had to take back',
  count: (src) => {
    const notes = src.notes([EPISODE_KIND, WITHDRAW_KIND]);
    // Of each stretch the memory that stands: one withdrawn, or formed anew since, says nothing any more.
    const standing = new Set([...remembered(notes).memories.values()].map((m) => m.id));
    if (standing.size === 0) return null;
    // By when it was said, not by when it was remembered.
    const back = notes.flatMap((e) => (e.type === 'note' && standing.has(e.id) ? (e.data as { takenBack?: TakenBack[] }).takenBack ?? [] : []))
      .filter((b) => Date.parse(b.at) >= src.at - 7 * DAY_MS && Date.parse(b.at) <= src.at).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    // Two mistakes in one message are one time that it spoke too early.
    const asked = new Set(back.filter((b) => b.by === 'asked').map((b) => b.event));
    const self = new Set(back.filter((b) => !asked.has(b.event)).map((b) => b.event));
    return { asked: asked.size, self: self.size, last: back.filter((b) => b.by === 'asked').slice(-BACK_SHOWN).map(({ what, check, event }) => ({ what, check, event })) };
  },
  agent: (v) => (v.asked < BACK_FEW ? '' : `in ${v.asked} messages of the last week you told somebody that something was so, done or enough, and that it was not came out only because they doubted it or asked again; in ${v.self} others you found it first and said so:\n`
    + v.last.map((b) => `- ${b.what} (\`${b.event}\`). What would have shown it: ${b.check}`).join('\n')
    + '\nLook at what these have in common, not at each: a lesson of one case does not reach the next. Decide on the one look you will take before you say such a thing, set it down as a lesson in words that hold for all of them, and put it in place of the narrow ones you hold. Where you cannot look, say that you did not'),
  owner: (v) => `in ${v.asked} messages of a week it took something back after being asked, in ${v.self} by itself`,
  level: (v) => Math.max(BACK_FEW, v.asked),
};

// --- what it writes again and again, and whether anything was looked at ---

/** What it wrote again and again and was not yet asked about, and how many such things there were in all when they were last counted. Nothing under `due` when it was asked within the day. */
export interface Repeated { all: number; due: Repeat[] }
/** Asked at most so often: a look at itself comes many times a day. */
const REPEATED_MS = 20 * 3_600_000;
const sayingOf = (r: Pick<Repeat, 'first' | 'was'>): string => `${r.first} ${r.was}`;
const dayOf = (ms: number): string => iso(ms).slice(0, 16).replace('T', ' ');

/**
 * A look at itself was taken of counts: tools, waits, failures, how it speaks. Nothing in it ever held what it had
 * written against the world, and the notes that are made again out of notes carried a mistake for as long as nobody
 * else saw it (brain/repeats-table.ts). Which of these things matters no count can say, so they are put before the
 * agent, few enough to be read, with when each was first written. One it was asked about comes again when it has
 * stood twice as long as then.
 */
const repeated: Measure<Repeated> = {
  id: 'repeated', what: 'things it writes again and again in its notes', paced: true,
  count: (src) => {
    // Asked is what stood in the count before a look at itself that was carried through.
    const asked = new Map<string, number>();
    let last = 0, counted: Repeated | undefined;
    for (const e of src.notes([WORKING_KIND, SELF_KIND])) {
      if (e.type !== 'note') continue;
      if (e.kind === WORKING_KIND) { counted = (e.data as { repeated?: Repeated } | null)?.repeated; continue; }
      if ((e.data as { seen?: Told } | null)?.seen?.repeated === undefined || !Array.isArray(counted?.due) || counted.due.length === 0) continue;
      last = Date.parse(e.ts);
      for (const r of counted.due) asked.set(sayingOf(r), last - r.since);
    }
    // Not counted again in between: what the last count found is said of the whole.
    if (src.at - last < REPEATED_MS) return { all: counted?.all ?? 0, due: [] };
    const all = src.repeats?.(src.at) ?? [];
    if (all.length === 0) return null;
    return { all: all.length, due: all.filter((r) => src.at - r.since >= 2 * (asked.get(sayingOf(r)) ?? 0)) };
  },
  agent: (v) => (v.due.length === 0 ? '' : `in your notes of the last week you wrote these things again and again, over most of a day at least and still in the last day. Each is given as you wrote it last, with when and in which note it was written first, and in how many notes and commitments it stands:\n`
    + v.due.map((r) => `- "${r.text}": since ${dayOf(r.since)} UTC (\`${r.first}\`), ${r.notes} notes${r.works === 0 ? '' : `, ${r.works} commitments, ${r.open} of them open`}`).join('\n')
    + '\nA thing written again was not looked at again: a note is made with the earlier ones in front of you, and a mistake in the first is in all of them. So go through these for the ones that say how something outside your notes stands, and that hold back or steer what you do: a setting, a permission, something out of reach, somebody\'s answer. '
    + 'Leave out rules you mean to keep, steps of a routine, and results of checks that you make anew each time. For each one left, three at most and those that hold back most first, say under Agenda that you will look at the thing itself, where it is set or can be tried, and not at a note of it; '
    + 'that where it proves wrong you will open the first note, to see how the mistake came about and what else you may be wrong in the same way; and that you will then take up what waited for it'),
  owner: (v) => `${v.all} things written again and again in its notes in a week${v.due.length === 0 ? '' : `, ${v.due.length} put before it to hold against the world`}`,
};

// --- what it took on, and what stands still ---

export interface Still { mark: string; text: string; next: string; raised?: string; since: number }
/** How many things stand still in all, since when the longest of them does, and those it was not yet asked about, or asked when they had stood half as long. */
export interface Stalled { at: number; all: number; longest: number; due: Still[] }
/** As long as somebody would wait before asking what became of it. */
const STILL_MS = 4 * 3_600_000;
/** Asked at most so often: each thing comes to stand at an hour of its own, and a look at itself for each would be most of a day. */
const STALLED_MS = 6 * 3_600_000;
const STALLED_SHOWN = 6;
const stillOf = (s: Pick<Still, 'mark' | 'since'>): string => `${s.mark} ${s.since}`;
const hours = (ms: number): string => { const h = Math.floor(ms / 3_600_000); return h < 48 ? `${h} h` : `${Math.floor(h / 24)} days`; };
const clipped = (said: string, most: number): string => { const line = said.replace(/\s+/g, ' ').trim(); return line.length <= most ? line : `${line.slice(0, most)}…`; };

/**
 * What was taken on for somebody and stands still: it waits for a thing that is to arrive by itself, no time is set to look
 * at it again, and what it waits for has not changed. One individual left a whole audit so for ten hours, its reason written in
 * its own task, and wrote to its owner three times of other things; the owner had to ask why it stood (1 Jan 2027). Whether
 * they know is not in any count, so the things are put before the agent with the reason it wrote down. Its own ideas nobody
 * waits for, what has a time to be looked at is looked at then, and what comes after another thing stands with that one.
 */
const stalled: Measure<Stalled> = {
  id: 'stalled', what: 'what it took on and stands still', paced: true,
  count: (src) => {
    if (src.open === undefined) return null;
    const { at, held } = src.open;
    // Since what it waits for was last other than it is: to be looked at and left as it was writes its state anew, and moves nothing.
    const waited = new Map<string, { next: unknown; since: string }>();
    const say = (id: string, work: { status?: unknown; next?: unknown } | undefined, since: string): void => {
      if (work?.status !== 'waiting') waited.delete(id);
      else if (waited.get(id)?.next !== work.next) waited.set(id, { next: work.next, since });
    };
    for (const e of src.notes([INTENTION_KIND, WORK_KIND])) {
      if (e.type !== 'note') continue;
      // What is taken on with its first state holds it in the same note, and a project's goal beside its step.
      if (e.kind === INTENTION_KIND) { for (const i of known([e]).intentions) say(i.id, i.work, e.ts); continue; }
      const d = e.data as { intention?: unknown; work?: { status?: unknown; next?: unknown } } | null;
      if (typeof d?.intention === 'string') say(d.intention, d.work, e.ts);
    }
    const still = held.flatMap((i): Still[] => {
      const w = i.work, since = Date.parse(waited.get(i.id)?.since ?? w?.at ?? '');
      if (i.waits || i.origin !== undefined || w?.status !== 'waiting' || w.checkAt !== undefined || w.after !== undefined || !(at - since >= STILL_MS)) return [];
      const raised = raisedBy(i);
      return [{ mark: i.mark, text: clipped(i.text, 200), next: clipped(w.next, 300), ...(raised === '' ? {} : { raised: clipped(raised, 120) }), since }];
    }).sort((a, b) => a.since - b.since);
    if (still.length === 0) return null;
    // Asked is what stood in the count before a look at itself that was carried through; one that moved since is another.
    const asked = new Map<string, number>();
    let last = 0, counted: Stalled | undefined;
    for (const e of src.notes([WORKING_KIND, SELF_KIND])) {
      if (e.type !== 'note') continue;
      if (e.kind === WORKING_KIND) { counted = (e.data as { stalled?: Stalled } | null)?.stalled; continue; }
      if ((e.data as { seen?: Told } | null)?.seen?.stalled === undefined || !Array.isArray(counted?.due) || counted.due.length === 0) continue;
      last = Date.parse(e.ts);
      for (const s of counted.due) asked.set(stillOf(s), last - s.since);
    }
    const due = at - last < STALLED_MS ? [] : still.filter((s) => at - s.since >= 2 * (asked.get(stillOf(s)) ?? 0));
    return { at, all: still.length, longest: still[0]!.since, due: due.slice(0, STALLED_SHOWN) };
  },
  agent: (v) => (v.due.length === 0 ? '' : `of what you took on, this stands still: it waits for something, no time is set to look at it again, and what it waits for has not changed. Each with what you wrote it waits for:\n`
    + v.due.map((s) => `- \`${s.mark}\` ${s.text}: for ${hours(v.at - s.since)}${s.raised === undefined ? '' : `, raised by ${s.raised}`}. Waits for: ${s.next}`).join('\n')
    + '\nLeave out what only watches for a thing that may never come. For each other one ask two things. Does whoever gave it to you know that it stands, what holds it, and what would move it? That a question was put to them does not tell them what waits for the answer. Where they do not know, say under Agenda that you will tell them, in one message for all that is theirs. '
    + 'And does all of it wait, or only a part? What does not hang on the answer goes on now. Where nobody was asked for what it waits for, the move is yours'),
  owner: (v) => `${v.all} ${v.all === 1 ? 'thing' : 'things'} it took on ${v.all === 1 ? 'stands' : 'stand'} still, the longest for ${hours(v.at - v.longest)}${v.due.length === 0 ? '' : `; put before it: ${v.due.map((s) => `${s.text} (waits for: ${clipped(s.next, 120)})`).join('; ')}`}`,
};

// --- how long since it looked at itself ---

export interface Unlooked { memories: number; days: number }
/** Asked for what was lived alone at most once in so many days, and when so many memories were formed. */
const UNLOOKED_DAYS = 1, UNLOOKED_MEMORIES = 6;
/**
 * The look at itself is taken when a measure is news, so once each had been told there was none: Kocia had none from 26 to
 * 30 Dec 2026, through 51 memories and 28 looks ahead, though of 65 things its looks had set down 60 were done. That it
 * has not looked is itself counted here, and is what brings it to look.
 */
const unlooked: Measure<Unlooked> = {
  id: 'unlooked', what: 'what it lived since it last looked at itself', paced: true,
  count: (src) => {
    const notes = src.notes([SELF_KIND, EPISODE_KIND]).filter((e) => e.type === 'note' && (e.kind === SELF_KIND || freshEpisode(e)));
    const at = notes.findLastIndex((e) => e.type === 'note' && e.kind === SELF_KIND);
    // One that never looked at itself is counted from its first memory.
    const from = notes[Math.max(at, 0)];
    if (from === undefined) return null;
    const memories = notes.slice(at + 1).filter((e) => e.type === 'note' && (e.data as { outcome?: unknown } | null)?.outcome !== 'quiet').length;
    return { memories, days: Math.floor(Math.max(0, src.at - Date.parse(from.ts)) / DAY_MS * 10) / 10 };
  },
  agent: (v) => (v.days < UNLOOKED_DAYS || v.memories < UNLOOKED_MEMORIES ? '' : `you formed ${v.memories} memories since you last looked at yourself, and most of what stands in your way no count shows: go through what you did in them, and decide what you would change`),
  owner: (v) => `${v.memories} memories in ${v.days} days since it last looked at itself`,
};

export const MEASURES: readonly Measure<never>[] = [tools, lessonsHeld, alone, woke, failures, changes, requests, waits, asked, brought, pastTheTools, voice, mechanics, byHand, repeated, stalled, unlooked, takenBack, refusals, ...standings, room, leftovers, spend] as unknown as readonly Measure<never>[];

/** What was counted, by the measure's key: what the look ahead leaves in its note. */
export type Measured = Record<string, unknown>;

/** What there was to tell the agent of itself, by name, and how high each stood. */
export type Told = Record<string, number>;
/** A thing told before is told as news again when it stands this many times as high. */
const MUCH_WORSE = 2;
/**
 * What is new in `told` against what the agent already looked at: the look at itself is taken for these alone. A
 * measure that is merely still bad is not news: one always was, and every look turned to the agent itself.
 */
export const freshOf = (told: Told, seen: Told | null): string[] =>
  Object.keys(told).filter((id) => seen?.[id] === undefined || (MEASURES as unknown as readonly Measure[]).some((m) => m.id === id && m.paced) || told[id]! >= MUCH_WORSE * seen[id]! && told[id]! > 0);

/**
 * Every measure counted and put in words for the agent. A measure that cannot be counted is left
 * out and said so on the error stream; the others are not lost for it.
 */
export function measure(src: Source, list: readonly Measure<never>[] = MEASURES): { counted: Measured; text: string; told: Told; each: Record<string, string> } {
  const counted: Measured = {};
  const told: Told = {};
  const each: Record<string, string> = {};
  const said: string[] = [];
  for (const m of list as unknown as readonly Measure[]) {
    try {
      const value = m.count(src);
      if (value === null) continue;
      counted[m.id] = value;
      const text = m.agent(value, src).trim();
      if (text === '') continue;
      said.push(each[m.id] = `${text[0]!.toUpperCase()}${text.slice(1).replace(/\.$/, '')}.`);
      if (m.aside !== true) told[m.id] = m.level?.(value) ?? 1;
    } catch (err) {
      console.error(`[memory] the measure ${m.id} was not counted for the look ahead: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { counted, text: said.join(' '), told, each };
}

/** The same counts as the owner is shown them, one line a measure, from the note the look ahead left: empty for a note that holds none. */
export function ownerLines(counted: unknown, list: readonly Measure<never>[] = MEASURES): { id: string; what: string; text: string }[] {
  if (typeof counted !== 'object' || counted === null) return [];
  const lines: { id: string; what: string; text: string }[] = [];
  for (const m of list as unknown as readonly Measure[]) {
    const value = (counted as Measured)[m.id];
    if (value === undefined || value === null) continue;
    try { const text = m.owner(value); if (text !== '') lines.push({ id: m.id, what: m.what, text }); } catch { /* a note of an older shape: passed over */ }
  }
  return lines;
}
