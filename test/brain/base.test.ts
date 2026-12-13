import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baseDir, openBase, type BaseSpec } from '../../brain/base';
import { toRayDay } from '../../brain/ray';
import { library, ray } from './rayforce';

const real = test.skipIf(library === null);
const spec: BaseSpec = { version: 1, tables: {
  observations: { by: 'day', columns: { habit: 'sym', right: 'bool', said: 'str' } },
  standing: { columns: { topic: 'sym', stands: 'sym' } },
} };
const D13 = Date.parse('2026-12-13T10:00:00Z'), D14 = Date.parse('2026-12-14T10:00:00Z');
let n = 0;
/** A memory directory of its own, and a name of its own: every test file shares one database runtime. */
const fresh = () => ({ memory: mkdtempSync(join(tmpdir(), 'teneral-base-')), name: `t${++n}-base` });
const cell = (t: { columns: Record<string, unknown> }, column: string): unknown[] => Array.from(t.columns[column] as ArrayLike<unknown>, (v) => (typeof v === 'bigint' ? Number(v) : v));

test('a base lies beside the journal, in a directory named by its name and its layout\'s version', () => {
  expect(baseDir('/a/memory', 'kit-tutor', 3)).toBe('/a/memory/kit-tutor-v3');
});

real('rows inserted over two days are on disk when insert returns, and a query groups them', () => {
  const { memory, name } = fresh();
  try {
    let at = D13;
    const base = openBase(ray(), memory, name, spec, () => at);
    base.insert('observations', [{ habit: 'drop-be', right: false, said: 'We in Spain' }, { habit: 'since-for', right: true, said: 'for two years' }]);
    base.insert('observations', [{ habit: 'drop-be', right: true, said: 'We are in Spain' }]);
    at = D14;
    base.insert('observations', [{ habit: 'drop-be', right: true, said: 'They are late' }]);
    expect(readdirSync(join(base.dir, 'observations')).filter((d) => !d.startsWith('.')).sort()).toEqual(['2026.12.13', '2026.12.14']);
    // Another opening of the same directory, as after a restart: nothing was kept in memory alone.
    const again = openBase(ray(), memory, name, spec, () => at);
    expect(again.count('observations')).toBe(4);
    const t = again.ask('(select {from: {observations} by: habit seen: (count said) right: (sum right) last: (max date) asc: habit})');
    expect(cell(t, 'habit')).toEqual(['drop-be', 'since-for']);
    expect(cell(t, 'seen')).toEqual([3, 1]);
    expect(cell(t, 'right')).toEqual([2, 1]);
    expect(cell(t, 'last')).toEqual([toRayDay('2026-12-14T00:00:00Z'), toRayDay('2026-12-13T00:00:00Z')]);
  } finally { rmSync(memory, { recursive: true, force: true }); }
});

real('a table nothing was inserted into is asked like any other, and answers with no rows', () => {
  const { memory, name } = fresh();
  try {
    const base = openBase(ray(), memory, name, spec, () => D13);
    expect(base.count('observations')).toBe(0);
    expect(base.ask('(select {from: {observations} where: (== date 2026.12.13) habit: habit})').rows).toBe(0);
    expect(base.count('standing')).toBe(0);
  } finally { rmSync(memory, { recursive: true, force: true }); }
});

real('a table that is not by day is added to, or replaced whole', () => {
  const { memory, name } = fresh();
  try {
    const base = openBase(ray(), memory, name, spec, () => D13);
    base.insert('standing', [{ topic: 'be-present', stands: 'explained' }]);
    base.insert('standing', [{ topic: 'be-present', stands: 'practice' }]);
    expect(base.count('standing')).toBe(2);
    base.put('standing', [{ topic: 'be-present', stands: 'mastered' }]);
    expect(cell(openBase(ray(), memory, name, spec).ask('(select {from: {standing} stands: stands})'), 'stands')).toEqual(['mastered']);
    expect(() => base.put('observations', [])).toThrow('its past is closed');
  } finally { rmSync(memory, { recursive: true, force: true }); }
});

real('what the journal holds beyond the table is appended, each row on the day it was given, and nothing twice', () => {
  const { memory, name } = fresh();
  try {
    const d13 = toRayDay('2026-12-13T00:00:00Z'), d14 = toRayDay('2026-12-14T00:00:00Z');
    const held = [
      { day: d13, rows: [{ habit: 'drop-be', right: false, said: 'a' }, { habit: 'drop-be', right: true, said: 'b' }] },
      { day: d13, rows: [{ habit: 'was-were', right: false, said: 'c' }] },
      { day: d14, rows: [{ habit: 'was-were', right: true, said: 'd' }] },
    ];
    const base = openBase(ray(), memory, name, spec, () => D14);
    // The table holds the first of them already: it was inserted before the database went away.
    base.insert('observations', held[0]!.rows, d13);
    expect(base.catchUp('observations', held)).toBe(2);
    expect(base.catchUp('observations', held)).toBe(0);
    expect(cell(base.ask('(select {from: {observations} said: said date: date})'), 'said')).toEqual(['a', 'b', 'c', 'd']);
    expect(cell(base.ask('(select {from: {observations} by: date n: (count said)})'), 'n')).toEqual([3, 1]);
    // A directory that was lost is made again whole.
    rmSync(base.dir, { recursive: true, force: true });
    const anew = openBase(ray(), memory, name, spec, () => D14);
    expect(anew.catchUp('observations', held)).toBe(4);
    expect(anew.count('observations')).toBe(4);
  } finally { rmSync(memory, { recursive: true, force: true }); }
});

real('a row that claims an earlier day than the last one on disk is laid with the last: the past is closed', () => {
  const { memory, name } = fresh();
  try {
    const base = openBase(ray(), memory, name, spec, () => D14);
    base.insert('observations', [{ habit: 'a', right: true, said: 'x' }]);
    base.insert('observations', [{ habit: 'b', right: true, said: 'y' }], toRayDay('2026-12-01T00:00:00Z'));
    expect(readdirSync(join(base.dir, 'observations')).filter((d) => !d.startsWith('.'))).toEqual(['2026.12.14']);
    expect(base.count('observations')).toBe(2);
  } finally { rmSync(memory, { recursive: true, force: true }); }
});

real('another version is another directory, and this name\'s other versions are removed', () => {
  const { memory, name } = fresh();
  try {
    openBase(ray(), memory, name, spec, () => D13).insert('standing', [{ topic: 't', stands: 'new' }]);
    mkdirSync(join(memory, 'store-v4'));
    const next = openBase(ray(), memory, name, { ...spec, version: 2 }, () => D13);
    expect(next.count('standing')).toBe(0);
    expect(existsSync(baseDir(memory, name, 1))).toBe(false);
    expect(existsSync(join(memory, 'store-v4'))).toBe(true);
  } finally { rmSync(memory, { recursive: true, force: true }); }
});

real('names that a query would read otherwise are refused, and a question names only tables the base has', () => {
  const { memory, name } = fresh();
  try {
    expect(() => openBase(ray(), memory, 'Kit Tutor', spec)).toThrow('small letters, digits and hyphens');
    expect(() => openBase(ray(), memory, name, { version: 1, tables: { t: { by: 'day', columns: { date: 'date' } } } })).toThrow('cannot have a column named date');
    expect(() => openBase(ray(), memory, name, { version: 1, tables: { t: { columns: { at: 'timestamp' } } } })).toThrow('cannot have a column named at');
    const base = openBase(ray(), memory, name, spec, () => D13);
    expect(() => base.ask('(count {memories})')).toThrow('has no table memories');
    expect(() => base.insert('memories', [{}])).toThrow('has no table memories');
  } finally { rmSync(memory, { recursive: true, force: true }); }
});
