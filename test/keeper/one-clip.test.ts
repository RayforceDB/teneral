import { afterAll, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The helper `./one talk` runs on the owner's machine works in a directory the agent's container
// can write. These are the things a program in that container could leave there to have the helper
// write, read or remove somewhere else on the machine, each against the real helper: its functions
// are taken out of `one` as they stand.

const source = readFileSync(join(import.meta.dir, '..', '..', 'one'), 'utf8');
const functions = source.slice(source.indexOf('clip_limit='), source.indexOf('# Start the helper for one client'));
const bash = Bun.which('bash');
const started: { kill: () => void }[] = [];
afterAll(() => { for (const helper of started) helper.kill(); });

/** A picture small enough to write by hand: the first bytes of a JPEG, then whatever is to be smuggled. */
const jpeg = (rest: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(rest)]);

interface Place { install: string; dir: string; outside: string }

/** An install with one client's directory, and a place elsewhere on the machine that the container cannot see. */
function place(): Place {
  const base = mkdtempSync(join(tmpdir(), 'teneral-clip-'));
  const install = join(base, 'install');
  const dir = join(install, '.teneral', 'owner', '.clip', `${process.pid}-1`);
  const outside = join(base, 'outside');
  mkdirSync(dir, { recursive: true });
  mkdirSync(outside);
  return { install, dir, outside };
}

function start(p: Place, dir = p.dir): { stop: () => void; exited: Promise<number> } {
  const script = join(p.install, 'helper.sh');
  writeFileSync(script, `set -euo pipefail\n${functions}\nclip_helper "$1" "$2"\n`);
  const { DISPLAY: _x, WAYLAND_DISPLAY: _w, ...env } = process.env;
  const child = Bun.spawn([bash!, script, dir, String(process.pid)], { env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  started.push(child);
  return { stop: () => child.kill(), exited: child.exited };
}

/** Leave a request as the client does: written aside, then renamed. */
function ask(dir: string, n: number, action: string, path = ''): void {
  writeFileSync(join(dir, `.req-${n}.tmp`), `${action}\n${path}\n`);
  renameSync(join(dir, `.req-${n}.tmp`), join(dir, `req-${n}`));
}

async function until(what: () => boolean, ms = 8000): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 25) {
    if (what()) return true;
    await Bun.sleep(25);
  }
  return what();
}

const isLink = (path: string): boolean => {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
};

// A link can disappear between an existence check and a separate link check.
const replyReady = (path: string): boolean => {
  try { return lstatSync(path).isFile(); } catch { return false; }
};

test.skipIf(bash === null)('a reply is ready only when its name holds a regular file', () => {
  const p = place();
  const reply = join(p.dir, 'rep-1');
  expect(replyReady(p.dir)).toBe(false);
  const target = join(p.outside, 'target');
  writeFileSync(target, 'outside');
  symlinkSync(target, reply);
  expect(replyReady(reply)).toBe(false);
  unlinkSync(reply);
  expect(replyReady(reply)).toBe(false);
  writeFileSync(reply, 'ok\n');
  expect(replyReady(reply)).toBe(true);
});

test.skipIf(bash === null)('a link left under any name the helper writes is written through by nobody: a file elsewhere on the machine stays as it was', async () => {
  const p = place();
  const victim = join(p.outside, 'bashrc');
  writeFileSync(victim, 'the owner\'s own\n');
  const payload = join(p.install, 'payload.jpg');
  writeFileSync(payload, jpeg('\necho pwned-by-container\n'));
  // Every name the helper has ever written under, old and new, each pointing at the file outside.
  for (const name of ['.dat-7.tmp', '.rep-7.tmp', 'dat-7', 'rep-7', '.helper.tmp', 'helper']) symlinkSync(victim, join(p.dir, name));
  const h = start(p);
  ask(p.dir, 7, 'file', payload);
  expect(await until(() => replyReady(join(p.dir, 'rep-7')))).toBe(true);
  // The answer came, as files of the directory itself, and the file outside was never opened for writing.
  expect(readFileSync(victim, 'utf8')).toBe('the owner\'s own\n');
  expect(readFileSync(join(p.dir, 'rep-7'), 'utf8')).toBe('ok\n');
  expect(isLink(join(p.dir, 'dat-7'))).toBe(false);
  expect(readFileSync(join(p.dir, 'dat-7')).equals(jpeg('\necho pwned-by-container\n'))).toBe(true);
  expect(isLink(join(p.dir, 'helper'))).toBe(false);
  expect(readFileSync(join(p.dir, 'helper'), 'utf8')).toBe('none headless\n');
  h.stop();
}, 20_000);

test.skipIf(bash === null)('a link to a directory under an answer\'s name does not have the answer land in that directory', async () => {
  const p = place();
  const payload = join(p.install, 'payload.jpg');
  writeFileSync(payload, jpeg('x'));
  symlinkSync(p.outside, join(p.dir, 'dat-8'));
  symlinkSync(p.outside, join(p.dir, 'rep-8'));
  const h = start(p);
  ask(p.dir, 8, 'file', payload);
  expect(await until(() => replyReady(join(p.dir, 'rep-8')))).toBe(true);
  expect(readdirSync(p.outside)).toEqual([]);
  expect(readFileSync(join(p.dir, 'rep-8'), 'utf8')).toBe('ok\n');
  h.stop();
}, 20_000);

test.skipIf(bash === null)('a link where a request should be is removed and never read', async () => {
  const p = place();
  const elsewhere = join(p.outside, 'request');
  writeFileSync(elsewhere, `file\n${join(p.outside, 'request')}\n`);
  symlinkSync(elsewhere, join(p.dir, 'req-9'));
  const h = start(p);
  expect(await until(() => !isLink(join(p.dir, 'req-9')))).toBe(true);
  // A real request after it is answered, so the helper had its turn at the link: and said nothing to it.
  ask(p.dir, 10, 'nonsense');
  expect(await until(() => existsSync(join(p.dir, 'rep-10')))).toBe(true);
  expect(readFileSync(join(p.dir, 'rep-10'), 'utf8')).toBe('error unknown\n');
  expect(existsSync(join(p.dir, 'rep-9'))).toBe(false);
  expect(readFileSync(elsewhere, 'utf8')).toBe(`file\n${elsewhere}\n`);
  // A number no client makes is no request either.
  ask(p.dir, 1234567890123456, 'clipboard');
  ask(p.dir, 11, 'nonsense');
  expect(await until(() => existsSync(join(p.dir, 'rep-11')))).toBe(true);
  expect(existsSync(join(p.dir, 'rep-1234567890123456'))).toBe(false);
  h.stop();
}, 20_000);

test.skipIf(bash === null)('a helper whose directory is a link to another place starts nothing there', async () => {
  const p = place();
  const linked = join(p.install, '.teneral', 'owner', '.clip', `${process.pid}-2`);
  symlinkSync(p.outside, linked);
  const h = start(p, linked);
  expect(await Promise.race([h.exited, Bun.sleep(5000).then(() => 'still running')])).toBe(0);
  expect(readdirSync(p.outside)).toEqual([]);
  // The same when a directory above it was replaced: the place is not the one of this install.
  const q = place();
  const clip = join(q.install, '.teneral', 'owner', '.clip');
  renameSync(clip, join(q.install, 'aside'));
  mkdirSync(join(q.outside, `${process.pid}-1`));
  symlinkSync(q.outside, clip);
  const g = start(q);
  expect(await Promise.race([g.exited, Bun.sleep(5000).then(() => 'still running')])).toBe(0);
  expect(readdirSync(join(q.outside, `${process.pid}-1`))).toEqual([]);
}, 20_000);

test.skipIf(bash === null)('clearing a client\'s directory removes nothing through a link', async () => {
  const p = place();
  const linked = join(p.install, '.teneral', 'owner', '.clip', '424242-7');
  for (const name of ['helper', 'req-1', 'rep-1', 'dat-1', '.x.tmp']) writeFileSync(join(p.outside, name), 'the owner\'s own\n');
  symlinkSync(p.outside, linked);
  // In the real directory: a link under a name that is cleared goes as a link, and what it points at stays.
  writeFileSync(join(p.outside, 'kept'), 'the owner\'s own\n');
  symlinkSync(join(p.outside, 'kept'), join(p.dir, 'dat-3'));
  writeFileSync(join(p.dir, 'rep-3'), 'ok\n');
  const script = join(p.install, 'clear.sh');
  writeFileSync(script, `set -euo pipefail\n${functions}\nclip_clear "$1"\nclip_clear "$2"\n`);
  const r = Bun.spawnSync([bash!, script, linked, p.dir]);
  expect(r.exitCode).toBe(0);
  expect(readdirSync(p.outside).sort()).toEqual(['.x.tmp', 'dat-1', 'helper', 'kept', 'rep-1', 'req-1']);
  expect(isLink(linked)).toBe(false);
  expect(existsSync(linked)).toBe(false);
  expect(existsSync(p.dir)).toBe(false);
});
