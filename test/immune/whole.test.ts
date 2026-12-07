import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeWhole } from '../../immune/whole';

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
