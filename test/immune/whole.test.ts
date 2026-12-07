import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dropLeftAside, dropLeftUnfinished, writeWhole } from '../../immune/whole';

test('a file is written whole: its directory made, nothing left aside, what was there replaced', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'teneral-whole-')), 'a', 'b');
  const file = join(dir, 'state.json');
  writeWhole(file, 'one\n');
  writeWhole(file, Buffer.from('two\n'), { durable: true });
  expect(readFileSync(file, 'utf8')).toBe('two\n');
  expect(readdirSync(dir)).toEqual(['state.json']);
});

test('a file for the owner alone is the owner\'s from its first byte, and so is a directory made for it', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'teneral-whole-')), 'auth');
  writeWhole(join(dir, 'token'), 'secret', { mode: 0o600 });
  expect(statSync(join(dir, 'token')).mode & 0o777).toBe(0o600);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
});

test('a write that cannot be put in its place throws, leaves what was there and nothing aside', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-whole-'));
  mkdirSync(join(dir, 'taken', 'in the way'), { recursive: true });
  writeFileSync(join(dir, 'other'), 'kept');
  expect(() => writeWhole(join(dir, 'taken'), 'x')).toThrow();
  expect(readdirSync(dir).sort()).toEqual(['other', 'taken']);
});

test('what a killed writer left written aside is removed once it has lain a minute, and nothing else is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-test-aside-'));
  const left = join(dir, '.state.json.4242.0a1b2c3d.tmp');
  const fresh = join(dir, '.child.json.4243.0a1b2c3e.tmp');
  for (const path of [left, fresh, join(dir, 'state.json'), join(dir, '.env'), join(dir, 'notes.tmp'), join(dir, '.other.tmp')]) writeFileSync(path, 'x');
  const now = Date.now();
  utimesSync(left, new Date(now - 120_000), new Date(now - 120_000));
  expect(dropLeftAside([dir, join(dir, 'not-there')], now)).toEqual([left]);
  expect(readdirSync(dir).sort()).toEqual(['.child.json.4243.0a1b2c3e.tmp', '.env', '.other.tmp', 'notes.tmp', 'state.json']);
});

test('an install a killed start left unfinished in a cache is removed once nothing was written in it for a minute; one still being made, and what is finished, stay', () => {
  const cache = mkdtempSync(join(tmpdir(), 'teneral-test-unfinished-'));
  const now = Date.now(), old = new Date(now - 120_000);
  const tree = (name: string, ...files: string[]): string => {
    const dir = join(cache, name);
    mkdirSync(join(dir, 'node_modules', 'a'), { recursive: true });
    for (const file of files) writeFileSync(join(dir, 'node_modules', 'a', file), 'x');
    return dir;
  };
  const age = (path: string): void => { for (const p of [join(path, 'node_modules', 'a', 'index.js'), join(path, 'node_modules', 'a'), join(path, 'node_modules'), path]) utimesSync(p, old, old); };
  const left = tree('.0a1b2c3d-left', 'index.js'), made = tree('.0a1b2c3d-being-made', 'index.js', 'late.js'), done = tree('a9d37d97c36a6565', 'index.js');
  age(left); age(made); age(done);
  // Still being made: its directories are old, and one file deep in it was written a moment ago.
  utimesSync(join(made, 'node_modules', 'a', 'late.js'), new Date(now - 5_000), new Date(now - 5_000));
  const fetched = join(cache, 'ea20fd48.tar.gz.4242.tmp');
  writeFileSync(fetched, 'half');
  utimesSync(fetched, old, old);
  writeFileSync(join(cache, 'ea20fd48.tar.gz'), 'whole');
  utimesSync(join(cache, 'ea20fd48.tar.gz'), old, old);
  expect(dropLeftUnfinished([cache, join(cache, 'not-there')], now).sort()).toEqual([left, fetched].sort());
  expect(readdirSync(cache).sort()).toEqual(['.0a1b2c3d-being-made', 'a9d37d97c36a6565', 'ea20fd48.tar.gz']);
});
