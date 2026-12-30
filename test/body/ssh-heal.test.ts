import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureSshLinks, sshHeal } from '../../body/ssh-heal';

const makeKeyDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssh-heal-keys-'));
  writeFileSync(join(dir, 'id_rsa'), 'PRIVATE');
  writeFileSync(join(dir, 'id_rsa.pub'), 'PUBLIC');
  writeFileSync(join(dir, 'ssh_known_hosts'), 'HOSTS');
  return dir;
};
const makeHome = () => mkdtempSync(join(tmpdir(), 'ssh-heal-home-'));

test('ensureSshLinks reports unavailable when there is no private key', () => {
  const home = makeHome();
  const empty = mkdtempSync(join(tmpdir(), 'ssh-heal-empty-'));
  expect(ensureSshLinks(empty, home)).toBe('unavailable');
});

test('ensureSshLinks reports unavailable when home is empty', () => {
  const keys = makeKeyDir();
  expect(ensureSshLinks(keys, '')).toBe('unavailable');
});

test('ensureSshLinks links a fresh ephemeral home and is then present', () => {
  const keys = makeKeyDir();
  const home = makeHome();
  expect(ensureSshLinks(keys, home)).toBe('linked');
  expect(existsSync(join(home, '.ssh', 'id_rsa'))).toBe(true);
  expect(readlinkSync(join(home, '.ssh', 'id_rsa'))).toBe(join(keys, 'id_rsa'));
  expect(ensureSshLinks(keys, home)).toBe('present');
});

test('ensureSshLinks repairs a stale file where a symlink belongs', () => {
  const keys = makeKeyDir();
  const home = makeHome();
  const sshDir = join(home, '.ssh');
  mkdirSync(sshDir, { recursive: true });
  writeFileSync(join(sshDir, 'id_rsa'), 'stale');
  expect(ensureSshLinks(keys, home)).toBe('linked');
  expect(readlinkSync(join(sshDir, 'id_rsa'))).toBe(join(keys, 'id_rsa'));
});

test('sshHeal returns a working sensor that wires up and stops cleanly', () => {
  const keys = makeKeyDir();
  const lines: string[] = [];
  const sensor = sshHeal({ sshAuthDir: keys, log: (l) => lines.push(l) });
  const stop = sensor(() => {});
  expect(typeof stop).toBe('function');
  stop(); // must not throw and must clear its timers
  expect(lines).toEqual([]);
});
