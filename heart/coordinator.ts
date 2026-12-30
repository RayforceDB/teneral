import { followUps, toAsk } from '../brain/agenda';
import { type Known } from '../brain/known';
import { fromOwner } from '../brain/owned';
import { PAIRED_SOURCE } from '../brain/owners';
import { QUIET_REPLY, ROUND_LIMIT_REPLY } from '../brain/quiet';
import type { JournalEvent } from '../brain/journal';
import { type Stimulus } from '../body/sensors';

// The heart decides what happens between turns. Two rules shape it.
//
// What a turn leaves behind is settled at once, while it is fresh: one short request that asks
// what remains of the work, queues the step that can be taken now and records what waits
// (`settle` in brain/agenda.ts). That is the end of the turn's own work, not housekeeping.
//
// What the agent waits for is looked for here too, and nowhere else: a job it left running that
// has ended, a time it set itself to look again, a step that is ready to be taken up. The heart
// asks whether one has come (`arrived`) after every turn and at every wake, and says how long the
// body may sleep before one can (`waitFor`). No sensor keeps a timer of its own for any of it.
//
// The clock is here as well: a tick, which offers the agenda as time of the agent's own, is one
// more thing the heart chooses at rest when it is due (`tick`). So every turn the agent begins
// without being spoken to is begun in this file.
//
// Everything else the agent does for itself waits for rest: forming memories, making them into
// wider ones, looking ahead, and the clock's ticks that offer time of its own. Rest begins when
// the owner has said nothing for a while. Until then nothing of the agent's own stands between
// the owner and an answer, and nothing of it is paid for in the middle of a conversation.

export type Beat = 'turn' | 'reflect' | 'hold' | 'remember' | 'pulse' | 'wake' | 'glance' | 'wait';
export interface HeartState { look: boolean; pulse: boolean }
export const heartCommand = (line: string): boolean => line.trim() === '/heart';

/** How long after the owner's last word rest begins, unless the owner sets TENERAL_REST_MINUTES. */
export const REST_MINUTES = 10;
/** This many episodes waiting to be remembered are remembered without waiting for rest: memory must not fall behind a long conversation. */
const BACKLOG = 4;
/** Never asked again sooner than this: a time already past that nothing takes up must not spin the body. */
const LOOK_FLOOR_MS = 1000;
/** How long before a tick that was due and not given is asked for again. */
const TICK_AGAIN_MS = 60_000;
/** The agent's own tools for its agenda: a turn that used one has kept its own account. */
const AGENDA_TOOLS = new Set(['work', 'intend', 'done', 'allowed']);

/**
 * Milliseconds until rest begins: 0 when the agent is at rest. The owner's last word is what
 * counts, on whatever channel it came; other people's messages and the agent's own turns do not
 * put rest off, or a busy inbox would mean it never remembers anything.
 */
export function restInOf(owner: string, now: number, restMs: number): number {
  return owner === '' ? 0 : Math.max(0, Date.parse(owner) + restMs - now);
}

/**
 * Whether the turn that has just ended is worth settling. Not a turn of the agent's own time,
 * which is told what to do with its agenda already. Not one the owner stopped, one that ended
 * with nothing to say (unless it worked for the owner, whom it answers in a chat by a tool), or one that only talked with someone who is not the owner. And not one in
 * which the agent kept its agenda itself, unless the limit of rounds stopped it mid-way.
 */
export function afterTurn(state: HeartState, recent: JournalEvent[]): void {
  // `recent` is the turn, whole: one turn can answer a late scheduled stimulus too, so it is looked at
  // from where it began and not from its last stimulus, and a look already asked for is never
  // cancelled merely because work followed it.
  const ordinary = recent.findLastIndex(e => e.type === 'stimulus' && e.source !== 'clock' && e.source !== 'work');
  if (ordinary < 0) return;
  if (recent.slice(ordinary + 1).some(e => e.type === 'turn.interrupted')) return;
  const said = recent.findLast(e => e.type === 'assistant');
  if (said?.type !== 'assistant') return;
  // A chat receipt ends that delivery, not a separate terminal request. Let
  // settlement see the actual questions, calls and results even if the agent
  // also kept its agenda. It decides whether anything needs another turn.
  if (recent.some(e => e.type === 'stimulus' && e.source === 'terminal') &&
      recent.some(e => e.type === 'stimulus' && e.source !== 'terminal' && e.source !== PAIRED_SOURCE && fromOwner(e.source))) {
    state.look = true;
    return;
  }
  const cut = said.text === ROUND_LIMIT_REPLY;
  const calls = recent.flatMap(e => e.type === 'tool.intent' ? [e.name] : []);
  if (!cut && calls.some(name => AGENDA_TOOLS.has(name))) return;
  // A turn the agent ended itself with a message sent with `then: end` (brain/loop.ts) said by that that nothing is
  // left to do: asked again what it leaves behind, it would spend a whole request to say so a second time.
  const lastAsked = recent.findLastIndex(e => e.type === 'assistant' && e.toolCalls.length > 0);
  if (!cut && said.text.trim() === QUIET_REPLY && lastAsked >= 0 && recent.slice(lastAsked).some(e => e.type === 'tool.intent'
    && (e.name === 'chat_reply' || e.name === 'chat_send') && (e.args as { then?: unknown } | null)?.then === 'end')) return;
  // A closing repeat of a delivered chat_send has a result, but no second delivery intent.
  const request = recent[lastAsked];
  if (said.loopCloseFor && said.text === QUIET_REPLY && request?.type === 'assistant' &&
      request.toolCalls.some(c => c.name === 'chat_send' && (c.args as { then?: unknown } | null)?.then === 'end' &&
        recent.slice(lastAsked + 1).some(e => e.type === 'tool.result' && e.callId === c.id && e.ok))) return;
  const owners = recent.some(e => e.type === 'stimulus' && fromOwner(e.source));
  // Nothing said leaves nothing behind, but for one case: a turn with the owner in a chat ends
  // so, its words having gone out by a tool, and what it began is as easily lost as any other's.
  if (said.text.trim() === QUIET_REPLY && !(owners && calls.length > 0)) return;
  if (cut || owners || calls.length > 0) state.look = true;
}
/** Something the agent can take up now by itself: a ready step, an idea of its own, or a question not yet put. */
export function pulseNeeded(held: Known, now: number): boolean {
  return held.intentions.some(i => !i.waits && (i.work?.status === 'queued' || i.origin === 'own')) || toAsk(held, now).length > 0;
}
/** What the heart knows of the agent's life. It reads no journal: each is asked of the past (body/main.ts). */
export interface HeartAsks {
  /** Whether a turn is owed (`owes` in brain/memory.ts). */
  owed: () => boolean;
  /** When the owner last spoke, '' when never: for `restIn`. */
  owner: () => string;
  known: () => Known;
  /** The clock's tick with the agenda in it (`agendaPulse`). */
  pulse: (now: number) => Stimulus;
}

export interface HeartDeps {
  asks: HeartAsks;
  /** Whether the individual has written its soul; otherwise a due tick may finish its introduction. */
  born: () => boolean;
  emit: (s: Stimulus) => void;
  /** Settles the turn that has just ended (brain/agenda.ts). */
  settle: () => Promise<unknown>;
  /** One piece of the work of rest: a memory, a wider memory, a look ahead. False when there was none to do. */
  remember: () => Promise<boolean>;
  /** How many episodes wait to be remembered. */
  backlog?: () => number;
  onError: (error: unknown) => void;
  /**
   * Something the agent waits for that has come: an ended job, a time it set to look again, a step
   * ready to resume. The caller journals what it must before answering, so that it is told once;
   * null when nothing has come, or when the owner's interruption holds the agent's own work.
   */
  arrived?: () => Stimulus | null;
  /**
   * Talk that addressed nobody waits to be glanced at (heart/glance.ts), and the glance: one small
   * request that either lets the talk become a turn or settles it as nothing to say. It must not
   * throw and must leave nothing waiting that it was given.
   */
  overheard?: () => boolean;
  glance?: () => Promise<unknown>;
  /**
   * The part that does not let go of a trouble brought to the agent (heart/hold.ts): milliseconds until its next thought
   * is due, 0 or less when it is, undefined when none is to come; and the thought, which may give the agent its next step.
   */
  held?: () => number | undefined;
  hold?: () => Promise<unknown>;
  /** Milliseconds until something it waits for may have come; undefined when it waits for nothing with a time. */
  nextLook?: () => number | undefined;
  /**
   * A tick of the clock, with the agenda: time of the agent's own, when one is due and the caller's
   * own conditions allow it; null otherwise. Asked only at rest.
   */
  tick?: () => Stimulus | null;
  /** Milliseconds until the next tick is due, 0 or less when one is overdue; undefined with no clock. */
  nextTick?: () => number | undefined;
  /** Milliseconds until the work of rest has something to do by the passing of time alone (none is now: a look ahead comes of what happened, not of the clock); undefined when it has not. */
  nextRest?: () => number | undefined;
  now?: () => number;
  /** Milliseconds of the owner's silence after which rest begins. */
  restMs?: number;
  /** The least time between two looks for what the agent waits for. Default: a second. */
  lookFloorMs?: number;
}

/** Chooses one bounded activity between turns. Incoming work is checked before and after every request. */
export class Heart {
  private state: HeartState = { look: false, pulse: false };
  constructor(private d: HeartDeps) {}
  private now(): number { return this.d.now?.() ?? Date.now(); }
  requestPulse(): void { this.state.pulse = true; }
  /** A turn has ended: `turn` is what was journaled from where it began. */
  completed(turn: JournalEvent[]): void { afterTurn(this.state, turn); }
  /** Milliseconds until rest begins, 0 at rest: how long the body may sleep before asking again. */
  restIn(): number {
    const restMs = this.d.restMs ?? REST_MINUTES * 60_000;
    return restInOf(this.d.asks.owner(), this.now(), restMs);
  }
  private owed(): boolean { return this.d.asks.owed(); }
  private known(): Known { return this.d.asks.known(); }
  private pulse(): Stimulus { return this.d.asks.pulse(this.now()); }
  /**
   * How long the body may sleep when there is nothing to do, unless something arrives: until rest
   * begins, or until what the agent waits for may have come, whichever is sooner. Undefined: until something arrives.
   */
  waitFor(): number | undefined {
    const rest = this.restIn();
    let look: number | undefined;
    try { look = this.d.nextLook?.(); } catch { look = undefined; }
    let tick: number | undefined;
    try { tick = this.d.nextTick?.(); } catch { tick = undefined; }
    let own: number | undefined;
    try { own = this.d.nextRest?.(); } catch { own = undefined; }
    let held: number | undefined;
    try { held = this.d.held?.(); } catch { held = undefined; }
    const times = [
      ...(held === undefined ? [] : [Math.max(this.d.lookFloorMs ?? LOOK_FLOOR_MS, held)]),
      ...(rest > 0 ? [rest + 1000] : []),
      // Due already and not yet done: something holds it (a limit of the day, a provider that failed) that time changes. Asked again in a while, not at once.
      ...(own === undefined ? [] : [own > 0 ? own + 1000 : rest > 0 ? rest + 1000 : TICK_AGAIN_MS]),
      ...(look === undefined ? [] : [Math.max(this.d.lookFloorMs ?? LOOK_FLOOR_MS, look)]),
      // A tick that is overdue and still not given is held by something a new arrival or the passing of time changes: asked again in a while, not at once.
      ...(tick === undefined ? [] : [tick > 0 ? tick : TICK_AGAIN_MS]),
    ];
    return times.length === 0 ? undefined : Math.min(...times);
  }
  /**
   * Does one piece of the heart's own work, settling a turn or the work of rest, and goes on
   * looking meanwhile for what the agent waits for. Such a piece is a request to the model and can
   * take a minute; a job that ends in that minute is told then, not after it. What has come is
   * emitted like anything that arrives, and the body lets the turn it owes begin as it does for a
   * message. After one has come nothing more is looked for: the next beat is that turn.
   */
  private async during<T>(work: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    const look = (): void => {
      let ms: number | undefined;
      try { ms = this.d.nextLook?.(); } catch { ms = undefined; }
      if (over || ms === undefined) return;
      timer = setTimeout(() => {
        if (over) return;
        try {
          const come = this.d.arrived?.() ?? null;
          if (come !== null) { this.d.emit(come); return; }
        } catch { /* asked again at the next beat, where a failure is reported */ }
        look();
      }, Math.max(this.d.lookFloorMs ?? LOOK_FLOOR_MS, ms));
    };
    look();
    try { return await work(); } finally { over = true; clearTimeout(timer); }
  }

  async next(): Promise<Beat> {
    if (this.owed()) return 'turn';
    // Before the soul is written the heart keeps nothing of its own going: no settling of the meeting's turns, no agenda, no glance.
    // What the agent waits for still arrives, and a meeting the owner left does not wait for ever: at rest the clock asks it to go on alone.
    if (!this.d.born()) {
      this.state = { look: false, pulse: false };
      try {
        const come = this.d.arrived?.() ?? null;
        if (come !== null) { this.d.emit(come); return 'wake'; }
        const tick = this.restIn() === 0 ? this.d.tick?.() ?? null : null;
        if (tick !== null) { this.d.emit(tick); return 'pulse'; }
      } catch (error) { this.d.onError(error); }
      return 'wait';
    }
    if (this.state.pulse) {
      // The owner asked for the agenda by hand: that is not held back for rest.
      this.state.pulse = false;
      this.d.emit(this.pulse());
      return 'pulse';
    }
    if (this.state.look) {
      this.state.look = false;
      try { await this.during(() => this.d.settle()); } catch (error) { this.d.onError(error); }
      // A step it named is queued, and is told below when its time comes (`arrived`): no tick is made up here.
      return 'reflect';
    }
    // Talk it overheard is glanced at before anything of its own: if it concerns the agent, the turn for it is the next beat.
    if (this.d.glance !== undefined && this.d.overheard?.() === true) {
      try { await this.during(() => this.d.glance!()); } catch (error) { this.d.onError(error); return 'wait'; }
      return 'glance';
    }
    // A trouble it holds is thought about while what happened is fresh, in conversation or at rest: the step it gives is the next beat.
    const held = this.d.hold === undefined ? undefined : this.d.held?.();
    if (held !== undefined && held <= 0) {
      try { await this.during(() => this.d.hold!()); } catch (error) { this.d.onError(error); return 'wait'; }
      return 'hold';
    }
    // What it waits for has come: it is told now, in conversation or at rest, and the turn that follows is the next beat.
    try {
      const come = this.d.arrived?.() ?? null;
      if (come !== null) { this.d.emit(come); return 'wake'; }
    } catch (error) { this.d.onError(error); }
    if (this.restIn() > 0 && (this.d.backlog?.() ?? 0) < BACKLOG) return 'wait';
    // At rest, time of its own comes before the work of memory, as a tick always could: one is offered when it is due.
    if (this.restIn() === 0) {
      try {
        const tick = this.d.tick?.() ?? null;
        if (tick !== null) { this.d.emit(tick); return 'pulse'; }
      } catch (error) { this.d.onError(error); }
    }
    const before = this.known();
    const had = pulseNeeded(before, this.now()) || followUps(before, this.now()).length > 0;
    if (!(await this.during(() => this.d.remember()))) return 'wait';
    // A look ahead may have set down something that can be begun: offer it now, not at the next tick.
    if (!had && !this.owed() && this.restIn() === 0 && pulseNeeded(this.known(), this.now())) this.d.emit(this.pulse());
    return 'remember';
  }
}
