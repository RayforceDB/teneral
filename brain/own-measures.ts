import type { JournalEvent } from './journal';
import type { Intention } from './known';
import type { Measure, Source } from './measures';

// The measures an agent sets itself. The list in brain/measures.ts is the species': what every
// individual is counted by, written in code, changed by a mutation. That left an agent able to
// read a measure and unable to make one: a thing it found wrong in its own working had no number
// unless its owner had one written for it, and a task taken to mend the thing was closed by the
// agent's own word with nothing left to say whether the thing was mended.
//
// So a measure can also be a note the agent writes: what to count in its journal, over how many
// days, at what value it is bad, and what it has to decide then. The registry counts it with the
// others, in the same pass, tells it to the agent with the decision asked, and shows it to the
// owner. The agent says what is counted and never the count: a measure is a selection of events,
// which this file counts, so that the number is the journal's.
//
// What keeps a measure honest:
//   - its definition does not change. To count something else the agent drops it, with why, and
//     defines another; the dropping is a record;
//   - one dropped while it stood bad is told to the agent at its next look ahead, once, with the
//     question why;
//   - a task can be tied to the measure it is to move. A task closed as done whose measure still
//     stands bad is told to the agent at every look ahead until the measure is well, the task is
//     taken up again, or the measure is dropped with a reason.

export const MEASURE_KIND = 'measure.defined.v1';
export const MEASURE_DROPPED_KIND = 'measure.dropped.v1';
export const MEASURE_TIED_KIND = 'measure.tied.v1';
export const MEASURE_NOTES: readonly string[] = [MEASURE_KIND, MEASURE_DROPPED_KIND, MEASURE_TIED_KIND];

/** How many measures of its own an agent may hold at once: each is counted, and told, at every look ahead. */
export const OWN_MOST = 24;
/** The longest stretch a measure looks back over: what the look ahead is handed of the journal reaches about this far on a busy week. */
export const DAYS_MOST = 7;
/** How long a task has been closed before its measure is held against it: a change takes a day to show in a count over days. */
export const CLOSED_GRACE_MS = 2 * 86_400_000;

const DAY_MS = 86_400_000;

/** The types of event a measure may count. */
export const COUNTABLE = ['tool.intent', 'stimulus', 'assistant', 'note', 'mutation.requested', 'mutation.rejected', 'generation.promoted', 'generation.rolledback', 'turn.interrupted', 'offer.published'] as const;

/**
 * Which events are counted. Every part that is given must hold. `name` is a called tool's name,
 * `kind` a note's kind, `source` the beginning of a stimulus's source, and `has` a few pieces of
 * text of which one must stand in the event as it is journaled, whatever the case of its letters.
 */
export interface Selector { type: typeof COUNTABLE[number]; name?: string; kind?: string; source?: string; has?: string[] }

export interface Definition {
  /** The name the agent gives it: small letters, digits and dashes. */
  id: string;
  /** What it measures, in a few words. */
  what: string;
  count: Selector;
  /** Given, the measure is the share of `count` in `of`, in percent. */
  of?: Selector;
  days: number;
  /** When it is bad: above this, or below this. One of the two. */
  above?: number;
  below?: number;
  /** What the agent has to decide when it is bad. */
  decide: string;
}

export interface Own extends Definition {
  /** When it was defined, and the note that defines it. */
  at: string;
  note: string;
  /** The intention it is tied to: the task that is to move it. */
  task?: string;
}

/** What is counted of one: how many, of how many where it is a share, over how many days. */
export interface Counted { n: number; of?: number; days: number }

export interface Dropped { id: string; why: string; at: string; bad: boolean; shown: string }

/** The key a measure of the agent's own has in the note the look ahead leaves: apart from every key of the species' list. */
export const keyOf = (id: string): string => `own.${id}`;

const text = (value: unknown, most: number): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= most;
const record = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null);

function selector(raw: unknown, which: string): Selector {
  const s = record(raw);
  if (s === null) throw new Error(`${which} must say which events are counted: { type, and any of name, kind, source, has }`);
  if (!(COUNTABLE as readonly unknown[]).includes(s.type)) throw new Error(`${which}.type must be one of: ${COUNTABLE.join(', ')}`);
  const out: Selector = { type: s.type as Selector['type'] };
  for (const key of ['name', 'kind', 'source'] as const) {
    if (s[key] === undefined || s[key] === '') continue;
    if (!text(s[key], 120)) throw new Error(`${which}.${key} must be a short text`);
    out[key] = (s[key] as string).trim();
  }
  if (out.name !== undefined && out.type !== 'tool.intent') throw new Error(`${which}.name is a called tool's name: it goes with type tool.intent`);
  if (out.kind !== undefined && out.type !== 'note') throw new Error(`${which}.kind is a note's kind: it goes with type note`);
  if (out.source !== undefined && out.type !== 'stimulus') throw new Error(`${which}.source is a stimulus's source: it goes with type stimulus`);
  if (s.has !== undefined && !(Array.isArray(s.has) && s.has.length === 0)) {
    if (!Array.isArray(s.has) || s.has.length > 6 || !s.has.every((piece) => text(piece, 200) && (piece as string).trim().length >= 2)) throw new Error(`${which}.has must be one to six pieces of text, each of 2 to 200 characters`);
    out.has = (s.has as string[]).map((piece) => piece.trim().toLowerCase());
  }
  return out;
}

/** A definition as the agent gave it, held to its form; throws with what is wrong, in words the agent can act on. */
export function defined(raw: unknown): Definition {
  const d = record(raw);
  if (d === null) throw new Error('a measure is defined by id, what, count, days, above or below, and decide');
  if (typeof d.id !== 'string' || !/^[a-z][a-z0-9-]{2,39}$/.test(d.id)) throw new Error('id must be 3 to 40 small letters, digits and dashes, beginning with a letter');
  if (!text(d.what, 120)) throw new Error('what must say in a few words what is measured');
  if (!text(d.decide, 400)) throw new Error('decide must say what you have to decide when the measure is bad');
  if (!Number.isInteger(d.days) || (d.days as number) < 1 || (d.days as number) > DAYS_MOST) throw new Error(`days must be a whole number from 1 to ${DAYS_MOST}`);
  const above = d.above === undefined || d.above === null ? undefined : d.above;
  const below = d.below === undefined || d.below === null ? undefined : d.below;
  if ((above === undefined) === (below === undefined)) throw new Error('give one of above and below: the value past which the measure is bad');
  const bound = above ?? below;
  if (typeof bound !== 'number' || !Number.isFinite(bound) || bound < 0) throw new Error('above or below must be a number that is not negative');
  const count = selector(d.count, 'count');
  const of = d.of === undefined || d.of === null ? undefined : selector(d.of, 'of');
  if (of !== undefined && bound > 100) throw new Error('with `of` the measure is a share in percent: above or below is from 0 to 100');
  return {
    id: d.id, what: (d.what as string).trim(), count, ...(of === undefined ? {} : { of }), days: d.days as number,
    ...(above === undefined ? { below: bound } : { above: bound }), decide: (d.decide as string).trim(),
  };
}

/** Whether an event is one the selector counts. */
export function selects(s: Selector, e: JournalEvent): boolean {
  if (e.type !== s.type) return false;
  const f = e as unknown as Record<string, unknown>;
  if (s.name !== undefined && f.name !== s.name) return false;
  if (s.kind !== undefined && f.kind !== s.kind) return false;
  if (s.source !== undefined && !(typeof f.source === 'string' && f.source.startsWith(s.source))) return false;
  if (s.has !== undefined) {
    const written = JSON.stringify(e).toLowerCase();
    if (!s.has.some((piece) => written.includes(piece))) return false;
  }
  return true;
}

/** The events a selector counts among `recent`, at or after `since`. */
export function selected(s: Selector, recent: readonly JournalEvent[], since: number): JournalEvent[] {
  const from = new Date(since).toISOString();
  return recent.filter((e) => e.ts >= from && selects(s, e));
}

export function countOf(d: Definition, recent: readonly JournalEvent[], at: number): Counted {
  const since = at - d.days * DAY_MS;
  const n = selected(d.count, recent, since).length;
  return d.of === undefined ? { n, days: d.days } : { n, of: selected(d.of, recent, since).length, days: d.days };
}

/** The number a count comes to: the count itself, or its share in percent; null for a share of nothing. */
export const valueOf = (v: Counted): number | null => (v.of === undefined ? v.n : v.of === 0 ? null : Math.round((1000 * v.n) / v.of) / 10);
export const isBad = (d: Pick<Definition, 'above' | 'below'>, v: Counted): boolean => {
  const value = valueOf(v);
  if (value === null) return false;
  return d.above !== undefined ? value > d.above : value < d.below!;
};
const span = (days: number): string => (days === 1 ? 'the last day' : `the last ${days} days`);
export const shownOf = (v: Counted): string => (v.of === undefined ? `${v.n} in ${span(v.days)}` : `${v.n} of ${v.of}${valueOf(v) === null ? '' : ` (${valueOf(v)}%)`} in ${span(v.days)}`);
const boundOf = (d: Pick<Definition, 'above' | 'below' | 'of'>): string => `${d.above !== undefined ? `above ${d.above}` : `below ${d.below}`}${d.of === undefined ? '' : '%'}`;

const isCounted = (value: unknown): value is Counted => {
  const v = record(value);
  return v !== null && typeof v.n === 'number' && typeof v.days === 'number' && (v.of === undefined || typeof v.of === 'number');
};

/** A measure of the agent's own as the registry takes any measure: counted, told with the decision, shown to the owner. */
export function asMeasure(d: Own): Measure<Counted> {
  return {
    id: keyOf(d.id), what: d.what,
    count: (src) => countOf(d, src.recent, src.at),
    agent: (v) => (isCounted(v) && isBad(d, v) ? `your own measure ${d.id} (${d.what}) stands at ${shownOf(v)}, which you set as bad ${boundOf(d)}. ${d.decide.replace(/\.$/, '')}` : ''),
    owner: (v) => (isCounted(v) ? `${shownOf(v)}${isBad(d, v) ? `, bad (${boundOf(d)})` : ''}` : ''),
  };
}

/** The measures of its own that an agent holds now, and the ones it dropped, from its notes of them in order. */
export function ownMeasures(notes: readonly JournalEvent[]): { held: Own[]; dropped: Dropped[] } {
  const held = new Map<string, Own>();
  const dropped: Dropped[] = [];
  for (const e of notes) {
    if (e.type !== 'note') continue;
    const data = record(e.data);
    if (data === null) continue;
    if (e.kind === MEASURE_KIND) {
      try {
        const d = defined(data);
        if (!held.has(d.id) && held.size < OWN_MOST) held.set(d.id, { ...d, at: e.ts, note: e.id });
      } catch { /* a note that is no definition defines nothing */ }
    } else if (e.kind === MEASURE_TIED_KIND) {
      const m = typeof data.id === 'string' ? held.get(data.id) : undefined;
      if (m !== undefined && typeof data.intention === 'string' && data.intention !== '') m.task = data.intention;
    } else if (e.kind === MEASURE_DROPPED_KIND) {
      if (typeof data.id !== 'string' || !held.delete(data.id)) continue;
      dropped.push({ id: data.id, why: typeof data.why === 'string' ? data.why : '', at: e.ts, bad: data.bad === true, shown: typeof data.shown === 'string' ? data.shown : '' });
    }
  }
  return { held: [...held.values()], dropped };
}

/** The measures the registry counts for this agent beside the species' own. */
export const ownList = (notes: readonly JournalEvent[]): Measure<never>[] => ownMeasures(notes).held.map(asMeasure) as unknown as Measure<never>[];

/**
 * What the agent is told of its own measures beside their counts: the ones it dropped while they
 * stood bad since it last looked ahead, and the tasks it closed as done whose measure still stands
 * bad. '' when there is neither.
 */
export function heldToAccount(notes: readonly JournalEvent[], closed: readonly Intention[], src: Pick<Source, 'recent' | 'at'>, lastLook: string): string {
  const { held, dropped } = ownMeasures(notes);
  const said: string[] = [];
  for (const d of dropped) {
    if (!d.bad || d.at <= lastLook) continue;
    said.push(`You dropped your measure ${d.id} while it stood bad${d.shown === '' ? '' : ` (${d.shown})`}, saying: ${d.why.slice(0, 200)}. A measure dropped while it is bad leaves the thing it counted where it was: say what became of that thing, or define the measure again.`);
  }
  for (const m of held) {
    if (m.task === undefined) continue;
    const task = closed.find((i) => i.id === m.task || i.mark === m.task);
    if (task === undefined || task.ended !== 'done' || task.endedAt === undefined || src.at - Date.parse(task.endedAt) < CLOSED_GRACE_MS) continue;
    const v = countOf(m, src.recent, src.at);
    if (!isBad(m, v)) continue;
    said.push(`You closed ${task.mark} as done on ${task.endedAt.slice(0, 10)} (${task.text.slice(0, 120)}), and the measure it was to move, ${m.id} (${m.what}), stands at ${shownOf(v)}, still bad ${boundOf(m)}. `
      + 'What a task was for is not done while its measure says so. Decide: take the task up again, or say why the measure counts the wrong thing and drop it with that reason.');
  }
  return said.join(' ');
}
