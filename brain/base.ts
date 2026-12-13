import { existsSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { dayName, toRayDay, toRayNs, type Column, type Ray, type Table } from './ray';

// A database of one's own: a directory of real tables on disk, written at every insert and
// mounted at every start (docs/plans/2026-12-13-kit-database-design.md). It is what a kit keeps
// its tables in, and knows nothing of kits. It shares nothing with the agent's store but the
// server process.
//
//   <memory>/<name>-v<version>/            named by its layout's version: another version is another directory
//     <table>/.sym                         each table is a parted root of its own, so that a day on which
//     <table>/2026.12.13/<table>/          one table gained rows and another did not leaves no hole in either
//     <flat table>/                        a table that is not by day: one splayed table
//
// A row is durable when `insert` returns: it is appended to its day's partition on disk
// (`.db.splayed.append`) and the table is mounted again, which reuses the partitions that did not
// change. There is no tail in memory to lose and no rollover. An append writes that partition's
// columns anew, so its cost follows the rows of the day, not the rows appended: right for a table
// that gains rows as a person answers, not for one that gains thousands a day.
//
// The path of a partition is put together here, and the table is mounted again after every
// append, because the engine has no one operation for it yet (RayforceDB/rayforce#2797,
// `.db.parted.append`). `append` below is all of it that goes when the engine has one.

export type Kind = 'i64' | 'f64' | 'bool' | 'sym' | 'str' | 'timestamp' | 'date';
export interface TableSpec {
  /** Parted by the day of the insert, with the virtual column `date`. Without it: one table, for what is small and has no time. */
  by?: 'day';
  columns: Record<string, Kind>;
  /** For whoever keeps the rows elsewhere too (body/kit-core.ts): changed when this table's columns change, so that the rows of its other tables are carried over to a new layout. Not read here. */
  version?: number;
}
export interface BaseSpec { version: number; tables: Record<string, TableSpec> }
export type Row = Record<string, unknown>;

export interface Base {
  /** Where it lies. */
  dir: string;
  /** Appends rows. Durable when it returns. `day` (as `toRayDay` numbers days) is for rows that are of an earlier day than now: ones made again from the journal. */
  insert(table: string, rows: Row[], day?: number): void;
  /** Replaces a table that is not by day with these rows. */
  put(table: string, rows: Row[]): void;
  /** A query, with this base's tables written as `{name}`. */
  ask(source: string): Table;
  /** How many rows a table holds. */
  count(table: string): number;
  /** Appends what `held` has beyond the rows the table holds: `held` is every insert there ever was, in order. Returns how many rows that was. */
  catchUp(table: string, held: { day: number; rows: Row[] }[]): number;
  /** Mounts the tables again: after the server was started anew, its names are gone and the files are not. */
  mount(): void;
}

const NAME = /^[a-z][a-z0-9_]{0,31}$/;
/** Names a column cannot have: the virtual ones of a parted table, and `at`, which a select reads as its own word. */
const TAKEN = new Set(['date', 'part', 'at']);

function quoted(path: string): string {
  if (/["\\\n\r\0]/.test(path)) throw new Error(`a database cannot lie at a path with a quote, a backslash or a line break in it: ${path}`);
  return `"${path}"`;
}

/** Where the base of this name and version lies, beside the journal's other things. */
export const baseDir = (memory: string, name: string, version: number): string => join(memory, `${name}-v${version}`);

function column(kind: Kind, values: unknown[]): Column {
  const iso = (v: unknown): string => (v instanceof Date ? v : new Date(typeof v === 'number' ? v : String(v))).toISOString();
  switch (kind) {
    case 'i64': return { type: 'i64', data: BigInt64Array.from(values, (v) => (typeof v === 'bigint' ? v : Number.isFinite(Number(v)) ? BigInt(Math.trunc(Number(v))) : 0n)) };
    case 'f64': return { type: 'f64', data: Float64Array.from(values, (v) => Number(v)) };
    case 'bool': return { type: 'bool', data: Uint8Array.from(values, (v) => (v === true ? 1 : 0)) };
    case 'sym': return { type: 'sym', data: values.map((v) => (v === undefined || v === null ? '' : String(v))) };
    case 'str': return { type: 'str', data: values.map((v) => (v === undefined || v === null ? '' : String(v))) };
    case 'timestamp': return { type: 'timestamp', data: BigInt64Array.from(values, (v) => toRayNs(iso(v))) };
    case 'date': return { type: 'date', data: Int32Array.from(values, (v) => toRayDay(iso(v))) };
  }
}

/**
 * Opens the base `name` under `memory`, making it where there is none, and removes this name's
 * bases of other versions. `name` is letters, digits and hyphens (`kit-tutor`); its tables are
 * bound in the database as `<name with underscores>_<table>`.
 */
export function openBase(ray: Ray, memory: string, name: string, spec: BaseSpec, now: () => number = Date.now): Base {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) throw new Error(`a database is named in small letters, digits and hyphens: ${name}`);
  if (!Number.isInteger(spec.version) || spec.version < 1) throw new Error(`the version of the database ${name} is a whole number from 1`);
  for (const [table, t] of Object.entries(spec.tables)) {
    if (!NAME.test(table)) throw new Error(`a table of ${name} is named in small letters, digits and underscores: ${table}`);
    if (Object.keys(t.columns).length === 0) throw new Error(`the table ${table} of ${name} has no columns`);
    for (const c of Object.keys(t.columns)) if (!NAME.test(c) || TAKEN.has(c)) throw new Error(`the table ${table} of ${name} cannot have a column named ${c}`);
  }
  const dir = baseDir(memory, name, spec.version);
  const mine = basename(dir), others = new RegExp(`^${name}-v\\d+$`);
  let found: string[] = [];
  try { found = readdirSync(dirname(dir)); } catch { /* nothing beside it yet */ }
  for (const other of found) if (others.test(other) && other !== mine) rmSync(join(dirname(dir), other), { recursive: true, force: true });

  const prefix = name.replaceAll('-', '_');
  const bound = (table: string): string => `${prefix}_${table}`;
  const BATCH = `${prefix}_batch`;
  const of = (table: string): TableSpec => {
    const t = spec.tables[table];
    if (t === undefined) throw new Error(`${name} has no table ${table}; it has: ${Object.keys(spec.tables).join(', ')}`);
    return t;
  };
  const root = (table: string): string => join(dir, table);
  /** The days a parted table has on disk, in order. */
  const days = (table: string): string[] => {
    try { return readdirSync(root(table)).filter((d) => /^\d{4}\.\d{2}\.\d{2}$/.test(d) && existsSync(join(root(table), d, table))).sort(); } catch { return []; }
  };
  const columnsOf = (t: TableSpec, rows: Row[]): Record<string, Column> => Object.fromEntries(Object.entries(t.columns).map(([c, kind]) => [c, column(kind, rows.map((r) => r[c]))]));

  function mountOne(table: string): void {
    const t = of(table);
    if (t.by === 'day') {
      if (days(table).length > 0) ray.run(`(set ${bound(table)} (.db.parted.get ${quoted(root(table))} '${table}))`);
      // Nothing was ever inserted: a table of the same columns and no rows, so that a question of it is answered with none.
      else ray.bind(bound(table), { ...columnsOf(t, []), date: column('date', []) });
    } else if (existsSync(root(table))) ray.run(`(set ${bound(table)} (.db.splayed.get ${quoted(root(table))}))`);
    else ray.bind(bound(table), columnsOf(t, []));
  }
  const mount = (): void => { for (const table of Object.keys(spec.tables)) mountOne(table); };

  /** The one place that knows how a parted root is laid out: see the note at the top. */
  function append(table: string, rows: Row[], day: number): void {
    const t = of(table);
    ray.bind(BATCH, columnsOf(t, rows));
    if (t.by === 'day') {
      // The past is closed: a row that claims an earlier day than the last one on disk is laid with that day.
      const last = days(table).at(-1);
      const into = last !== undefined && last > dayName(day) ? last : dayName(day);
      ray.run(`(.db.splayed.append ${quoted(join(root(table), into, table))} ${BATCH} ${quoted(join(root(table), '.sym'))})`, { slow: true });
    } else ray.run(`(.db.splayed.append ${quoted(root(table))} ${BATCH})`, { slow: true });
    mountOne(table);
  }

  const today = (): number => toRayDay(new Date(now()).toISOString());
  const count = (table: string): number => { of(table); return Number(ray.query(`(count ${bound(table)})`)); };
  mount();
  return {
    dir,
    insert(table, rows, day) { of(table); if (rows.length > 0) append(table, rows, day ?? today()); },
    put(table, rows) {
      const t = of(table);
      if (t.by === 'day') throw new Error(`${table} of ${name} is by day: its past is closed, and it is added to, not replaced`);
      ray.bind(BATCH, columnsOf(t, rows));
      ray.run(`(.db.splayed.set ${quoted(root(table))} ${BATCH})`, { slow: true });
      mountOne(table);
    },
    ask(source) {
      const named = source.replace(/\{([a-z][a-z0-9_]*)\}/g, (_, table: string) => { of(table); return bound(table); });
      return ray.table(named);
    },
    count,
    catchUp(table, held) {
      let skip = count(table), added = 0;
      for (let i = 0; i < held.length;) {
        // Every insert of one day together: an append costs the day, not the rows.
        const day = held[i]!.day;
        const rows: Row[] = [];
        for (; i < held.length && held[i]!.day === day; i++) rows.push(...held[i]!.rows);
        const fresh = rows.slice(Math.min(skip, rows.length));
        skip -= rows.length - fresh.length;
        if (fresh.length > 0) { append(table, fresh, day); added += fresh.length; }
      }
      return added;
    },
    mount,
  };
}
