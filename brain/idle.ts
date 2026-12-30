import type { JournalEvent } from './journal';

// Counted here, apart from the agenda that reads it (brain/agenda.ts), so that the table kept of it (brain/frame-table.ts) needs nothing else.

/**
 * How many of the latest clock ticks in a row ended with nothing done: no tool was called between
 * the tick and whatever arrived next. A tick still being answered is not counted.
 */
export function idleTicks(events: JournalEvent[]): number {
  const state = idleStart();
  for (const e of events) idleStep(state, e);
  return idleOf(state);
}

/**
 * That a tick was due and not given, because it would have put the same question to an agent that had just answered it
 * with nothing (`silentSince` in brain/agenda.ts). It came to nothing like the ticks before it and is counted with them,
 * for the pace of the clock and for the look ahead; no model was asked.
 */
export const TICK_HELD_KIND = 'clock.held.v1';
/** Whether an event is of the clock: a tick, or one held back. */
export const ofClock = (e: JournalEvent): boolean => (e.type === 'stimulus' && e.source === 'clock') || (e.type === 'note' && e.kind === TICK_HELD_KIND);

/** What counting idle ticks holds between two events: the ticks that ended idle since one that did not, and how the latest thing that arrived is being answered. */
export interface IdleState { ended: number; clock: boolean; worked: boolean; answered: boolean }
export const idleStart = (): IdleState => ({ ended: 0, clock: false, worked: false, answered: false });

/** Takes one more event in; true when the state changed. */
export function idleStep(state: IdleState, e: JournalEvent): boolean {
  return idleTake(state, e.type, e.type === 'assistant' && Array.isArray(e.toolCalls) && e.toolCalls.length > 0, ofClock(e));
}

/** The same from what the step reads of an event: its type, whether it is a reply that called a tool, and whether it is of the clock (`ofClock`). */
export function idleTake(state: IdleState, type: string, calls: boolean, clock: boolean): boolean {
  if (type === 'assistant') {
    const worked = state.worked || calls;
    if (state.answered && worked === state.worked) return false;
    state.answered = true;
    state.worked = worked;
    return true;
  }
  const held = type === 'note' && clock;
  if (type !== 'stimulus' && !held) return false;
  // What arrived before is over: a tick that was worked on ends the run of idle ones, one only answered adds to it.
  if (state.clock) state.ended = state.worked ? 0 : state.ended + (state.answered ? 1 : 0);
  if (held) state.ended += 1;
  state.clock = clock && !held;
  state.worked = false;
  state.answered = false;
  return true;
}

export const idleOf = (state: IdleState): number => (state.clock && state.worked ? 0 : state.ended + (state.clock && state.answered ? 1 : 0));

/** The mark a report to the owner carries, so that it is known to have been made (`reportAsk` in brain/agenda.ts): `R` and the day. */
export const REPORT_MARK = /\bR\d{8}\b/;

export const SUBAGENT_KIND = 'body.subagent.v1';
/** What a glance decided, of which overheard notes, and what it cost (heart/glance.ts). */
export const GLANCE_KIND = 'chat.glance.v1';
/** How a trouble somebody brought stands, as the part that does not let go of it thought, and what the thought cost (heart/hold.ts). */
export const HELD_KIND = 'heart.held.v1';

/**
 * What counting the cost of the agent's own time holds between two events: whether the turn being
 * lived is time of its own, the subagents started in such turns that have not ended, and the marks
 * of the commitments the agent proposed by itself, by which a reminder of one is known to be its
 * own time too. `marks` came later: a state kept from before it reads as one with none.
 */
export interface OwnState { own: boolean; started: string[]; marks?: string[] }
export const ownStart = (): OwnState => ({ own: false, started: [], marks: [] });

/** The most marks of its own commitments that are held: the newest, which are the ones a reminder can still name. */
const OWN_MARKS = 256;
/** Billed attempts that neither complete a reflection nor acknowledge a review. */
export const LOOK_ATTEMPT_KIND = 'agenda.look.attempt.v1';
/** The notes of what the agent asks of its model with nobody asking it to: a memory formed, memories made into one, lessons made into one, a lesson held against those there are, the judge of what is the same, the owner's word held against the rules carried, a look ahead, a thought about a trouble that is held. */
const UNASKED_NOTES: readonly string[] = ['memory.episode.v1', 'memory.recovery-failed.v1', 'memory.merge.v1', 'memory.lesson.looked.v1', 'memory.lesson.weighed.v1', 'memory.identity.v1', 'memory.against.v1', 'memory.reflection.v1', 'agenda.self.v1', LOOK_ATTEMPT_KIND, HELD_KIND];
/** The note of what a turn left behind (brain/agenda.ts). It belongs to the turn it settles: the agent's own time when that turn was. */
const SETTLE_NOTE = 'memory.settle.v1';
/** The mark of an intention as the agent is shown it: `markOf` in brain/known.ts, said again here so that this file needs nothing else. */
export const intentionMark = (id: string): string => `I${id.replace(/[^0-9a-zA-Z]/g, '').slice(0, 8)}`;

/** A count of tokens as the journal has it, whole: what is no finite number, or is under nothing, counts for nothing. */
export const tokenCount = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0);
export const usageOf = (usage: unknown): number => {
  const u = (typeof usage === 'object' && usage !== null ? usage : {}) as { input?: unknown; output?: unknown };
  return tokenCount(u.input) + tokenCount(u.output);
};

/**
 * Takes one more event in. Returns the tokens it spent in time of the agent's own, 0 for anything
 * else. Its own time is everything it asks of its model that nobody asked of it:
 * - a reply in a turn the clock began, or one begun by a reminder of a commitment the agent itself
 *   proposed (`ownWake` in brain/agenda.ts reads the same from what is known);
 * - a subagent started in such a turn, counted when it ends;
 * - a memory formed, memories made into one, the question of what is the same, a look ahead, and a
 *   thought about a trouble that is held: these are asked between turns, whoever spoke last;
 * - what such a turn of its own left behind, when it is settled. The settling of a turn somebody
 *   else began is part of answering them, and is not counted.
 */
export function ownStep(state: OwnState, e: JournalEvent): number {
  if (e.type === 'stimulus') {
    const mark = e.source === 'work' ? /^Resume (I[0-9a-zA-Z]{4,12})\b/.exec(e.text)?.[1] : undefined;
    state.own = e.source === 'clock' || (mark !== undefined && (state.marks ?? []).includes(mark));
    return 0;
  }
  if (state.own && e.type === 'assistant' && e.usage !== undefined) return usageOf(e.usage);
  if (e.type !== 'note' || typeof e.data !== 'object' || e.data === null) return 0;
  if (e.kind === SUBAGENT_KIND) {
    const d = e.data as { name?: unknown; state?: unknown; usage?: { input?: unknown; output?: unknown } };
    if (typeof d.name !== 'string') return 0;
    if (d.state === 'running' || d.state === 'queued') { if (state.own && !state.started.includes(d.name)) state.started.push(d.name); }
    else if (d.state === 'ended' && state.started.includes(d.name)) {
      state.started = state.started.filter((name) => name !== d.name);
      return usageOf(d.usage);
    }
    return 0;
  }
  const d = e.data as { usage?: unknown; origin?: unknown; unsure?: unknown; intention?: unknown };
  // An idea of its own is its own to act on once it is sure, or once the owner allowed it.
  const mine = e.kind === 'memory.intention.v1' && d.origin === 'own' && d.unsure !== true ? intentionMark(e.id)
    : e.kind === 'memory.intention.allowed.v1' && typeof d.intention === 'string' ? intentionMark(d.intention) : undefined;
  if (mine !== undefined && !(state.marks ??= []).includes(mine)) state.marks = [...state.marks, mine].slice(-OWN_MARKS);
  if (UNASKED_NOTES.includes(e.kind) || (state.own && e.kind === SETTLE_NOTE)) return usageOf(d.usage);
  return 0;
}
