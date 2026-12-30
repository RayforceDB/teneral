import type { JournalEvent } from './journal';
import { nums, strs, type Column, type Ray, type Table } from './ray';
import { runsOf } from './runs';
import { boundAs, type Projection } from './store';

// What the agent writes by hand again and again, as tables of the database.
//
// Each piece of shell or script the agent wrote itself, long enough to be a program, is held to the pieces before it
// once, as it is written, and set down with the number of the kind it is of. What was written again over a week is then
// a selection. Before, the pieces since the last look ahead were compared anew at each look; an agent that looks thirty
// times a day was shown an hour of its work, and Morsel, who wrote the same things day after day, was told of none to
// three (30 Dec 2026).
//
//   calls    seq ms day turn kind        one piece: when it was written, in which turn, and the kind it is of
//   kinds    kind code                   how the first of each kind begins
//   runs     kind run                    the runs of words that stand for a kind, by their hashes
//   state    turn                        the turn being lived
//
// What a tool or a script of the agent's calls for it is not by hand, and is not here.

export const HANDS = 'hands';
/** Changed with how a piece is read or with the columns below. */
export const HANDS_VERSION = 1;
export const HANDS_DAYS = 7;
const DAY = 86_400_000;
const KEPT_MS = (HANDS_DAYS + 1) * DAY;
/** Of a piece this many of its runs of words stand for it: the same ones for the same code. */
const RUNS = 24;
/** Two pieces are of one kind when this share of their runs is common to both. */
const ALIKE = 0.5;
/** A run that stands in this many kinds says nothing of which is alike, and no more are found by it. */
const COMMON = 64;
/** Written in so many turns, on so many days: what is told of. */
const TURNS = 4, DAYS = 2;
/** How many kinds are named. */
const TOP = 5;

/** What was written by hand in a week: how many pieces, how many of them of a kind written again and again, how many such kinds, and the most written. */
export interface ByHand { pieces: number; again: number; kinds: number; top: { code: string; times: number; turns: number; days: number }[] }

/** The piece of code a call holds, when the agent wrote it itself. */
function writtenIn(e: JournalEvent): string {
  if (e.type !== 'tool.intent' || e.within !== undefined || (e.name !== 'bash' && e.name !== 'script')) return '';
  const a = e.args as { command?: unknown; code?: unknown } | null;
  const code = a?.command ?? a?.code;
  return typeof code === 'string' ? code : '';
}

interface Call { seq: number; ms: number; turn: number; kind: number }

/** What was written by hand, kept in tables. The store drives it (brain/store.ts). */
export function handsProjection(): Projection {
  let calls: Call[] = [], kinds = new Map<number, { code: string; runs: number[] }>(), byRun = new Map<number, number[]>(), turn = -1;
  let made: Record<string, Record<string, Column>> | null = null;
  const reset = (): void => { calls = []; kinds = new Map(); byRun = new Map(); turn = -1; made = null; };
  const index = (kind: number, runs: number[]): void => {
    for (const run of runs) { const has = byRun.get(run); if (has === undefined) byRun.set(run, [kind]); else if (has.length < COMMON) has.push(kind); }
  };
  const prune = (from: number): void => {
    calls = calls.filter((c) => c.ms >= from);
    const used = new Set(calls.map((c) => c.kind));
    kinds = new Map([...kinds].filter(([kind]) => used.has(kind)));
    byRun = new Map();
    for (const [kind, { runs }] of kinds) index(kind, runs);
  };
  /** The kind these runs are of: of those alike, the one most alike, and of two as much alike the older. */
  const kindOf = (runs: number[]): number | undefined => {
    const both = new Map<number, number>();
    for (const run of runs) for (const kind of byRun.get(run) ?? []) both.set(kind, (both.get(kind) ?? 0) + 1);
    let found: number | undefined, best = 0;
    for (const [kind, n] of both) {
      const share = n / (kinds.get(kind)!.runs.length + runs.length - n);
      if (share >= ALIKE && (share > best || (share === best && kind < found!))) { found = kind; best = share; }
    }
    return found;
  };
  return {
    name: HANDS,
    version: HANDS_VERSION,
    standing: true,
    seldom: true,
    reset,
    step(e: JournalEvent, seq: number): boolean {
      if (e.type === 'stimulus') { turn = seq; made = null; return true; }
      const code = writtenIn(e), ms = Date.parse(e.ts);
      if (code === '' || !Number.isFinite(ms)) return false;
      const runs = runsOf(code, RUNS);
      if (runs.length === 0) return false;
      // Not at every piece: a day's worth at a time.
      if (calls.length > 0 && calls[0]!.ms < ms - KEPT_MS - DAY) prune(ms - KEPT_MS);
      let kind = kindOf(runs);
      if (kind === undefined) { kind = seq; kinds.set(kind, { code: code.replace(/\s+/g, ' ').trim().slice(0, 100), runs }); index(kind, runs); }
      calls.push({ seq, ms, turn, kind });
      made = null;
      return true;
    },
    tables() {
      if (made !== null) return made;
      const runs = [...kinds].flatMap(([kind, k]) => k.runs.map((run) => ({ kind, run })));
      return made = {
        calls: { seq: nums(calls.map((c) => c.seq)), ms: nums(calls.map((c) => c.ms)), day: nums(calls.map((c) => Math.floor(c.ms / DAY))), turn: nums(calls.map((c) => c.turn)), kind: nums(calls.map((c) => c.kind)) },
        kinds: { kind: nums([...kinds.keys()]), code: strs([...kinds.values()].map((k) => k.code)) },
        runs: { kind: nums(runs.map((r) => r.kind)), run: nums(runs.map((r) => r.run)) },
        state: { turn: nums([turn]) },
      };
    },
    restore(tables: Record<string, Table>) {
      reset();
      const n = (t: Table | undefined, column: string, i: number): number => Number((t?.columns[column] as BigInt64Array | undefined)?.[i] ?? 0);
      const { calls: tc, kinds: tk, runs: tr, state: ts } = tables;
      for (let i = 0; i < (tc?.rows ?? 0); i++) calls.push({ seq: n(tc, 'seq', i), ms: n(tc, 'ms', i), turn: n(tc, 'turn', i), kind: n(tc, 'kind', i) });
      for (let i = 0; i < (tk?.rows ?? 0); i++) kinds.set(n(tk, 'kind', i), { code: (tk!.columns.code as string[])[i] ?? '', runs: [] });
      for (let i = 0; i < (tr?.rows ?? 0); i++) kinds.get(n(tr, 'kind', i))?.runs.push(n(tr, 'run', i));
      for (const [kind, { runs }] of kinds) index(kind, runs);
      if ((ts?.rows ?? 0) > 0) turn = n(ts, 'turn', 0);
    },
  };
}

const T = (table: string): string => boundAs(HANDS, table);
const col = (t: Table, name: string): number[] => Array.from((t.columns[name] as BigInt64Array | undefined) ?? [], Number);

/** What was written by hand in the week up to `at`, asked of the database. */
export function handsFrom(ray: Ray, at: number): ByHand | null {
  const from = Math.trunc(at - HANDS_DAYS * DAY), now = Math.trunc(at);
  ray.run(`(do
    (set hnd_c (select {from: ${T('calls')} where: (and (>= ms ${from}) (<= ms ${now}))}))
    (set hnd_t (select {from: (select {from: hnd_c by: {kind: kind turn: turn} n: (count seq)}) by: kind times: (sum n) turns: (count turn)}))
    (set hnd_d (select {from: (select {from: hnd_c by: {kind: kind day: day} n: (count seq)}) by: kind days: (count day)}))
    (set hnd_g (select {from: (inner-join hnd_t hnd_d [kind]) where: (and (>= turns ${TURNS}) (>= days ${DAYS}))}))
    null)`);
  const pieces = col(ray.table('(select {from: hnd_c n: (count seq)})'), 'n')[0] ?? 0;
  if (pieces === 0) return null;
  const sums = ray.table('(select {from: hnd_g again: (sum times) kinds: (count kind)})');
  const again = col(sums, 'again')[0] ?? 0, kinds = col(sums, 'kinds')[0] ?? 0;
  if (kinds === 0) return { pieces, again: 0, kinds: 0, top: [] };
  const t = ray.table(`(select {from: (inner-join hnd_g ${T('kinds')} [kind]) kind: kind times: times turns: turns days: days code: code desc: times})`);
  const [kind, times, turns, days] = ['kind', 'times', 'turns', 'days'].map((c) => col(t, c)) as [number[], number[], number[], number[]];
  const code = (t.columns.code as string[] | undefined) ?? [];
  return { pieces, again, kinds, top: topOf(kind.map((k, i) => ({ kind: k, code: code[i]!, times: times[i]!, turns: turns[i]!, days: days[i]! }))) };
}

/** The most written first; of two written as often, the older. */
const topOf = (rows: (ByHand['top'][number] & { kind: number })[]): ByHand['top'] =>
  rows.sort((a, b) => b.times - a.times || a.kind - b.kind).slice(0, TOP).map(({ kind: _, ...r }) => r);

/** The same with the journal read through, where there is no database. */
export function handsOf(events: JournalEvent[], at: number): ByHand | null {
  const made = handsProjection();
  events.forEach((e, seq) => { made.step(e, seq); });
  const t = made.tables();
  const num = (table: string, c: string): number[] => Array.from((t[table]![c] as { data: BigInt64Array }).data, Number);
  const [ms, days, turns, kinds] = [num('calls', 'ms'), num('calls', 'day'), num('calls', 'turn'), num('calls', 'kind')];
  const code = new Map(num('kinds', 'kind').map((kind, i) => [kind, (t.kinds!.code as { data: string[] }).data[i]!]));
  const by = new Map<number, { times: number; turns: Set<number>; days: Set<number> }>();
  let pieces = 0;
  kinds.forEach((kind, i) => {
    if (ms[i]! < Math.trunc(at - HANDS_DAYS * DAY) || ms[i]! > Math.trunc(at)) return;
    pieces += 1;
    const g = by.get(kind) ?? { times: 0, turns: new Set<number>(), days: new Set<number>() };
    g.times += 1; g.turns.add(turns[i]!); g.days.add(days[i]!);
    by.set(kind, g);
  });
  if (pieces === 0) return null;
  const rows = [...by].filter(([, g]) => g.turns.size >= TURNS && g.days.size >= DAYS).map(([kind, g]) => ({ kind, code: code.get(kind)!, times: g.times, turns: g.turns.size, days: g.days.size }));
  return { pieces, again: rows.reduce((sum, r) => sum + r.times, 0), kinds: rows.length, top: topOf(rows) };
}
