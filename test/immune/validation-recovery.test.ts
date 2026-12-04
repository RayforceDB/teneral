import { beforeEach, afterEach, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import * as leases from '../../immune/validation';
import { git } from '../../immune/gates';
import { makeRepo } from '../helpers';

const { beginValidation, hasHolderAncestor } = leases;

// Gate APIs use the default lease unless intercepted. Never contend with or
// archive receipts from a real validator, even when running just this file.
let restore: () => void;
beforeEach(() => {
  const lock = join(mkdtempSync(join(tmpdir(), 'fixture-')), 'lock');
  const spy = spyOn(leases, 'beginValidation').mockImplementation((at, options) =>
    beginValidation(at, { lock, ...options }));
  restore = () => spy.mockRestore();
});
afterEach(() => restore());

// A real holder, but only a synthetic repository, private lock and tiny files.
test('a kill releases the lease and retains a surviving child checkout and registration', async () => {
  const { dir: repo, seed } = makeRepo({ file: 'committed' });
  const parent = join(repo, '.teneral'), lock = join(repo, 'test-lock');
  mkdirSync(parent);
  const proc = Bun.spawn([process.execPath, '-e', `import { beginValidation } from ${JSON.stringify(join(import.meta.dir, '../../immune/validation.ts'))};
    const r = beginValidation(process.argv[1], { lock: process.argv[2], gate: true });
    const child = Bun.spawn(["sleep", "60"], { cwd: r.dir, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    console.log(JSON.stringify([r.dir, child.pid])); setInterval(() => {}, 1000);`, parent, lock], { stdout: 'pipe' });
  const reader = proc.stdout.getReader();
  let stale: string, child: number | undefined;
  try {
    try {
      [stale, child] = JSON.parse(new TextDecoder().decode((await reader.read()).value));
      git(repo, 'worktree', 'add', '--detach', stale, seed);
      expect(() => beginValidation(parent, { lock })).toThrow('busy');
      const file = join(repo, 'outside');
      writeFileSync(file, 'kept', { mode: 0o400 });
      linkSync(file, join(stale, 'linked')); symlinkSync(repo, join(stale, 'outside'));
    } finally { proc.kill('SIGKILL'); await proc.exited; }
    const keep = join(parent, 'gate-validation-foreign'); mkdirSync(keep);
    const next = beginValidation(parent, { lock, gate: true });
    try {
      git(repo, 'worktree', 'add', '--detach', next.dir, seed);
      linkSync(join(repo, 'outside'), join(next.dir, 'linked')); symlinkSync(repo, join(next.dir, 'outside'));
      expect(readlinkSync(`/proc/${child}/cwd`)).toBe(stale);
      expect(readFileSync(join(stale, 'file'), 'utf8')).toBe('committed');
      expect(existsSync(join(repo, '.git/worktrees', basename(stale)))).toBe(true);
      expect(git(stale, 'rev-parse', 'HEAD')).toBe(seed);
      expect(existsSync(keep)).toBe(true);
      const nested = beginValidation(next.dir, { lock });
      nested.finish();
      chmodSync(next.dir, 0);
    } finally { next.finish(); }
    expect(existsSync(next.dir)).toBe(false);
    expect(existsSync(join(repo, '.git/worktrees', basename(next.dir)))).toBe(false);
    expect(readFileSync(join(repo, 'outside'), 'utf8')).toBe('kept');
    expect(statSync(join(repo, 'outside')).mode & 0o777).toBe(0o400);
    const receipts = readdirSync(lock).filter(n => n.startsWith('leftover-'));
    expect(receipts).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(lock, receipts[0]!, 'owner'), 'utf8')).dir).toBe(stale);
  } finally { if (child) process.kill(child); }
});

test('replaced scratch is reported, not deleted, and cleanup cannot wedge admission', () => {
  const parent = mkdtempSync(join(tmpdir(), 'lease-')), lock = join(parent, 'lock');
  const run = beginValidation(parent, { lock });
  renameSync(run.dir, run.dir + '.original'); mkdirSync(run.dir);
  expect(() => run.finish()).toThrow('scratch replaced');
  const next = beginValidation(parent, { lock });
  next.finish();
  expect(existsSync(run.dir)).toBe(true);
});
test('private package sealing and failed staging cleanup preserve linked files', async () => {
  const { providePackages } = await import('../../immune/packages');
  const packages = { manifest: '{"dependencies":{"p":"1"}}', lock: '{"packages":{"p":["sha512-AAAA"]}}' };
  const parent = mkdtempSync(join(tmpdir(), 'packages-'));
  const sentinel = join(parent, 'foreign');
  writeFileSync(sentinel, 'keep', { mode: 0o640 });
  for (const code of [1, 0]) {
    const result = await providePackages(parent, packages, { install: async dir => {
      const modules = join(dir, 'node_modules'); mkdirSync(modules);
      linkSync(sentinel, join(modules, 'linked')); symlinkSync(parent, join(modules, 'outside'));
      if (code) chmodSync(modules, 0);
      return { code, output: '' };
    } });
    expect(!!result.problem).toBe(!!code);
    if (code) expect(readdirSync(join(parent, '.teneral/packages'))).toEqual([]);
    expect(statSync(sentinel).mode & 0o777).toBe(0o640);
    if ('dir' in result && result.dir) expect(statSync(join(result.dir, 'node_modules/linked')).mode & 0o777).toBe(0o440);
  }
});

test('offer seed checks run the named commit, not the dirty checkout, without touching a foreign gate', async () => {
  const { runSeedGates } = await import('../../immune/gates');
  const { makeRepo } = await import('../helpers');
  const { dir, seed } = makeRepo({ 'body/value': 'committed' });
  writeFileSync(join(dir, 'body/value'), 'dirty');
  const foreign = join(dir, '.teneral/gate-offer-' + seed.slice(0, 12));
  mkdirSync(foreign, { recursive: true }); writeFileSync(join(foreign, 'sentinel'), 'keep');
  expect(await runSeedGates(dir, seed, [{ gate: 'content', cmd: ['grep', '-qx', 'committed', 'body/value'] }], { smoke: false })).toMatchObject({ ok: true });
  expect(readFileSync(join(foreign, 'sentinel'), 'utf8')).toBe('keep');
  expect(readFileSync(join(dir, 'body/value'), 'utf8')).toBe('dirty');
});

test('cleanup warning preserves a decided gate and the next checkout works', async () => {
  const { runGates } = await import('../../immune/gates');
  const { dir, seed } = makeRepo({ file: 'committed' });
  const r = await runGates(dir, seed, seed, [{ gate: 'example', cmd: ['sh', '-c',
    'here=$PWD; cd ..; mv "$here" "$here.saved" && mkdir "$here" && exit 42'] }]);
  expect(r).toMatchObject({ ok: false, gate: 'example' });
  expect(await runGates(dir, seed, seed, [{ gate: 'ok', cmd: ['true'] }])).toMatchObject({ ok: true });
});

test('PID 1 is an eligible holder but a reused PID is not', () => {
  const inspect = (p: number) => ({ parent: p === 1 ? 0 : 1, tick: String(p) });
  expect(hasHolderAncestor(1, '1', 17, inspect)).toBe(true);
  expect(hasHolderAncestor(1, 'old', 17, inspect)).toBe(false);
});

test('staging replacement is reported without masking the install verdict', async () => {
  const { providePackages } = await import('../../immune/packages');
  const packages = { manifest: '{"dependencies":{"p":"1"}}', lock: '{"packages":{"p":["sha512-AAAA"]}}' };
  const parent = mkdtempSync(join(tmpdir(), 'packages-'));
  const sentinel = join(parent, 'foreign');
  writeFileSync(sentinel, 'keep');
  let replacement = '';
  const result = await providePackages(parent, packages, { install: async dir => {
    replacement = dir;
    renameSync(dir, dir + '.saved'); symlinkSync(parent, dir);
    return { code: 1, output: 'registry timed out' };
  } });
  expect(result.problem).toContain('registry timed out');
  expect(result).toMatchObject({ unreachable: true });
  expect(readlinkSync(replacement)).toBe(parent);
  expect(readFileSync(sentinel, 'utf8')).toBe('keep');
});
