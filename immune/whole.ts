import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// The one way a file is written here so that whoever reads it sees all of it or none: written aside,
// under a name that starts with a dot and ends in `.tmp`, and renamed into place. This file loads
// nothing of the project, so that anything may load it.

/**
 * Writes `data` at `path`, whole or not at all; the directory is made when it is not there.
 * `mode`: the file is nobody's but the owner's from its first byte (0o600), and a directory made
 * for it is the owner's alone too. `durable`: flushed to the disk, and the directory with it, so
 * that the file is whole after a loss of power as well.
 */
export function writeWhole(path: string, data: string | Uint8Array, o: { mode?: number; durable?: boolean } = {}): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, ...(o.mode === undefined ? {} : { mode: 0o700 }) });
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  try {
    const fd = openSync(tmp, 'wx', o.mode ?? 0o666);
    try {
      let offset = 0;
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
      if (o.durable) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // The mode given to open is cut down by the umask but never widened; this is for a file system that ignores it.
    if (o.mode !== undefined) chmodSync(tmp, o.mode);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  if (!o.durable) return;
  try {
    const fd = openSync(dir, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { /* the rename stands; only its lasting through a power loss is not known */ }
}

/** The name `writeWhole` writes aside under: `.<name>.<pid>.<eight hex>.tmp`. */
const ASIDE = /^\..+\.[0-9]+\.[0-9a-f]{8}\.tmp$/;
/**
 * A file written aside is renamed within the moment it was written in. One that still lies there a
 * minute later was left by a writer that was killed in that moment: nothing will rename it, nothing
 * reads it, and it may hold a copy of a sign-in.
 */
const LEFT_AFTER_MS = 60_000;

/**
 * Removes what killed writers left written aside in `dirs`, not below them. Never throws: what cannot be
 * listed or removed stays. Returns what was removed. `now` is for tests.
 */
export function dropLeftAside(dirs: readonly string[], now = Date.now()): string[] {
  const dropped: string[] = [];
  for (const dir of dirs) {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!ASIDE.test(name)) continue;
      const path = join(dir, name);
      try {
        if (now - statSync(path).mtimeMs < LEFT_AFTER_MS) continue;
        rmSync(path, { force: true });
        dropped.push(path);
      } catch { /* stays */ }
    }
  }
  return dropped;
}

/** The name a cache gives what it is still making: a directory under a name that begins with a dot, or an archive being fetched (`<name>.<pid>.tmp`). */
const UNFINISHED = /^\..+|\.[0-9]+\.tmp$/;

/** When anything in `path`, or below it, was last written. */
function lastWritten(path: string): number {
  const s = lstatSync(path);
  if (!s.isDirectory()) return s.mtimeMs;
  return readdirSync(path).reduce((latest, name) => Math.max(latest, lastWritten(join(path, name))), s.mtimeMs);
}

/**
 * Removes from the caches `dirs` what an install or an unpacking that was killed left unfinished. One that is
 * still being made, by another program beside this one, is told from one that was left by silence, as a body
 * is: something is written in it all the time it is made, and one in which nothing was written for a minute
 * has nobody making it. `named` says which names are unfinished things, where a directory holds other dotted
 * names that are not. Never throws: what cannot be listed or removed stays. Returns what was removed.
 */
export function dropLeftUnfinished(dirs: readonly string[], now = Date.now(), named: RegExp = UNFINISHED): string[] {
  const dropped: string[] = [];
  for (const dir of dirs) {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!named.test(name)) continue;
      const path = join(dir, name);
      try {
        if (now - lastWritten(path) < LEFT_AFTER_MS) continue;
        rmSync(path, { recursive: true, force: true });
        dropped.push(path);
      } catch { /* stays */ }
    }
  }
  return dropped;
}
