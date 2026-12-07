import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dropLeftAside, writeWhole } from '../../immune/whole';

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
