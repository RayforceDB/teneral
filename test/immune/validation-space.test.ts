import { expect, test } from 'bun:test';
import { requireValidationSpace } from '../../immune/validation-space';
import { beginValidation } from '../../immune/validation';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo } from '../helpers';

const source = (path: string) => readFileSync(join(import.meta.dir, '../..', path), 'utf8');

test('the measured default admits exactly 20 decimal GB and refuses one byte less', () => {
  requireValidationSpace(20_000_000_000n, undefined);
  expect(() => requireValidationSpace(19_999_999_999n, undefined)).toThrow('requires 20000000000 free bytes');
});

test('positive byte overrides are exact, even above Number.MAX_SAFE_INTEGER', () => {
  requireValidationSpace(1n, '1');
  requireValidationSpace(9007199254740993n, '9007199254740993');
  expect(() => requireValidationSpace(9007199254740992n, '9007199254740993')).toThrow('9007199254740992 available');
});

test('an invalid override is not treated as an unset override', () => {
  for (const bad of ['', '0', '01', '-1', '+1', '1.5', '1e3', ' 1', '1\n', '20GB']) {
    expect(() => requireValidationSpace(20_000_000_000n, bad)).toThrow('TENERAL_VALIDATION_MIN_BYTES');
  }
});

// Exercise Bun discovery and the real preload, not a reconstruction of its argv.
test.skipIf(process.platform !== 'linux')('an exact path, unlike its substring filter, selects only one duplicate suffix', () => {
  const { dir } = makeRepo({
    'bunfig.toml': source('bunfig.toml'), 'test/tmp.ts': source('test/tmp.ts'),
    'immune/lease.ts': source('immune/validation.ts'),
    'immune/validation.ts': `import { beginValidation as begin } from './lease'; export { removeTree } from './lease';
      export const beginValidation = (at, opts) => begin(at, { ...opts, lock: process.cwd() + '/.fixture-lock' });`,
    'immune/validation-space.ts': source('immune/validation-space.ts'),
    'test/a.test.ts': "import { test } from 'bun:test'; test('first', () => {});",
    'other/test/a.test.ts': "import { test } from 'bun:test'; test('second', () => {});",
  });
  const tmp = join(dir, '.tmp');
  mkdirSync(tmp);
  const run = (arg: string, minimum: string, scratch = tmp) => Bun.spawnSync([process.execPath, 'test', arg], {
    cwd: dir, timeout: 5000, env: { ...process.env, TENERAL_VALIDATION_MIN_BYTES: minimum, TMPDIR: scratch, TENERAL_ADMITTED_TEST_TMP: tmp },
  });
  const filter = 'test/a.test.ts', high = '99999999999999999999';
  const broad = run(filter, '1');
  expect(broad.exitCode).toBe(0);
  expect(broad.stderr.toString()).toContain('2 pass');
  const refused = run(filter, high);
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr.toString()).toContain(`requires ${high} free bytes`);
  // A synthetic admitted floor above host capacity makes a second check
  // observable. Both real preload processes must find the nested receipt.
  const lock = join(dir, ".fixture-lock");
  const serial = beginValidation(tmp, { lock });
  try {
    const gate = beginValidation(serial.dir, { lock, minimum: BigInt(high), admit() {} });
    try {
      for (const stage of ["test", "other/test"]) {
        const child = run(stage, high, gate.dir);
        expect(child.stderr.toString()).toContain("0 fail");
        expect(child.exitCode).toBe(0);
      }
    } finally { gate.finish(); }
  } finally { serial.finish(); }
  for (const exact of [`./${filter}`, join(dir, filter)]) {
    const r = run(exact, high);
    expect(r.exitCode).toBe(0);
    expect(r.stderr.toString()).toContain('1 pass');
  }
});

test('nested stages inherit a checked floor only within its admitted subtree', () => {
  const { dir } = makeRepo({ file: 'fixture' });
  const lock = join(dir, 'private-lock');
  const holder = beginValidation(dir, { lock }); // serialization only
  const refused = { lock, minimum: 7n, admit() { throw Error('floor checked'); } };
  try {
    expect(() => beginValidation(holder.dir, refused)).toThrow('floor checked');
    const gate = beginValidation(holder.dir, { ...refused, admit() {} });
    try {
      for (const minimum of [6n, 7n]) beginValidation(gate.dir, { ...refused, minimum }).finish();
      expect(() => beginValidation(gate.dir, { ...refused, minimum: 8n })).toThrow('floor checked');
      expect(() => beginValidation(holder.dir, refused)).toThrow('floor checked');
      expect(() => beginValidation(dir, refused)).toThrow('validation busy');
    } finally { gate.finish(); }
  } finally { holder.finish(); }
});

test('a receipt must identify the live locking descriptor and original scratch', () => {
  const { dir } = makeRepo({ file: 'fixture' });
  const lock = join(dir, 'private-lock');
  const opts = { lock, minimum: 7n, admit() {} };
  const holder = beginValidation(dir, opts);
  try {
    const path = join(lock, 'owner'), saved = readFileSync(path, 'utf8');
    writeFileSync(path, JSON.stringify({ ...JSON.parse(saved), fd: -1 }));
    expect(() => beginValidation(holder.dir, opts)).toThrow('validation busy');
    writeFileSync(path, saved);
    renameSync(holder.dir, holder.dir + '.original');
    mkdirSync(holder.dir);
    try { expect(() => beginValidation(holder.dir, opts)).toThrow('validation busy'); }
    finally {
      renameSync(holder.dir, holder.dir + '.replacement');
      renameSync(holder.dir + '.original', holder.dir);
    }
  } finally { holder.finish(); }
});
