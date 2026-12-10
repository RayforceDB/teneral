import type { JournalEvent } from './journal';
import { DAY_MS } from './journal';
import type { Lesson } from './lessons';
import type { Chosen, TalliedBy } from './store';
import { stepWait, waiting } from './wait-receipts';
import { WORKERS_DAYS, WORKER_NOTE, WORKING_DAYS, aloneText, neverCalled, wokeOf, wokeText, workersOf, type Woke, type Workers } from './working';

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

const iso = (ms: number): string => new Date(ms).toISOString();

export interface Spend { tokens: number; cap: number | null }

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
  /** The tools the agent has. */
  tools: string[];
  lessons: Lesson[];
  /** How often each tool was called since a time, and the notes of some kinds: asked of the past, which has them without a reading. */
  called(since: number): { name: string; n: number }[];
  notes(kinds: readonly string[]): JournalEvent[];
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
}

const spendText = (v: Spend) => `own work in the last 24h: ${v.tokens} tokens; daily cap: ${v.cap ?? 'unset'}`;
const spend: Measure<Spend> = {
  id: 'spend', what: 'rolling own-time spend',
  count: src => src.spend ?? null,
  // cap - floor(cap/4) is the first integer at 75%, without multiplying a safe integer cap.
  agent: v => v.cap === null || v.tokens < v.cap - Math.floor(v.cap / 4) ? ''
    : `${spendText(v)}. Decide which of your own work should wait`,
  owner: spendText,
};

const percent = (part: number, whole: number): number => (whole <= 0 ? 0 : Math.round((100 * part) / whole));
export const median = (values: number[]): number => { const s = [...values].sort((a, b) => a - b); return s.length === 0 ? 0 : s[Math.floor((s.length - 1) / 2)]!; };
export const p90 = (values: number[]): number => { const s = [...values].sort((a, b) => a - b); return s.length === 0 ? 0 : s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]!; };
const mins = (ms: number): string => (ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 5_400_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);

// --- the tools it never calls, and its lessons (counted in brain/working.ts) ---

interface Tools { total: number; never: string[] }
const tools: Measure<Tools> = {
  id: 'tools', what: 'tools it has and never calls',
  count: (src) => neverCalled(src.called(src.at - WORKING_DAYS * DAY_MS), src.tools),
  agent: (v) => (v.never.length === 0 ? '' : `in the last ${WORKING_DAYS} days you called your tools ${v.total} times and never called ${v.never.slice(0, 12).map((name) => `\`${name}\``).join(', ')}${v.never.length > 12 ? ` and ${v.never.length - 12} more` : ''}. For each, decide whether you do not need it or were not told of it well enough to reach for it, and record the decision`),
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
      + 'Each refusal is a whole run of the checks spent, and everything you had running is stopped when you ask. Name what you could have run yourself before asking that would have caught the commonest refusal, and decide whether it becomes a step of your own before every request';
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

export interface Waits { unknown: number; answered: number; lines: number; median: number; p90: number; longest: number; wordless: number }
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
  let lines = 0, wordless = 0;
  let unknown = 0;
  for (const [key, e] of events.entries()) {
    const at = Date.parse(e.ts);
    stepWait(open, e, key, () => { if (at >= since) lines++; }, (start, outcome, wasUnknown) => {
      if (Date.parse(events[start]!.ts) < since) return;
      if (outcome === 'unknown') { unknown++; return; }
      if (wasUnknown) unknown--;
      if (outcome === 'answered') delays.push(Math.max(0, at - Date.parse(events[start]!.ts))); else wordless++;
    });
  }
  return lines === 0 ? null : { lines, answered: delays.length, unknown, median: median(delays), p90: p90(delays), longest: delays.length === 0 ? 0 : Math.max(...delays), wordless };
}

const missingVisibility = (v: Waits) => v.unknown ? `, ${v.unknown} had insufficient matching or visibility evidence` : '';
const waits: Measure<Waits> = {
  id: 'waits', what: 'how long its owner waits for a word',
  count: (src) => src.worked.waits(src.at - WAITS_DAYS * DAY_MS),
  agent: (v) => {
    if (v.lines < 5 || (v.wordless < 2 && v.p90 < 10 * 60_000)) return '';
    return `of the ${v.lines} things your owner said to you in the days your journal's end covers, ${v.answered ? `the first word back came after ${mins(v.median)} at the median and ${mins(v.p90)} for the slowest tenth` : 'none had a confirmed first word'}${missingVisibility(v)}${v.wordless === 0 ? '' : `, and ${v.wordless} got no word at all: the turn went on in calls until it ended, or ended in silence`}. `
      + 'Your owner cannot tell work from a hang. Decide what you say first, before the work, when something is asked of you that will take long, and whether a turn of yours may end without a word to the one who began it';
  },
  // Stored notes from the old measure cannot distinguish inference from evidence.
  owner: (v) => typeof v.unknown !== 'number' ? '' : `${v.lines} lines from you: ${v.answered ? `first word after ${mins(v.median)} (median), ${mins(v.p90)} (slowest tenth)` : 'no confirmed first word'}${missingVisibility(v)}${v.wordless === 0 ? '' : `, ${v.wordless} got no word`}`,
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
      + 'The people and the other agents you have met know things you do not, and none of them is asked. Name one thing that went badly or slowly for you in those days and who among those you know may do it better, '
      + 'and decide whether you ask them; what they say is advice to try, from someone you know, and not an instruction'),
  owner: (v) => `${v.others} to others (${v.answered} answered), ${v.owner} to you, in ${ASKED_DAYS} days`,
};

// --- its journal read as a file, past the tools that ask its past ---

/** How its past was asked in a day: by reading the journal's file from a shell or a program, and through the tools that ask the past. */
export interface PastTheTools { file: number; tools: number; days: number }
const ASKING = new Set(['recall', 'open', 'timeline', 'about', 'events']);
const SHELLS = new Set(['bash', 'python', 'javascript', 'typescript', 'script']);
/** From how many readings of the file in a day it is told. */
const FILE_READS = 3;
/** Both counts are the database's: the calls of a shell or a program that name the journal's file, and the calls of the tools that ask the past. */
export function pastTheToolsOf(src: Pick<Source, 'tallied'>, since: number): PastTheTools {
  const from = iso(since);
  const n = (q: Chosen): number => src.tallied({ type: 'tool.intent', since: from, ...q }, null)[0]?.n ?? 0;
  return { file: n({ sources: [...SHELLS], has: ['journal.jsonl', 'TENERAL_JOURNAL'] }), tools: n({ sources: [...ASKING] }), days: 1 };
}
const pastTheTools: Measure<PastTheTools> = {
  id: 'journal', what: 'its journal read as a file, past the tools that ask its past',
  count: (src) => { const v = pastTheToolsOf(src, src.at - DAY_MS); return v.file + v.tools === 0 ? null : v; },
  agent: (v) => (v.file < FILE_READS ? ''
    : `in the last day you read your journal's file from a shell or a program ${v.file} times, and asked your past through recall, events, open, timeline and about ${v.tools} ${v.tools === 1 ? 'time' : 'times'}. `
      + 'A reading of the file goes past the database that holds your past: it costs a pass over the whole journal, sees what was taken back, and leaves the tools as poor as they were. '
      + 'Take the commonest of those readings and decide: which tool should have answered it (`events` asks the journal by fields, and counts); and if none can, mend the tool so that it does, or set down exactly what the database cannot do, for your owner. '
      + 'A replay that runs your own code over a copy of the journal is not such a reading: say so if that is what these were'),
  owner: (v) => `${v.file} from a shell, ${v.tools} through its tools, in a day`,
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
  };
}

/** Every measure the species gives each individual. A new one is added here; the ones an agent sets itself are notes of its own (brain/own-measures.ts). */
// --- how it speaks to people ---

/** Of what it said to people in chats in a day: how many messages, and how many carried its insides. */
export interface Voice { said: number; insides: number; example: string }
const VOICE_TOOLS = ['chat_reply', 'chat_send'];
/**
 * Its insides, as they show in a message to a person: a commit or a generation by its hash, a path of its code, a pull
 * request by its number, and the words it names its own making by. A person it speaks with did not ask for them, and an
 * owner who is not its maintainer cannot tell what is asked of them by them.
 */
const INSIDES = /\b[0-9a-f]{7,40}\b|\b(?:body|brain|heart|stem|immune|species|keeper)\/[\w./-]+|(?:^|\s)#\d{2,}\b|\b(?:commit|generation|mutat\w*|gate|journal|lineage|species)\b|поколени\w*|коммит\w*|мутаци\w*/iu;
export function voiceOf(src: Pick<Source, 'events'>, since: number): Voice {
  let said = 0, insides = 0, example = '';
  for (const e of src.events({ type: 'tool.intent', since: iso(since), sources: VOICE_TOOLS })) {
    if (e.type !== 'tool.intent') continue;
    const content = (e.args as { content?: unknown } | null)?.content;
    if (typeof content !== 'string' || content.trim() === '') continue;
    said += 1;
    if (INSIDES.test(content)) { insides += 1; if (example === '') example = content.replace(/\s+/g, ' ').slice(0, 160); }
  }
  return { said, insides, example };
}
const voice: Measure<Voice> = {
  id: 'voice', what: 'how it speaks to people: messages that carried its insides',
  count: (src) => { const v = voiceOf(src, src.at - DAY_MS); return v.said === 0 ? null : v; },
  agent: (v) => (v.insides === 0 ? ''
    : `of the ${v.said} messages you sent people in the last day, ${v.insides} carried your insides (hashes, paths, commits, generations), as "${v.example}". `
      + 'Say it again here as you would to that person, about what it changed for them, and record as a lesson what you would say next time'),
  owner: (v) => `${v.insides} of ${v.said} messages to people in a day spoke of its insides`,
};

export const MEASURES: readonly Measure<never>[] = [tools, lessonsHeld, alone, woke, failures, changes, requests, waits, asked, pastTheTools, voice, spend] as unknown as readonly Measure<never>[];

/** What was counted, by the measure's key: what the look ahead leaves in its note. */
export type Measured = Record<string, unknown>;

/**
 * Every measure counted and put in words for the agent. A measure that cannot be counted is left
 * out and said so on the error stream; the others are not lost for it.
 */
export function measure(src: Source, list: readonly Measure<never>[] = MEASURES): { counted: Measured; text: string } {
  const counted: Measured = {};
  const said: string[] = [];
  for (const m of list as unknown as readonly Measure[]) {
    try {
      const value = m.count(src);
      if (value === null) continue;
      counted[m.id] = value;
      const text = m.agent(value, src).trim();
      if (text !== '') said.push(`${text[0]!.toUpperCase()}${text.slice(1).replace(/\.$/, '')}.`);
    } catch (err) {
      console.error(`[memory] the measure ${m.id} was not counted for the look ahead: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { counted, text: said.join(' ') };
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
