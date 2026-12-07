import type { JournalEvent } from './journal';
import type { Column, Ray, Table } from './ray';
import { boundAs, type Projection } from './store';

// The generations the individual has lived in, as a table of the database: a row for each, with
// when it first reported ready and how many replies were made in it.
//
//   lived   n commit ready replies     in the order first met; `ready` is '' for one that never was
//
// The owner's /generations is this table read (`livedFrom`), where it was a reading of the whole
// journal by the owner's terminal. Of everything the journal holds.

export const LIVED = 'lived';
/** Changed with `livedStep` or with the columns below. */
export const LIVED_VERSION = 1;

export interface Lived {
  /** The generation that was current, each time it changed, oldest first. A generation returned to appears again. */
  timeline: string[];
  /** Every commit the journal names as a generation, in the order first met. */
  known: string[];
  /** When each generation first journaled `generation.ready` under its own id. */
  readyAt: Map<string, string>;
  /** Assistant events per generation. */
  replies: Map<string, number>;
}

export const livedStart = (): Lived => ({ timeline: [], known: [], readyAt: new Map(), replies: new Map() });

/** Takes one event in; true when it changed anything. */
export function livedStep(h: Lived, e: JournalEvent): boolean {
  const know = (commit: string) => { if (!h.known.includes(commit)) h.known.push(commit); };
  const becomes = (commit: string) => {
    know(commit);
    if (h.timeline.at(-1) !== commit) h.timeline.push(commit);
  };
  if (e.type === 'generation.started') becomes(e.commit);
  else if (e.type === 'generation.promoted') {
    know(e.previous);
    becomes(e.commit);
  } else if (e.type === 'generation.rolledback') {
    know(e.commit);
    becomes(e.to);
  } else if (e.type === 'generation.ready') {
    know(e.gen);
    if (!h.readyAt.has(e.gen)) h.readyAt.set(e.gen, e.ts);
  } else if (e.type === 'assistant') {
    h.replies.set(e.gen, (h.replies.get(e.gen) ?? 0) + 1);
  } else return false;
  return true;
}

/** A generation as the owner is shown it. */
export interface LivedRow { commit: string; readyAt: string | null; replies: number }

/** The generations of `h`, oldest first. One that only replied, and that no record names, is none: as the journal read through has it. */
export const livedOf = (h: Lived): LivedRow[] => h.known.map((commit) => ({ commit, readyAt: h.readyAt.get(commit) ?? null, replies: h.replies.get(commit) ?? 0 }));

/** The generations lived in, kept in a table. The store drives it (brain/store.ts). */
export function livedProjection(): Projection {
  let state = livedStart();
  let made: Record<string, Record<string, Column>> | null = null;
  return {
    name: LIVED,
    version: LIVED_VERSION,
    reset() { state = livedStart(); made = null; },
    step(e: JournalEvent): boolean {
      const changed = livedStep(state, e);
      if (changed) made = null;
      return changed;
    },
    tables() {
      // Every generation that replied has a row, known or not, so that its count is not lost between runs.
      const commits = [...state.known, ...[...state.replies.keys()].filter((commit) => !state.known.includes(commit))];
      made ??= {
        lived: {
          n: { type: 'i64', data: BigInt64Array.from(commits, (commit) => BigInt(state.known.indexOf(commit))) }, commit: { type: 'str', data: commits },
          ready: { type: 'str', data: commits.map((commit) => state.readyAt.get(commit) ?? '') }, replies: { type: 'i64', data: BigInt64Array.from(commits, (commit) => BigInt(state.replies.get(commit) ?? 0)) },
        },
        state: { data: { type: 'str', data: [JSON.stringify(state.timeline)] } },
      };
      return made;
    },
    restore(tables: Record<string, Table>) {
      made = null;
      state = livedStart();
      const t = tables.lived;
      const rows = Array.from({ length: t?.rows ?? 0 }, (_, i) => ({
        n: Number((t!.columns.n as BigInt64Array)[i]), commit: (t!.columns.commit as string[])[i]!, ready: (t!.columns.ready as string[])[i]!, replies: Number((t!.columns.replies as BigInt64Array)[i]),
      }));
      for (const row of rows.filter((r) => r.n >= 0).sort((a, b) => a.n - b.n)) state.known.push(row.commit);
      for (const row of rows) {
        if (row.ready !== '') state.readyAt.set(row.commit, row.ready);
        if (row.replies > 0) state.replies.set(row.commit, row.replies);
      }
      const held = (tables.state?.columns.data as string[] | undefined)?.[0];
      state.timeline = held === undefined ? [] : JSON.parse(held) as string[];
    },
  };
}

/** The generations lived in, oldest first: read from the table. */
export function livedFrom(ray: Ray): LivedRow[] {
  const t = ray.table(`(select {from: ${boundAs(LIVED, 'lived')} where: (>= n 0) n: n commit: commit ready: ready replies: replies})`);
  const n = t.columns.n as BigInt64Array | undefined ?? new BigInt64Array(0);
  return Array.from(n, (at, i) => ({ at: Number(at), commit: (t.columns.commit as string[])[i]!, readyAt: (t.columns.ready as string[])[i]! || null, replies: Number((t.columns.replies as BigInt64Array)[i]) }))
    .sort((a, b) => a.at - b.at).map(({ commit, readyAt, replies }) => ({ commit, readyAt, replies }));
}
