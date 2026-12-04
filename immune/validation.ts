import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, constants as F, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';

// Linux: descend by held, no-follow directory descriptors. Never chmod a file
// (including hard links to the package cache), or traverse a replaced symlink.
const directory = F.O_DIRECTORY | F.O_NOFOLLOW;
// Linux O_PATH pins an entry (even mode 000) without opening it for I/O.
const pathOnly = 0o10000000;
const fdinfo = (fd: number) => readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
function mountId(fd: number, inspect: typeof fdinfo) {
  const fields = inspect(fd).split('\n').filter(line => line.startsWith('mnt_id:'));
  const id = fields.length === 1 && /^mnt_id:[ \t]+([1-9]\d*)$/.exec(fields[0]!)?.[1];
  if (!id) throw Error(`unknown cleanup mount identity for fd ${fd}`);
  return id;
}
export function removeTree(path: string, expected?: string, inspect = fdinfo): void {
  const name = basename(path);
  if (!name || name === '.' || name === '..') throw Error(`unexpected cleanup path: ${path}`);
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const parent = openSync(dirname(path), directory | pathOnly);
  try { removeChildTree(parent, name, expected, inspect); } finally { closeSync(parent); }
}
export function removeChildTree(parent: number, name: string, expected?: string, inspect = fdinfo): void {
    if (!name || name !== basename(name) || name === "." || name === "..") throw Error("invalid cleanup child");
    const path = join(`/proc/self/fd/${parent}`, name);
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    // Anchor at the parent, not the root: the root itself could be a mount.
    const mount = mountId(parent, inspect);
    function remove(parentFd: number, name: string, expected?: string) {
      const entry = join(`/proc/self/fd/${parentFd}`, name);
      const fd = openSync(entry, F.O_NOFOLLOW | pathOnly);
      try {
        if (mountId(fd, inspect) !== mount) throw Error(`cleanup mount boundary: ${path} (${name})`);
        const opened = fstatSync(fd, { bigint: true });
        if (expected && (!opened.isDirectory() || `${opened.dev}:${opened.ino}` !== expected))
          throw Error(`scratch replaced: ${path}`);
        if (!opened.isDirectory()) { unlinkSync(entry); return; }
        const here = `/proc/self/fd/${fd}`;
        if (opened.uid !== BigInt(process.getuid!())) throw Error(`directory not owned: ${entry}`);
        const mode = Number(opened.mode) & 0o7777;
        if ((mode & 0o700) !== 0o700) chmodSync(here, mode | 0o700);
        for (const child of readdirSync(here)) remove(fd, child);
        rmdirSync(entry);
      } finally { closeSync(fd); }
    }
    remove(parent, name, expected);
}

const machine = `/tmp/teneral-validation-${process.getuid!()}.v2`;
function identity(dir: string) {
  const s = lstatSync(dir, { bigint: true });
  if (!s.isDirectory()) throw Error(`not a directory: ${dir}`);
  return `${s.dev}:${s.ino}`;
}
function info(pid: number) {
  const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = s.slice(s.lastIndexOf(')') + 2).split(' ');
  return { parent: Number(fields[1]), tick: fields[19] };
}
type Owner = { dir: string; id: string; pid: number; tick?: string; fd: number; lease: string; gate: boolean; floor?: string };
function inside(owner: Owner, parent: string) {
  if (parent !== owner.dir && !parent.startsWith(owner.dir + sep)) return false;
  if (identity(owner.dir) !== owner.id) return false;
  return hasHolderAncestor(owner.pid, owner.tick);
}

export function hasHolderAncestor(pid: number, started: string | undefined, first = process.pid, inspect = info) {
  for (let p = first; p > 0;) {
    const { parent, tick } = inspect(p);
    if (p === pid) return !!tick && tick === started;
    p = parent;
  }
  return false;
}

// A contended inode and a receipt can briefly belong to different runs.
// Verify the recorded process still has the flock on this directory.
function holdsLock(o: Owner, meta: string) {
  const theirs = statSync(`/proc/${o.pid}/fd/${o.fd}`, { bigint: true });
  const ours = statSync(meta, { bigint: true });
  return theirs.dev === ours.dev && theirs.ino === ours.ino &&
    /^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s/m.test(readFileSync(`/proc/${o.pid}/fdinfo/${o.fd}`, 'utf8'));
}

// A higher floor checked by a nested run covers only its own descendants.
function covers(holder: Owner, parent: string, minimum: bigint, meta: string) {
  const dev = statSync(parent, { bigint: true }).dev;
  for (let dir = parent;; dir = dirname(dir)) {
    const id = identity(dir);
    if (BigInt(id.split(':')[0]!) !== dev) return false;
    let scope: Owner | undefined;
    if (dir === holder.dir) scope = holder;
    else {
      try {
        const o = JSON.parse(readFileSync(join(meta, `scope-${id}`), 'utf8')) as Owner;
        if (o.lease === holder.lease && o.dir === dir && o.id === id && hasHolderAncestor(o.pid, o.tick)) scope = o;
      } catch { /* No live receipt here. */ }
    }
    if (typeof scope?.floor === 'string' && /^[1-9][0-9]*$/.test(scope.floor) && BigInt(scope.floor) >= minimum) return true;
    if (dir === holder.dir || dir === dirname(dir)) return false;
  }
}

function clean(o: Owner) {
  const { dir } = o, name = basename(dir), parent = dirname(dir);
  if (!/^gate-validation-[A-Za-z0-9]{6}$/.test(name) || realpathSync(parent) !== parent ||
      (o.gate && basename(parent) !== '.teneral')) throw Error(`unexpected scratch path: ${dir}`);
  if (lstatSync(dir, { throwIfNoEntry: false })) {
    if (identity(dir) !== o.id) throw Error(`scratch replaced: ${dir}`);
    removeTree(dir, o.id);
  }
  if (o.gate) {
    // Git uses the checkout basename for the registration. Never prune the
    // repository, and never trust a candidate-controlled .git back-pointer.
    const entry = join(dirname(parent), '.git/worktrees', name);
    if (!lstatSync(entry, { throwIfNoEntry: false })) return;
    if (realpathSync(entry) !== entry || readFileSync(join(entry, 'gitdir'), 'utf8').trimEnd() !== join(dir, '.git'))
      throw Error(`unexpected registration: ${entry}`);
    removeTree(entry);
  }
}

export function beginValidation(at: string, options: { gate?: boolean; lock?: string; minimum?: bigint; admit?: (parent: string) => void } = {}) {
  const parent = realpathSync(at), lock = options.lock ?? machine;
  mkdirSync(lock, { recursive: true, mode: 0o700 });
  const fd = openSync(lock, directory);
  const meta = `/proc/self/fd/${fd}`;
  const record = join(meta, 'owner');
  let held = false;
  let holder: Owner | undefined;
  try {
    const st = fstatSync(fd);
    if (st.uid !== process.getuid!() || (st.mode & 0o077)) throw Error(`unsafe validation lock ${lock}`);
    // flock(1) locks our shared open file description. Closing fd (including
    // on SIGKILL) releases it. Never unlink the inode contenders lock.
    const r = spawnSync('flock', ['-n', '-E', '73', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
    if (r.error) throw r.error;
    if (r.status === 0) {
      held = true;
      if (lstatSync(record, { throwIfNoEntry: false })) {
        // A released flock proves nothing about children still using the tree.
        // Archive even an unreadable/malformed receipt without trusting its paths.
        const leftover = mkdtempSync(join(meta, 'leftover-'));
        renameSync(record, join(leftover, 'owner'));
        console.warn(`previous validation left scratch for manual inspection: ${join(lock, basename(leftover), 'owner')}`);
      }
    } else if (r.status === 73) {
      let nested = false;
      try {
        holder = JSON.parse(readFileSync(record, 'utf8')) as Owner;
        nested = inside(holder, parent) && holdsLock(holder, meta);
      } catch { /* missing or incomplete record */ }
      if (!nested) throw Error(`validation busy: ${lock}; retry after the current run`);
    } else throw Error(`cannot lock ${lock}: ${r.stderr}`);
    let floor: string | undefined;
    if (options.admit && !(holder && options.minimum && covers(holder, parent, options.minimum, meta))) {
      options.admit(parent);
      floor = options.minimum?.toString();
    }
    const dir = mkdtempSync(join(parent, 'gate-validation-'));
    const owner: Owner = { dir, id: identity(dir), fd, lease: holder?.lease ?? randomUUID(), floor, pid: process.pid, tick: info(process.pid).tick, gate: !!options.gate };
    if (held) {
      // Atomic replacement: nested callers never see a partial receipt.
      const pending = join(meta, 'pending');
      if (lstatSync(pending, { throwIfNoEntry: false })) unlinkSync(pending);
      writeFileSync(pending, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
      renameSync(pending, record);
    }
    const scope = !held && floor ? join(meta, `scope-${owner.id}`) : undefined;
    if (scope) writeFileSync(scope, JSON.stringify(owner), { mode: 0o600 });
    let done = false;
    return { dir, finish() {
      if (done) return;
      done = true;
      try { if (scope) unlinkSync(scope); clean(owner); if (held) unlinkSync(record); }
      finally { closeSync(fd); }
    } };
  } catch (e) { closeSync(fd); throw e; }
}
