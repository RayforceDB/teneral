import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, createReadStream, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { crc32, createGunzip, inflateRawSync } from 'node:zlib';

// An organ is a native dependency the body adopts: a release archive somebody else published,
// pinned in the body by its hash. The pin is in git and mutates with the body; the bytes are not.
// They lie in a cache beside the worktrees, named by their hash, so a generation always finds
// the organ it was gated with, and the one before it finds its own again after a rollback.
//
//   .teneral/organs/archives/<sha256>.tar.gz   put there by the agent, never trusted: the stem hashes it itself
//   .teneral/organs/archives/<sha256>.zip      the same, for an organ published as a zip archive
//   .teneral/organs/trees/<sha256>/            unpacked by the stem, once
//   .teneral/organs/sets/<id>/<name>           a link per pinned organ: what TENERAL_ORGANS names
//
// Nothing here reaches the network, and nothing here deletes an archive or a tree.

/** Where the body's pins are, in every commit that has any: what it acts with. */
export const ORGANS_FILE = 'body/organs.json';
/**
 * Where the brain's pins are: the engines it remembers and thinks with, such as the database its
 * memory lives in. They are no organs of the body, but they are pinned, cached, checked, handed
 * over and rolled back by exactly the same means, and found by name in the same directory.
 */
export const ENGINES_FILE = 'brain/engines.json';
/** Organs and engines one individual may pin, together. */
export const MAX_ORGANS = 16;
/** Bytes of one archive as it lies in the cache. */
export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
/** Bytes of the files one archive unpacks to. */
export const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;
/** Files, directories and links in one archive. */
export const MAX_ENTRIES = 20_000;

export interface Organ {
  name: string;
  /** Where the archive was published. The stem never fetches it; it is what a message tells the agent or the owner to download. */
  url: string;
  /** SHA-256 of the archive, lowercase hex. The archive and its unpacked tree are both cached under it. */
  sha256: string;
  /** A directory inside the archive that is the organ's root, when the archive wraps everything in one. '' for the archive's own top. */
  dir: string;
  /** A command that shows the organ works here, run in the organ's root; its first word is a file in the organ. */
  check?: string[];
}

const NAME = /^[a-z0-9-]{1,40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const KEYS = new Set(['url', 'sha256', 'dir', 'check']);

/** The parts of a path that stays inside the directory it is read from, or null: absolute, climbing, or holding a NUL. */
function inside(path: string): string[] | null {
  if (path.includes('\0') || path.startsWith('/')) return null;
  const parts = path.split('/').filter((part) => part !== '' && part !== '.');
  return parts.includes('..') ? null : parts;
}

/** What one commit pins: the text of its body/organs.json and of its brain/engines.json, each null when the commit has no such file. */
export interface Pins {
  organs: string | null;
  engines: string | null;
}

/**
 * Everything a commit pins, the body's organs and the brain's engines, as one list: each is found
 * by its name in TENERAL_ORGANS, so a name stands for one thing. Throws as `parseOrgans` does.
 */
export function parsePins(pins: Pins): Organ[] {
  const organs = parseOrgans(pins.organs);
  const engines = parseOrgans(pins.engines, ENGINES_FILE);
  const twice = engines.find((engine) => organs.some((organ) => organ.name === engine.name));
  if (twice !== undefined) throw new Error(`${ENGINES_FILE}: ${twice.name} is pinned in ${ORGANS_FILE} as well; a name stands for one thing`);
  if (organs.length + engines.length > MAX_ORGANS) throw new Error(`${ORGANS_FILE} and ${ENGINES_FILE} pin ${organs.length + engines.length} together; the limit is ${MAX_ORGANS}`);
  return [...organs, ...engines];
}

/**
 * The pins a body holds. `text` is what `body/organs.json` contains, or null when the commit has
 * no such file: that, and `{}`, mean no organs. Throws, naming the organ and the field, for
 * anything that is not exactly the shape; a field nobody defined is refused, not ignored.
 */
export function parseOrgans(text: string | null, file: string = ORGANS_FILE): Organ[] {
  if (text === null) return [];
  const bad = (what: string): never => { throw new Error(`${file}: ${what}`); };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return bad(`is not JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return bad('must be an object that maps an organ\'s name to its pin');
  const entries = Object.entries(parsed);
  if (entries.length > MAX_ORGANS) bad(`pins ${entries.length} organs; the limit is ${MAX_ORGANS}`);
  return entries.map(([name, value]): Organ => {
    if (!NAME.test(name)) bad(`an organ's name must be 1 to 40 characters of a-z, 0-9 and "-"; ${JSON.stringify(name)} is not`);
    const at = `organ ${name}`;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) bad(`${at} must be an object with "url" and "sha256"`);
    const pin = value as Record<string, unknown>;
    const unknown = Object.keys(pin).filter((key) => !KEYS.has(key));
    if (unknown.length > 0) bad(`${at} has a field that is not known: ${unknown.join(', ')}. The fields are url, sha256, dir and check`);
    const { url, sha256, dir, check } = pin;
    if (typeof url !== 'string' || url.length > 2000 || !/^https:\/\/[^\s/]+\/\S+$/.test(url) || !URL.canParse(url)) {
      bad(`${at}: "url" must be an https address of the archive`);
    }
    if (!/\.(tar\.gz|zip)$/.test(new URL(url as string).pathname)) bad(`${at}: "url" must name a .tar.gz or .zip archive; no other kind is unpacked`);
    if (typeof sha256 !== 'string' || !SHA256.test(sha256)) bad(`${at}: "sha256" must be the archive's SHA-256 as 64 lowercase hex characters`);
    let root = '';
    if (dir !== undefined) {
      const parts = typeof dir === 'string' && dir.length <= 200 ? inside(dir) : null;
      if (parts === null || parts.length === 0) bad(`${at}: "dir" must be a directory inside the archive, as a relative path without ".."`);
      root = parts!.join('/');
    }
    if (check !== undefined) {
      const words = Array.isArray(check) && check.length >= 1 && check.length <= 16
        && check.every((word) => typeof word === 'string' && word.length <= 500 && !word.includes('\0'));
      if (!words) bad(`${at}: "check" must be a command as a list of 1 to 16 strings`);
      const program = inside((check as string[])[0]!);
      if (program === null || program.length === 0) {
        bad(`${at}: the first word of "check" must be a file in the organ, as a relative path without ".."`);
      }
    }
    return { name, url: url as string, sha256: sha256 as string, dir: root, ...(check !== undefined ? { check: check as string[] } : {}) };
  });
}

/** The cache of an install: `root` is the main checkout, the one that holds `.teneral/`. */
export function organCache(root: string): { archives: string; trees: string; sets: string } {
  const home = join(root, '.teneral', 'organs');
  return { archives: join(home, 'archives'), trees: join(home, 'trees'), sets: join(home, 'sets') };
}

/** The two kinds of archive that are unpacked, told by the end of the address a pin gives. */
export type ArchiveKind = 'tar.gz' | 'zip';
export const archiveKind = (organ: Pick<Organ, 'url'>): ArchiveKind => (new URL(organ.url).pathname.endsWith('.zip') ? 'zip' : 'tar.gz');
/** Where the archive with this hash has to lie. */
export const archivePath = (root: string, sha256: string, kind: ArchiveKind = 'tar.gz'): string => join(organCache(root).archives, `${sha256}.${kind}`);
/** Where the archive of this organ has to lie. */
export const archiveOf = (root: string, organ: Organ): string => archivePath(root, organ.sha256, archiveKind(organ));
/** Where the archive with this hash is unpacked. */
export const treePath = (root: string, sha256: string): string => join(organCache(root).trees, sha256);

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** SHA-256 of a file, read in pieces. */
function hashFile(path: string): string {
  const hash = createHash('sha256');
  const piece = Buffer.alloc(1024 * 1024);
  const fd = openSync(path, 'r');
  try {
    for (;;) {
      const n = readSync(fd, piece, 0, piece.length, null);
      if (n === 0) break;
      hash.update(piece.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/** Why the cached archive of `organ` cannot be used, or null when it is there and is the bytes that were pinned. */
export function archiveProblem(root: string, organ: Organ): string | null {
  const path = archiveOf(root, organ);
  let stat: ReturnType<typeof lstatSync> | null = null;
  try { stat = lstatSync(path); } catch { /* not there */ }
  if (stat === null) {
    return `archive ${organ.sha256} is not in the cache at ${path}; download ${organ.url} there first (under another name, then rename it)`;
  }
  if (!stat.isFile()) return `${path} is not a regular file; the archive itself has to lie there`;
  if (stat.size > MAX_ARCHIVE_BYTES) return `the archive at ${path} is ${stat.size} bytes; the limit is ${MAX_ARCHIVE_BYTES}`;
  let actual: string;
  try {
    actual = hashFile(path);
  } catch (err) {
    return `the archive at ${path} cannot be read: ${reasonOf(err)}`;
  }
  if (actual !== organ.sha256) {
    return `the file at ${path} has sha256 ${actual}, not the pinned ${organ.sha256}; download it again, or pin the hash its publisher gives`;
  }
  return null;
}

/** Hands out a stream's bytes in the amounts asked for. */
class Bytes {
  private held: Buffer = Buffer.alloc(0);
  private ended = false;

  constructor(private readonly source: AsyncIterator<Buffer>) {}

  private async more(): Promise<boolean> {
    if (this.ended) return false;
    const next = await this.source.next();
    if (next.done) {
      this.ended = true;
      return false;
    }
    this.held = this.held.length === 0 ? next.value : Buffer.concat([this.held, next.value]);
    return true;
  }

  /** Exactly `n` bytes, or null when the stream ends first. */
  async take(n: number): Promise<Buffer | null> {
    while (this.held.length < n) if (!await this.more()) return null;
    const out = this.held.subarray(0, n);
    this.held = this.held.subarray(n);
    return out;
  }

  /** The next `n` bytes, piece by piece, to `sink`. False when the stream ends first. */
  async pass(n: number, sink: (piece: Buffer) => void): Promise<boolean> {
    let left = n;
    while (left > 0) {
      if (this.held.length === 0 && !await this.more()) return false;
      const piece = this.held.subarray(0, left);
      this.held = this.held.subarray(piece.length);
      left -= piece.length;
      sink(piece);
    }
    return true;
  }
}

/** A number as a tar header holds it: octal digits, or, with the top bit set, a binary number. */
function tarNumber(field: Buffer): number {
  if ((field[0]! & 0x80) !== 0) {
    let value = 0;
    for (let i = 1; i < field.length; i++) value = value * 256 + field[i]!;
    return value;
  }
  const digits = field.toString('latin1').replace(/\0.*$/s, '').trim();
  return digits === '' ? 0 : Number.parseInt(digits, 8);
}

const tarText = (field: Buffer): string => {
  const end = field.indexOf(0);
  return field.toString('utf8', 0, end === -1 ? field.length : end);
};

/** The records of a pax header: `<length> <key>=<value>\n`, the length counting the whole record. */
function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    const length = space === -1 ? Number.NaN : Number(data.toString('latin1', at, space));
    if (!Number.isInteger(length) || length <= space - at + 1 || at + length > data.length) throw new Error('it holds an extended header that cannot be read');
    const record = data.toString('utf8', space + 1, at + length - 1);
    const equals = record.indexOf('=');
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    at += length;
  }
  return records;
}

/** Makes the directories `parts` name under `dest`, one by one, and refuses to pass through anything that is not one. */
function enterDir(dest: string, parts: string[], entry: string): string {
  let dir = dest;
  for (const part of parts) {
    dir = join(dir, part);
    let stat: ReturnType<typeof lstatSync> | null = null;
    try { stat = lstatSync(dir); } catch { /* to be made */ }
    if (stat === null) mkdirSync(dir, { mode: 0o755 });
    else if (!stat.isDirectory()) throw new Error(`entry ${JSON.stringify(entry)} would be written through ${JSON.stringify(parts.join('/'))}, which is not a directory`);
  }
  return dir;
}
function isTaken(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}
/** Throws unless the link `name`, at `parts`, to `target` stays inside: it may only climb first and then descend, and not above the top. */
function checkLink(name: string, parts: string[], target: string): void {
  const steps = target.includes('\0') || target.startsWith('/') ? null : target.split('/').filter((step) => step !== '' && step !== '.');
  const up = steps?.findIndex((step) => step !== '..') ?? 0;
  const climbs = steps === null ? 0 : (up === -1 ? steps.length : up);
  if (steps === null || steps.length === 0 || steps.slice(climbs).includes('..') || climbs > parts.length - 1) {
    throw new Error(`entry ${JSON.stringify(name)} is a link to ${JSON.stringify(target)}, which is absolute, or leads outside the organ's directory, `
      + 'or climbs after descending');
  }
}
/** Said again by the file system itself: no link that leads anywhere leads out. */
function sealLinks(dest: string, links: string[]): void {
  const top = realpathSync(dest);
  for (const link of links) {
    let real: string;
    try { real = realpathSync(link); } catch { continue; /* it leads nowhere */ }
    if (real !== top && !real.startsWith(top + sep)) throw new Error(`the link ${JSON.stringify(link.slice(dest.length + 1))} leads outside the organ's directory`);
  }
}

/** A long name or an extended header is itself an entry; one larger than this is not a name. */
const MAX_META_BYTES = 1024 * 1024;

/**
 * Unpacks a gzipped tar archive into `dest`, an empty directory, and refuses the whole of it when
 * any entry is not a plain file, a directory, or a link that stays inside: a name that is absolute
 * or climbs with `..`, a second entry for a name already written, a file that would be written
 * through something that is not a directory, a link pointing out, a device, a fifo. Nothing is
 * trusted to be what its name suggests, and what is refused is said in terms of the entry.
 *
 * A symlink may only climb first and then descend (`../lib/x`, never `a/../../x`). The directories
 * above an entry are real ones made here, so the climb is counted against real depth, and every
 * step down lands on something in the tree, which by the same rule leads nowhere else.
 */
async function unpackInto(archive: string, dest: string, signal?: AbortSignal): Promise<void> {
  const file = createReadStream(archive);
  const gunzip = createGunzip();
  file.on('error', (err) => gunzip.destroy(err));
  file.pipe(gunzip);
  const bytes = new Bytes(gunzip[Symbol.asyncIterator]() as AsyncIterator<Buffer>);
  const cut = new Error('it ends in the middle of an entry');
  let entries = 0;
  let unpacked = 0;
  let longName: string | null = null;
  let longLink: string | null = null;
  let pax: Map<string, string> | null = null;
  const links: string[] = [];

  const enter = (parts: string[], entry: string): string => enterDir(dest, parts, entry);
  const taken = isTaken;

  try {
    for (;;) {
      if (signal?.aborted) throw new Stopped();
      const header = await bytes.take(512);
      // Two empty blocks end an archive; so does the end of the stream, for one written without them.
      if (header === null || header.every((byte) => byte === 0)) break;
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
      if (sum !== tarNumber(header.subarray(148, 156))) throw new Error('it is not a tar archive, or it is damaged: a header\'s checksum is wrong');
      const type = String.fromCharCode(header[156]!);
      let size = tarNumber(header.subarray(124, 136));
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('an entry gives a size that is not a number');

      if (type === 'L' || type === 'K' || type === 'x' || type === 'g') {
        if (size > MAX_META_BYTES) throw new Error('it holds a name or an extended header of more than a megabyte');
        const data = await bytes.take(Math.ceil(size / 512) * 512);
        if (data === null) throw cut;
        if (type === 'L') longName = tarText(data.subarray(0, size));
        else if (type === 'K') longLink = tarText(data.subarray(0, size));
        else if (type === 'x') pax = paxRecords(data.subarray(0, size));
        // 'g' speaks of the whole archive (a comment, as git writes one) and names nothing.
        continue;
      }

      const ustar = header.toString('latin1', 257, 263) === 'ustar\0';
      const prefix = ustar ? tarText(header.subarray(345, 500)) : '';
      const short = tarText(header.subarray(0, 100));
      const name = pax?.get('path') ?? longName ?? (prefix === '' ? short : `${prefix}/${short}`);
      const target = pax?.get('linkpath') ?? longLink ?? tarText(header.subarray(157, 257));
      if (pax?.has('size')) {
        size = Number(pax.get('size'));
        if (!Number.isSafeInteger(size) || size < 0) throw new Error(`entry ${JSON.stringify(name)} gives a size that is not a number`);
      }
      longName = null;
      longLink = null;
      pax = null;

      entries += 1;
      if (entries > MAX_ENTRIES) throw new Error(`it holds more than ${MAX_ENTRIES} entries`);
      const parts = inside(name);
      if (parts === null) throw new Error(`entry ${JSON.stringify(name)} would land outside the organ's directory: its name is absolute or climbs with ".."`);
      const isFile = type === '0' || type === '\0' || type === '7';
      const body = isFile ? size : 0;
      const skip = async (): Promise<void> => {
        if (!await bytes.pass(Math.ceil(body / 512) * 512, () => {})) throw cut;
      };

      if (type === '5' || (isFile && name.endsWith('/'))) {
        enter(parts, name);
        await skip();
        continue;
      }
      // The archive's own top, `./`, as a file or a link: nothing to write.
      if (parts.length === 0) throw new Error(`entry ${JSON.stringify(name)} names the organ's directory itself and is not a directory`);
      const path = join(enter(parts.slice(0, -1), name), parts.at(-1)!);
      if (taken(path)) throw new Error(`entry ${JSON.stringify(name)} appears twice, or would replace something an earlier entry made`);

      if (isFile) {
        unpacked += size;
        if (unpacked > MAX_UNPACKED_BYTES) throw new Error(`it unpacks to more than ${MAX_UNPACKED_BYTES} bytes`);
        // Readable and writable by the owner whatever the archive says, so the tree can be read and, one day, removed; no setuid.
        const fd = openSync(path, 'wx', (tarNumber(header.subarray(100, 108)) & 0o777) | 0o600);
        try {
          const whole = await bytes.pass(size, (piece) => {
            let offset = 0;
            while (offset < piece.length) offset += writeSync(fd, piece, offset, piece.length - offset);
          });
          if (!whole || !await bytes.pass(Math.ceil(size / 512) * 512 - size, () => {})) throw cut;
        } finally {
          closeSync(fd);
        }
      } else if (type === '2') {
        checkLink(name, parts, target);
        symlinkSync(target, path);
        links.push(path);
      } else if (type === '1') {
        const to = inside(target);
        const source = to === null || to.length === 0 ? null : join(dest, ...to);
        let plain = false;
        try { plain = source !== null && lstatSync(source).isFile(); } catch { /* no such file */ }
        // Every directory on the way has to be a real one, as for a file that is written.
        for (let i = 1; plain && i < to!.length; i++) plain = lstatSync(join(dest, ...to!.slice(0, i))).isDirectory();
        if (!plain) throw new Error(`entry ${JSON.stringify(name)} is a hard link to ${JSON.stringify(target)}, which is not a file unpacked before it`);
        linkSync(source!, path);
      } else {
        const kind = ({ 3: 'a character device', 4: 'a block device', 6: 'a fifo' } as Record<string, string>)[type] ?? `of a kind (${JSON.stringify(type)}) that is not unpacked`;
        throw new Error(`entry ${JSON.stringify(name)} is ${kind}; an organ holds only files, directories and links`);
      }
    }
  } finally {
    file.destroy();
    gunzip.destroy();
  }
  if (entries === 0) throw new Error('it holds nothing');
  sealLinks(dest, links);
}

/**
 * Unpacks a zip archive into `dest`, an empty directory, by the rules `unpackInto` keeps for a
 * tar: only plain files, directories and links that stay inside, no name twice, nothing written
 * through what is not a directory, and the same limits on entries and bytes. The entries are read
 * from the archive's directory at its end, as every unzip does. What a zip can hold beyond that is
 * refused, not guessed at: an encrypted entry, a compression other than deflate, an archive in
 * parts or of the 64-bit form. Each file's bytes are checked against the checksum the archive gives.
 */
async function unzipInto(archive: string, dest: string, signal?: AbortSignal): Promise<void> {
  const fd = openSync(archive, 'r');
  try {
    const total = lstatSync(archive).size;
    const read = (at: number, length: number): Buffer => {
      if (at < 0 || length < 0 || at + length > total) throw new Error('it is not a zip archive, or it is damaged: it points past its own end');
      const out = Buffer.alloc(length);
      for (let got = 0; got < length;) {
        const n = readSync(fd, out, got, length - got, at + got);
        if (n === 0) throw new Error('it ends in the middle of an entry');
        got += n;
      }
      return out;
    };
    // The record that ends the archive: 22 bytes and a comment of at most 65535.
    const tail = read(Math.max(0, total - 65_557), Math.min(total, 65_557));
    let end = -1;
    for (let at = tail.length - 22; at >= 0; at--) {
      if (tail.readUInt32LE(at) === 0x06054b50 && at + 22 + tail.readUInt16LE(at + 20) === tail.length) { end = at; break; }
    }
    if (end === -1) throw new Error('it is not a zip archive: the record that ends one is not there');
    const count = tail.readUInt16LE(end + 10);
    const directoryBytes = tail.readUInt32LE(end + 12), directoryAt = tail.readUInt32LE(end + 16);
    if (tail.readUInt16LE(end + 4) !== 0 || tail.readUInt16LE(end + 8) !== count) throw new Error('it is a zip archive in several parts; only one in a single file is unpacked');
    if (count === 0xffff || directoryBytes === 0xffffffff || directoryAt === 0xffffffff) throw new Error('it is a zip archive of the 64-bit form, which is not unpacked');
    if (count === 0) throw new Error('it holds nothing');
    if (count > MAX_ENTRIES) throw new Error(`it holds more than ${MAX_ENTRIES} entries`);
    const directory = read(directoryAt, directoryBytes);
    let unpacked = 0;
    const links: string[] = [];
    for (let at = 0, seen = 0; seen < count; seen++) {
      // Everything here is done at once and in turn, so a signal to stop is not even heard meanwhile:
      // every so often the loop steps aside for it, and then looks.
      if (seen % 32 === 31) await new Promise<void>((resolve) => { setImmediate(resolve); });
      if (signal?.aborted) throw new Stopped();
      if (at + 46 > directory.length || directory.readUInt32LE(at) !== 0x02014b50) throw new Error('it is not a zip archive, or it is damaged: its directory cannot be read');
      const flags = directory.readUInt16LE(at + 8), method = directory.readUInt16LE(at + 10), sum = directory.readUInt32LE(at + 16);
      const packed = directory.readUInt32LE(at + 20), size = directory.readUInt32LE(at + 24);
      const nameBytes = directory.readUInt16LE(at + 28), extraBytes = directory.readUInt16LE(at + 30), commentBytes = directory.readUInt16LE(at + 32);
      const mode = directory.readUInt8(at + 5) === 3 ? directory.readUInt32LE(at + 38) >>> 16 : 0;
      const headerAt = directory.readUInt32LE(at + 42);
      if (at + 46 + nameBytes > directory.length) throw new Error('it is not a zip archive, or it is damaged: its directory cannot be read');
      const name = directory.toString('utf8', at + 46, at + 46 + nameBytes);
      at += 46 + nameBytes + extraBytes + commentBytes;

      if ((flags & 0x1) !== 0) throw new Error(`entry ${JSON.stringify(name)} is encrypted`);
      if (packed === 0xffffffff || size === 0xffffffff || headerAt === 0xffffffff) throw new Error(`entry ${JSON.stringify(name)} is of the 64-bit form, which is not unpacked`);
      const parts = inside(name);
      if (parts === null) throw new Error(`entry ${JSON.stringify(name)} would land outside the organ's directory: its name is absolute or climbs with ".."`);
      const kind = mode & 0o170000;
      if (kind === 0o040000 || name.endsWith('/')) {
        enterDir(dest, parts, name);
        continue;
      }
      if (kind !== 0 && kind !== 0o100000 && kind !== 0o120000) throw new Error(`entry ${JSON.stringify(name)} is of a kind that is not unpacked; an organ holds only files, directories and links`);
      if (parts.length === 0) throw new Error(`entry ${JSON.stringify(name)} names the organ's directory itself and is not a directory`);
      const path = join(enterDir(dest, parts.slice(0, -1), name), parts.at(-1)!);
      if (isTaken(path)) throw new Error(`entry ${JSON.stringify(name)} appears twice, or would replace something an earlier entry made`);
      unpacked += size;
      if (unpacked > MAX_UNPACKED_BYTES) throw new Error(`it unpacks to more than ${MAX_UNPACKED_BYTES} bytes`);

      // Where the bytes begin is said by the entry's own header, whose name and extra field may differ in length from the directory's.
      const header = read(headerAt, 30);
      if (header.readUInt32LE(0) !== 0x04034b50) throw new Error(`entry ${JSON.stringify(name)} is not where the archive's directory says`);
      const stored = read(headerAt + 30 + header.readUInt16LE(26) + header.readUInt16LE(28), packed);
      let bytes: Buffer;
      if (method === 0) bytes = stored;
      else if (method === 8) {
        // Never more than the size the directory gave, which is already counted: an entry that inflates beyond it is refused, not written.
        try { bytes = inflateRawSync(stored, { maxOutputLength: Math.max(size, 1) }); } catch (err) { throw new Error(`entry ${JSON.stringify(name)} cannot be inflated, or is larger than the archive says: ${reasonOf(err)}`); }
      } else throw new Error(`entry ${JSON.stringify(name)} is compressed by a method (${method}) that is not unpacked; only stored and deflated entries are`);
      if (bytes.length !== size || crc32(bytes) !== sum) throw new Error(`entry ${JSON.stringify(name)} is damaged: its bytes are not what the archive's own checksum says`);

      if (kind === 0o120000) {
        const target = bytes.toString('utf8');
        checkLink(name, parts, target);
        symlinkSync(target, path);
        links.push(path);
      } else {
        // As for a tar: readable and writable by the owner whatever the archive says, and no setuid. An archive made where files have no modes holds plain ones.
        const fileFd = openSync(path, 'wx', ((mode & 0o777) === 0 ? 0o644 : mode & 0o777) | 0o600);
        try {
          for (let offset = 0; offset < bytes.length;) offset += writeSync(fileFd, bytes, offset, bytes.length - offset);
        } finally {
          closeSync(fileFd);
        }
      }
    }
    sealLinks(dest, links);
  } finally {
    closeSync(fd);
  }
}

/**
 * Unpacks the cached archive of `organ` into its place under trees/, where nothing may be yet.
 * It is unpacked beside that place and renamed into it, so a tree that is there is a whole one.
 * Returns why it could not, or null.
 */
async function unpackOrgan(root: string, organ: Organ, signal?: AbortSignal): Promise<string | null> {
  const tree = treePath(root, organ.sha256);
  const trees = dirname(tree);
  mkdirSync(trees, { recursive: true });
  // What an unpacking that was killed left behind for this archive.
  for (const name of readdirSync(trees)) {
    if (name.startsWith(`.${organ.sha256}.`)) rmSync(join(trees, name), { recursive: true, force: true });
  }
  const tmp = join(trees, `.${organ.sha256}.${randomUUID()}`);
  mkdirSync(tmp);
  try {
    if (archiveKind(organ) === 'zip') await unzipInto(archiveOf(root, organ), tmp, signal);
    else await unpackInto(archiveOf(root, organ), tmp, signal);
    renameSync(tmp, tree);
    return null;
  } catch (err) {
    if (err instanceof Stopped) throw err;
    return `archive ${organ.sha256} cannot be unpacked: ${reasonOf(err)}`;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The organ's root: its tree, or the directory in it that the pin names. */
export function organRoot(root: string, organ: Organ): string {
  return organ.dir === '' ? treePath(root, organ.sha256) : join(treePath(root, organ.sha256), organ.dir);
}

/** Why `path`, somewhere under the organ's tree, is not what it has to be, or null. */
function strayProblem(root: string, organ: Organ, path: string, want: 'directory' | 'file'): string | null {
  try {
    const top = realpathSync(treePath(root, organ.sha256));
    const real = realpathSync(path);
    if (real !== top && !real.startsWith(top + sep)) return 'leads outside the organ';
    const stat = lstatSync(real);
    return (want === 'directory' ? stat.isDirectory() : stat.isFile()) ? null : `is not a ${want}`;
  } catch {
    return 'is not in the archive';
  }
}

/** The name of the set of links for exactly these pins. Bodies that pin the same organs share one. */
function setId(organs: readonly Organ[]): string {
  const pins = organs.map((organ) => [organ.name, organ.sha256, organ.dir]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1));
  return createHash('sha256').update(JSON.stringify(pins)).digest('hex').slice(0, 16);
}

/**
 * The directory a body is handed as TENERAL_ORGANS: one link per organ, by its name, to that
 * organ's root. The links are relative, so they hold wherever the install is mounted.
 */
function linkSet(root: string, organs: readonly Organ[]): string {
  const { sets } = organCache(root);
  const dir = join(sets, setId(organs));
  const target = (organ: Organ): string => join('..', '..', 'trees', organ.sha256, organ.dir);
  const whole = (): boolean => {
    try {
      return readdirSync(dir).length === organs.length && organs.every((organ) => readlinkSync(join(dir, organ.name)) === target(organ));
    } catch {
      return false;
    }
  };
  if (whole()) return dir;
  mkdirSync(sets, { recursive: true });
  const tmp = join(sets, `.${randomUUID()}`);
  mkdirSync(tmp);
  for (const organ of organs) symlinkSync(target(organ), join(tmp, organ.name));
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
  return dir;
}

/** `interrupted`: `signal` was aborted before the organs were ready; nothing is wrong with them that anyone knows of. */
export type Provided = { dir: string | null; problem?: undefined } | { problem: string; interrupted?: boolean };

/** Thrown out of an unpacking that was told to stop. What it had made so far is removed by whoever unpacks. */
class Stopped extends Error {
  constructor() { super('the unpacking was stopped before it finished'); }
}

/**
 * Makes the pinned organs available and returns the directory that holds them, null when none is
 * pinned, or what is in the way, in words the agent or the owner can act on.
 *
 * `verify` is how a mutation is judged: every archive must be in the cache and hash to its pin,
 * whether or not it was unpacked before. Without it, as when a generation starts, a tree that is
 * there is taken as it is, and only a missing one is made again from its archive, which is then
 * verified first. The start must not depend on an archive the gate has already seen.
 */
export async function provideOrgans(root: string, organs: readonly Organ[], o: { verify: boolean; signal?: AbortSignal }): Promise<Provided> {
  if (organs.length === 0) return { dir: null };
  const stopped: Provided = { problem: 'the organs were not made ready: the stem was told to stop', interrupted: true };
  try {
    for (const organ of organs) {
      // Hashing an archive and unpacking it take seconds each: a stop is heard between two organs, and inside an unpacking.
      if (o.signal?.aborted) return stopped;
      const at = `organ ${organ.name}`;
      const unpacked = existsSync(treePath(root, organ.sha256));
      if (o.verify || !unpacked) {
        const problem = archiveProblem(root, organ);
        if (problem !== null) return { problem: `${at}: ${unpacked ? '' : 'it is not unpacked, and '}${problem}` };
      }
      if (!unpacked) {
        const problem = await unpackOrgan(root, organ, o.signal);
        if (problem !== null) return { problem: `${at}: ${problem}` };
      }
      if (organ.dir !== '') {
        const stray = strayProblem(root, organ, organRoot(root, organ), 'directory');
        if (stray !== null) return { problem: `${at}: its "dir", ${JSON.stringify(organ.dir)}, ${stray}` };
      }
      if (organ.check) {
        const stray = strayProblem(root, organ, join(organRoot(root, organ), organ.check[0]!), 'file');
        if (stray !== null) return { problem: `${at}: the program of its check, ${JSON.stringify(organ.check[0])}, ${stray}` };
      }
    }
    return { dir: linkSet(root, organs) };
  } catch (err) {
    if (err instanceof Stopped) return stopped;
    return { problem: `the organs could not be prepared: ${reasonOf(err)}` };
  }
}

/**
 * For an install that is being started: bring into the cache every pinned archive that is neither
 * there nor unpacked, from the address its pin gives. This is how a fresh clone comes by what the
 * seed pins, before there is an agent to fetch anything. What arrives is trusted no more than what
 * an agent puts there: it is kept only when it has the pinned hash, and the gate and the start
 * verify it again. Returns what could not be had, in words for the owner; never throws.
 */
export async function fetchMissing(
  root: string, organs: readonly Organ[], o: { get?: typeof fetch; silenceMs?: number; log?: (line: string) => void } = {},
): Promise<string[]> {
  const get = o.get ?? fetch;
  const problems: string[] = [];
  for (const organ of organs) {
    const path = archiveOf(root, organ);
    if (existsSync(path) || existsSync(treePath(root, organ.sha256))) continue;
    const tmp = `${path}.${process.pid}.tmp`;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    try {
      o.log?.(`fetching ${organ.name} from ${organ.url}`);
      // No term is set for a download, which may be large and the line slow: it is given up when the address
      // has sent nothing for a minute, at its first answer or between two pieces of it.
      const silenceMs = o.silenceMs ?? 60_000;
      const given = new AbortController();
      const giveUp = (): void => given.abort(new Error(`the address sent nothing for ${silenceMs / 1000} s`));
      quiet = setTimeout(giveUp, silenceMs);
      const arrived = (): void => { clearTimeout(quiet); quiet = setTimeout(giveUp, silenceMs); };
      const response = await get(organ.url, { redirect: 'follow', signal: given.signal });
      arrived();
      if (!response.ok) throw new Error(`the address answered ${response.status}`);
      // Never held whole in memory, and never read past the limit: an address that answers with
      // something else may answer with any amount of it.
      const said = Number(response.headers.get('content-length') ?? '');
      if (Number.isFinite(said) && said > MAX_ARCHIVE_BYTES) throw new Error(`it is ${said} bytes; the limit is ${MAX_ARCHIVE_BYTES}`);
      if (response.body === null) throw new Error('the address answered with nothing');
      mkdirSync(organCache(root).archives, { recursive: true });
      const hash = createHash('sha256');
      const fd = openSync(tmp, 'w');
      let size = 0;
      try {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          arrived();
          size += value.length;
          if (size > MAX_ARCHIVE_BYTES) {
            void reader.cancel().catch(() => {});
            throw new Error(`it is more than ${MAX_ARCHIVE_BYTES} bytes, the limit`);
          }
          hash.update(value);
          for (let offset = 0; offset < value.length;) offset += writeSync(fd, value, offset, value.length - offset);
        }
      } finally {
        closeSync(fd);
      }
      const actual = hash.digest('hex');
      if (actual !== organ.sha256) throw new Error(`what came has sha256 ${actual}, not the pinned ${organ.sha256}`);
      renameSync(tmp, path);
      clearTimeout(quiet);
    } catch (err) {
      clearTimeout(quiet);
      rmSync(tmp, { force: true });
      problems.push(`${organ.name}: ${organ.url} could not be fetched: ${reasonOf(err)}. Download it to ${path} by hand, or start again when the address can be reached`);
    }
  }
  return problems;
}

// `bun immune/organs.ts`, run in a checkout: does for the pins in its body/organs.json and brain/engines.json,
// as the files stand there, what the gate will do for the commit, and prints the directory to use as TENERAL_ORGANS.
if (import.meta.main) {
  // Loaded here, not at the top: gates.ts builds on this file.
  const { repoRoot, tryOrgans } = await import('./gates');
  const file = join(process.cwd(), ORGANS_FILE);
  const read = (path: string): string | null => (existsSync(join(process.cwd(), path)) ? readFileSync(join(process.cwd(), path), 'utf8') : null);
  const tmp = mkdtempSync(join(tmpdir(), 'teneral-organs-'));
  let status = 1;
  try {
    const root = repoRoot(process.cwd());
    // `bun immune/organs.ts fetch`: first bring what is pinned and missing into the cache, as an install does when it starts.
    if (process.argv[2] === 'fetch') {
      for (const problem of await fetchMissing(root, parsePins({ organs: read(ORGANS_FILE), engines: read(ENGINES_FILE) }), { log: (line) => console.error(line) })) console.error(problem);
    }
    const tried = await tryOrgans(root, parsePins({ organs: read(ORGANS_FILE), engines: read(ENGINES_FILE) }), tmp);
    if (tried.problem !== undefined) console.error(tried.problem);
    else if (tried.dir === null) console.error(`${file} pins no organs, and ${ENGINES_FILE} no engines. Archives go to ${organCache(root).archives}/<sha256>.tar.gz, or .zip`);
    else console.log(tried.dir);
    status = tried.problem === undefined ? 0 : 1;
  } catch (err) {
    console.error(reasonOf(err));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(status);
}
