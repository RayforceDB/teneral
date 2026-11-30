import { fromOwner } from './owned';
import type { JournalEvent } from './journal';
import { stemNote } from './stemnote';

// An episode is a stretch of the journal that belongs together: what was asked, what was done
// about it, how it ended. It is the unit the agent remembers by. Where one ends and the next
// begins is decided here by rules, never by a model, so the same journal always gives the same
// episodes and a store built from it can be built again.
//
// A boundary is placed where nothing is in progress: before something that asks for a turn (a
// stimulus, or a note of the stem), at a moment when no turn is owed. A question and its answer
// are then never on two sides of one. An agent that is never idle would give one episode without
// end that way, too large to remember in one piece, so an episode past twice the size limit is
// also cut in the middle of a turn, between two rounds of it. Even then a tool call and its
// result stay together.

/** Silence longer than this, before something new arrives, ends an episode. */
export const GAP_MS = 30 * 60_000;
/** An episode that has grown past this many characters ends at the next quiet moment. */
export const EPISODE_CHARS = 60_000;
/** Past this many it ends at the next round of the turn in progress, quiet or not. */
export const EPISODE_HARD_CHARS = 2 * EPISODE_CHARS;
/** Below this many characters said by the agent, with no tool used and no word from the owner, nothing happened worth remembering. */
export const THIN_CHARS = 200;
/** And this many characters said to it by others, before the stretch is something it was told: a paragraph, not a line with its label. */
export const HEARD_CHARS = 1000;

/** Why an episode began where it did. `start`: nothing unremembered came before it. `kept`: a span that was remembered before and is not cut again. */
export type Boundary = 'start' | 'gap' | 'generation' | 'size' | 'kept';
// `size` covers both limits: the reader of an episode does not need to know which one ended the one before.

export interface Episode {
  /** The id of its first event: the episode's own name, the same for as long as the journal lasts. */
  id: string;
  /** Positions in the events it was cut from: `from` is its first event, `to` the one after its last. */
  from: number;
  to: number;
  /** The ids and times of its first and last events. */
  first: string;
  last: string;
  start: string;
  end: string;
  /** What its events count for against a request, roughly. */
  chars: number;
  why: Boundary;
  /** Whether another episode begins after it. The last one is still being lived and is never closed. */
  closed: boolean;
}

/** A stretch that was already remembered, or given up on: its first and last event ids. It stays one episode whatever the rules say now. */
export interface Span {
  from: string;
  to: string;
}

const asText = (value: unknown): string => (typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value) ?? '');

/** Whether `e` is of a call a script made (body/script.ts), not of a call of a reply. */
export const inner = (e: JournalEvent): boolean => (e.type === 'tool.intent' || e.type === 'tool.result') && typeof (e as { within?: unknown }).within === 'string';

/** What one event counts for: the text a request would carry for it. Records nobody is shown count nothing. */
export function eventChars(e: JournalEvent): number {
  const r = e as { text?: unknown; toolCalls?: unknown; output?: unknown };
  // What a script was returned is the script's: no request carries it.
  if (inner(e)) return 0;
  switch (e.type) {
    case 'stimulus': return asText(r.text).length;
    case 'assistant': return asText(r.text).length + (Array.isArray(r.toolCalls) && r.toolCalls.length > 0 ? JSON.stringify(r.toolCalls).length : 0);
    case 'tool.result': return asText(r.output).length;
    default: return stemNote(e)?.length ?? 0;
  }
}

/** An output of a tool no longer than this is shown whole for as long as it is shown; a longer one, once it is old, by its beginning and its end (brain/memory.ts). */
export const RESULT_WHOLE = 2_000;
export const RESULT_HEAD = 600;
export const RESULT_END = 400;
/** What an old output counts for where it is shown by its beginning and its end: those, and the line between them. */
const RESULT_SHORT = RESULT_HEAD + RESULT_END + 180;

/**
 * What one event counts for once it is old: as `eventChars`, but a long output of a tool counts
 * for what is still shown of it. It is a property of the event alone, so how much of a journal
 * lies before any point of it is a sum that never changes as the journal grows: what the places
 * where a request is cut are measured by (brain/logbook.ts).
 */
export function shownChars(e: JournalEvent): number {
  const chars = eventChars(e);
  return e.type === 'tool.result' && chars > RESULT_WHOLE ? RESULT_SHORT : chars;
}

/** Whether `e` asks for a turn: the only kind of event an episode may begin with. */
const asks = (e: JournalEvent): boolean => e.type === 'stimulus' || stemNote(e) !== null;

/** Milliseconds between two journal times; 0 when either cannot be read, so a damaged time never cuts an episode. */
function between(earlier: string, later: string): number {
  const ms = Date.parse(later) - Date.parse(earlier);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * What the cutting of episodes reads of an event, and nothing more: no text. A journal is cut by
 * these alone, so what cuts it need not hold the events themselves (brain/memory-table.ts keeps
 * only these, and only of the stretch that is not remembered yet).
 */
export interface Slim {
  id: string;
  ts: string;
  type: string;
  /** `eventChars` of it. */
  chars: number;
  /** `shownChars` of it. */
  shown: number;
  /** How many calls a reply made. */
  calls: number;
  /** Whether it asks for a turn. */
  asks: boolean;
  /** Whether it is a tick of the clock. */
  clock: boolean;
}

export function slimOf(e: JournalEvent): Slim {
  const calls = e.type === 'assistant' ? (e as { toolCalls?: unknown }).toolCalls : undefined;
  // A result a script was given answers no call of the reply: the rule that counts those must not take it for one.
  return { id: e.id, ts: e.ts, type: inner(e) ? `${e.type}.inner` : e.type, chars: eventChars(e), shown: shownChars(e), calls: Array.isArray(calls) ? calls.length : 0, asks: asks(e), clock: e.type === 'stimulus' && (e as { source?: unknown }).source === 'clock' };
}

/**
 * What cutting by the rules holds between two events. A boundary is decided at the event an
 * episode begins with and is never moved afterwards, so a journal can be cut as it grows, with
 * nothing kept of what lies before the episode being read.
 */
export interface RuleState {
  /** How many events the episode being read has. */
  size: number;
  chars: number;
  /** Whether a turn is owed after the events read so far: the same reading as `needsTurn` in brain/memory.ts. */
  owed: boolean;
  /** Calls of the latest reply that have no result yet. A new reply means the round before it is over, answered or not. */
  pending: number;
  /** Whether the episode being read has anything in it that the agent was shown. */
  begun: boolean;
  /**
   * The time of the last event that was part of the conversation: something said to the agent, a
   * reply, a tool's call or result, the owner stopping a turn. Silence is measured from here.
   * Not from the last line of the journal: the body's own records (a memory formed at rest, a
   * sensor's cursor every few minutes) are written all through a silence, and measured from them
   * no silence would ever be long enough to end an episode.
   */
  before: string;
}

export const ruleStart = (): RuleState => ({ size: 0, chars: 0, owed: false, pending: 0, begun: false, before: '' });

/** Takes the next event in. Returns why an episode begins with it, or null when it goes with the one being read. */
export function ruleStep(state: RuleState, e: Slim): Boundary | null {
  let reason: Boundary | null = null;
  // An episode begins with something said to the agent. Records nobody is shown, such as the notes of its own
  // memory, may lie before that; they are no episode of their own and go with the one that follows.
  if (state.size > 0 && state.begun) {
    const quiet = e.asks && !state.owed;
    const betweenRounds = e.type === 'assistant' || (e.asks && state.pending <= 0);
    reason = !quiet ? (betweenRounds && state.chars >= EPISODE_HARD_CHARS ? 'size' : null)
      : e.type === 'generation.promoted' || e.type === 'generation.rolledback' ? 'generation'
      : between(state.before, e.ts) > GAP_MS ? 'gap'
      : state.chars >= EPISODE_CHARS ? 'size'
      : null;
    if (reason !== null) {
      state.size = 0;
      state.chars = 0;
      state.begun = false;
    }
  }
  state.size += 1;
  if (e.asks || e.type === 'assistant' || e.type.startsWith('tool.') || e.type === 'turn.interrupted') state.before = e.ts;
  if (e.asks || e.type === 'assistant') state.begun = true;
  state.chars += e.chars;
  if (e.type === 'assistant') {
    state.pending = e.calls;
    state.owed = state.pending > 0;
  } else if (e.type === 'tool.result') state.pending -= 1;
  else if (e.type === 'turn.interrupted') state.owed = false;
  else if (e.asks) state.owed = true;
  return reason;
}

/**
 * The journal as episodes, in order, covering every event exactly once.
 *
 * `kept` names the stretches that were remembered already (brain/sleep.ts journals them). Each is
 * given back as it was, so changing a rule here never cuts through something that has a memory;
 * the rules only decide what comes after the last of them. A span whose events cannot be found is
 * passed over.
 */
export function episodesOf(events: Slim[], kept: Span[] = []): Episode[] {
  const at = new Map(events.map((e, i) => [e.id, i]));
  const out: Episode[] = [];
  const push = (from: number, to: number, why: Boundary): void => {
    if (to <= from) return;
    let chars = 0;
    for (let i = from; i < to; i++) chars += events[i]!.chars;
    const first = events[from]!;
    const last = events[to - 1]!;
    out.push({ id: first.id, from, to, first: first.id, last: last.id, start: first.ts, end: last.ts, chars, why, closed: true });
  };

  // What was remembered comes first and is contiguous from the journal's start; anything out of order is dropped.
  let next = 0;
  for (const span of kept) {
    const from = at.get(span.from);
    const to = at.get(span.to);
    if (from === undefined || to === undefined || from !== next || to < from) continue;
    push(from, to + 1, 'kept');
    next = to + 1;
  }

  let from = next;
  let why: Boundary = 'start';
  const rules = ruleStart();
  for (let i = next; i < events.length; i++) {
    const reason = ruleStep(rules, events[i]!);
    if (reason !== null) {
      push(from, i, why);
      from = i;
      why = reason;
    }
  }
  push(from, events.length, why);
  // The last one is where the agent is now, unless it is a remembered span with nothing after it.
  const last = out.at(-1);
  if (last !== undefined && last.why !== 'kept') last.closed = false;
  return out;
}

/** The same for whole events: see `episodesOf`. */
export function episodes(events: JournalEvent[], kept: Span[] = []): Episode[] {
  return episodesOf(events.map(slimOf), kept);
}

/**
 * Whether nothing happened in these events that is worth a memory: the owner said nothing, no
 * tool was used, all the agent said fits in a line or two, and nobody else said much to it
 * either. A clock tick answered with "nothing to do" is the usual case. Such an episode is
 * recorded as quiet without asking a model, which would otherwise be asked to remember nothing
 * and might invent something.
 *
 * What others said counts by a measure of its own. A line overheard in a chat and passed over is
 * still nothing; a letter from a peer, answered "Noted.", is something the agent was told, and
 * recorded as quiet it would be shown as nothing for good. What the clock and the body's own
 * senses say (a tick, a job that ended) is not anyone's word and counts for nothing here.
 */
export function thin(events: JournalEvent[]): boolean {
  let said = 0;
  let heard = 0;
  for (const e of events) {
    if (e.type === 'stimulus' && fromOwner(e.source)) return false;
    if (e.type === 'stimulus' && typeof e.source === 'string' && e.source.startsWith('agent:')) heard += asText(e.text).trim().length;
    if (e.type === 'tool.intent' || e.type === 'tool.result') return false;
    if (e.type === 'assistant') {
      const r = e as { text?: unknown; toolCalls?: unknown };
      if (Array.isArray(r.toolCalls) && r.toolCalls.length > 0) return false;
      said += asText(r.text).trim().length;
    }
  }
  return said < THIN_CHARS && heard < HEARD_CHARS;
}
