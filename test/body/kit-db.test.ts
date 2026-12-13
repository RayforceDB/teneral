import { expect, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Ray } from '../../brain/ray';
import { library, ray } from '../brain/rayforce';
import { bench } from './kit-bench';

// A kit's own database over the body's real core and a real database: what a kit is promised by `core.db`.

const real = test.skipIf(library === null);
let n = 0;
const kit = () => `dbkit${++n}`;
const spec = { version: 1, tables: { seen: { by: 'day' as const, columns: { habit: 'sym' as const, right: 'bool' as const } } } };
const cell = (t: { columns: Record<string, unknown> }, column: string): unknown[] => Array.from(t.columns[column] as ArrayLike<unknown>, (v) => (typeof v === 'bigint' ? Number(v) : v));
const SUMMED = '(select {from: {seen} by: habit n: (count right) right: (sum right) asc: habit})';

test('a kit that asks for a database where there is none is told so', () => {
  const b = bench(kit(), {});
  try { expect(() => b.core.db(spec)).toThrow('asks for a database where there is none'); }
  finally { b.dispose(); rmSync(b.dir, { recursive: true, force: true }); }
});

real('what a kit inserts is in the journal and in its own directory, and is asked by a query', () => {
  const name = kit();
  const b = bench(name, {}, { ray: ray() });
  try {
    const db = b.core.db(spec);
    db.insert('seen', [{ habit: 'drop-be', right: false }, { habit: 'drop-be', right: true }]);
    db.insert('seen', [{ habit: 'since-for', right: true }]);
    expect(b.notes(`${name}.db.seen.v1`)).toHaveLength(2);
    expect(existsSync(join(b.dir, `kit-${name}-v1`, 'seen'))).toBe(true);
    const t = db.ask(SUMMED);
    expect([cell(t, 'habit'), cell(t, 'n'), cell(t, 'right')]).toEqual([['drop-be', 'since-for'], [2, 1], [1, 1]]);
    expect(() => b.core.db(spec)).toThrow('already has its database');
    expect(() => db.insert('other', [{ habit: 'x' }])).toThrow('has no table other');
  } finally { b.dispose(); rmSync(b.dir, { recursive: true, force: true }); }
});

real('a body started again finds the rows on disk and adds none twice; a directory that was lost is made again from the journal', () => {
  const name = kit();
  const first = bench(name, {}, { ray: ray() });
  try {
    first.core.db(spec).insert('seen', [{ habit: 'drop-be', right: true }]);
    first.dispose();
    const second = bench(name, {}, { ray: ray(), dir: first.dir });
    const db = second.core.db(spec);
    expect(db.count('seen')).toBe(1);
    db.insert('seen', [{ habit: 'drop-be', right: false }]);
    second.dispose();
    rmSync(join(first.dir, `kit-${name}-v1`), { recursive: true, force: true });
    const third = bench(name, {}, { ray: ray(), dir: first.dir });
    expect(cell(third.core.db(spec).ask(SUMMED), 'n')).toEqual([2]);
    third.dispose();
  } finally { rmSync(first.dir, { recursive: true, force: true }); }
});

real('while the database is away an insert is kept by the journal and a question fails; when it is back the rows are there', () => {
  const name = kit();
  let there: Ray | null = null;
  const b = bench(name, {}, { ray: () => there });
  try {
    const db = b.core.db(spec);
    db.insert('seen', [{ habit: 'was-were', right: false }]);
    expect(b.notes(`${name}.db.seen.v1`)).toHaveLength(1);
    expect(() => db.ask(SUMMED)).toThrow('the database is away');
    there = ray();
    db.insert('seen', [{ habit: 'was-were', right: true }]);
    expect(cell(db.ask(SUMMED), 'n')).toEqual([2]);
  } finally { b.dispose(); rmSync(b.dir, { recursive: true, force: true }); }
});

real('a database started anew has the files and not the names: the tables are mounted again at the next question', () => {
  const name = kit();
  const b = bench(name, {}, { ray: ray() });
  try {
    const db = b.core.db(spec);
    db.insert('seen', [{ habit: 'drop-be', right: true }]);
    // As after a restart of the server: the name is bound to something that is no table.
    ray().run(`(set kit_${name}_seen 0)`);
    expect(db.count('seen')).toBe(1);
    expect(cell(db.ask(SUMMED), 'n')).toEqual([1]);
  } finally { b.dispose(); rmSync(b.dir, { recursive: true, force: true }); }
});

real('a layout that gains a table keeps the rows of the tables that did not change; a table whose columns changed begins empty', () => {
  const name = kit();
  const first = bench(name, {}, { ray: ray() });
  try {
    first.core.db(spec).insert('seen', [{ habit: 'drop-be', right: true }]);
    first.dispose();
    const wider = { version: 2, tables: { ...spec.tables, made: { columns: { id: 'str' as const } } } };
    const second = bench(name, {}, { ray: ray(), dir: first.dir });
    const db = second.core.db(wider);
    expect(db.count('seen')).toBe(1);
    expect(db.count('made')).toBe(0);
    expect(existsSync(join(first.dir, `kit-${name}-v1`))).toBe(false);
    second.dispose();
    const changed = { version: 3, tables: { seen: { ...spec.tables.seen, version: 2 }, made: wider.tables.made } };
    const third = bench(name, {}, { ray: ray(), dir: first.dir });
    expect(third.core.db(changed).count('seen')).toBe(0);
    third.dispose();
  } finally { rmSync(first.dir, { recursive: true, force: true }); }
});
