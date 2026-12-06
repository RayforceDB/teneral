// A driver is one kind of worker, as the keeper of workers sees it (body/subagents.ts).
//
// The keeper does what is the same for every kind: a name, a place in the queue, a copy of the
// repository, the limit of time, the branch that comes back, the notes in the agent's journal,
// the waking of the agent, going on after a restart. A driver does what differs: it runs one turn
// of its kind of worker to the end, and says how that ended and what the worker said last. The
// agent's own subagent is one driver (body/driver-own.ts); a coding agent somebody else makes is
// another, and is added as a file like this one's neighbour and nothing more.
//
// The design: docs/plans/2026-11-30-subagent-drivers-design.md.

/**
 * How a worker's turn ended. All but `returned` and `stopped` mean it did not finish what it was given.
 * `limit`: the plan that pays for the worker would give no more for now. `interrupted`: what it printed
 * broke off before it said it had ended, so nothing it said is taken for an answer.
 */
export type Outcome = 'returned' | 'step_limit' | 'timed_out' | 'out_of_budget' | 'stopped' | 'failed' | 'cut_off' | 'limit' | 'interrupted';

/** What a worker was charged. A driver adds to it as it goes, so that a turn that is cut short has still said what it cost. */
export interface Spent { input: number; output: number; cached: number; requests: number }

/** One turn of one worker, as the keeper hands it to a driver. */
export interface TurnSpec {
  name: string;
  /** The worker's own directory: its journal lies here, and what it looks at. */
  dir: string;
  /** The worker's own journal, begun with its task. A driver writes what the worker does there, and nowhere else. */
  journal: string;
  /** Its copy of the repository, or null for one that has none (a reader with no hands). */
  work: string | null;
  /** Aborts when the keeper ends the turn: the agent stopped it, a limit was reached, the body ends. */
  signal: AbortSignal;
  /** Why the keeper ended it, once it has; null while it has not. */
  why: () => Outcome | null;
  /** For a limit only the driver can count (the tokens of its own requests): the keeper ends the turn for that reason. */
  end: (why: Outcome) => void;
  spent: Spent;
  /** The model and the effort of the tier it was started at, when its kind has tiers. */
  model?: string;
  effort?: string;
  /** The session to go on with, for a kind whose turns belong to one. */
  session?: string;
}

/** How a turn ended. `cut_off` is the body ending under it: nothing is noted, and the next start takes it up. */
export interface TurnEnd {
  outcome: Outcome;
  /** The worker's last words, with what kept it from going on when something did. '' when it said nothing. */
  report: string;
  /** The session this turn belonged to, for a kind that has them: the next turn names it. */
  session?: string;
}

export interface Driver {
  /** By which the agent names the kind: `own`, `codex`, `claude`. */
  name: string;
  /** Whether a worker of this kind can be started now, and why not when it cannot. Makes no request. */
  ready(): { ok: true } | { ok: false; why: string };
  /** Runs one turn to its end. It does not throw for what goes wrong in the worker: that is a turn that `failed`, with its report. */
  turn(spec: TurnSpec): Promise<TurnEnd>;
  /** What was last learned of how much of its plan is left, for a kind that can ask; null when nothing was. Makes no request. */
  quota?(): Quota | null;
}

/** What a kind of worker last learned of its plan: `key` names this one learning, and what the agent chose about it is kept by it. */
export interface Quota { key: string; status: string; observed: number; expires: number }

/** What a driver that shares the agent's provider tells the keeper, which then lets fewer or more workers run at a time. */
export interface Rate {
  /** A request was answered. */
  answered(): void;
  /** A request was refused for its rate. */
  refused(): void;
}
