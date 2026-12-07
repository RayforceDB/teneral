import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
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
