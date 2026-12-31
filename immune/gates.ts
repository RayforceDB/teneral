import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { appendEvent, readEvents } from '../brain/journal';
import { watchSilence } from './silence';
import { ENGINES_FILE, ORGANS_FILE, organRoot, parsePins, provideOrgans, type Organ, type Pins } from './organs';
import { PACKAGES_FILE, PACKAGES_LOCK, linkPackages, providePackages, type Installer, type Packages } from './packages';
import { protectedChanges } from './protected';
import { judgeCopies, judgeOutside, type OutsideOptions } from './species-rule';
import { EXAM_KIND, QUESTIONS_MIN, cloze, examine, leadsIn, questionsOf, rate } from '../brain/exam';
import { importClosure } from './closure';
import { endSession, git, gitRaw, gitRun, run, pause } from './run';

export interface GateResult {
  ok: boolean;
  gate: string;
  output: string;
  /**
   * A rejection that says nothing of the commit: the gate run could not be made (git failed, the
   * registry could not be reached, the run itself threw), or it was judged against a species that
   * could not be fetched. It is not held against the commit.
   */
  fault?: boolean;
}

export interface Check {
  gate: string;
  cmd: string[];
  /** The command is `bun test`: besides exit 0, its summary must show tests ran and none failed. */
  bunSummary?: boolean;
}

export const DEFAULT_CHECKS: readonly Check[] = [
  { gate: 'types', cmd: ['bun', 'x', 'tsc', '--noEmit'] },
  // Two runs, so the tests of what supervises and judges the agent, and the agent's own, of its body and its brain, each have to show up and pass on their own.
  // The files of a run are tested side by side, each in a world of its own (`--parallel`): one after another in one process they took four
  // times as long, and a file could pass only because another had run before it. An update is not to cost an agent ten minutes of tests.
  { gate: 'tests-stem', cmd: ['bun', 'test', '--parallel', 'test/stem', 'test/immune', 'test/species', 'test/keeper'], bunSummary: true },
  // The tests of the agent itself, including its heart, run independently of the supervising stem.
  { gate: 'tests-body', cmd: ['bun', 'test', '--parallel', 'test/body', 'test/brain', 'test/heart'], bunSummary: true },
];

/** The command a generation is started with, by the supervisor and by the smoke gate alike. */
export const BODY_CMD: readonly string[] = ['bun', 'body/main.ts'];

/** Where a body finds its install. The supervisor and the smoke gate both build the body's environment from this. */
export interface BodyPlaces {
  gen: string;
  journal: string;
  workspace: string;
  id: string;
  inbox: string;
  peers: string;
  soul: string;
  owner: string;
  /** The configured provider's id (brain/providers.ts), when one is set. It decides the wire protocol the body speaks. */
  provider?: string;
  /** Where sign-in credentials are kept. Left out of a smoke run, which must not reach them. */
  auth?: string;
  /** The directory that holds this generation's pinned organs, one entry per name (immune/organs.ts). Left out when it pins none. */
  organs?: string;
  /** The file the brain says in what it is doing with the model right now (brain/pulse.ts). Left out where nobody would read it. */
  pulse?: string;
  /** The kits every agent has, as this generation's species/primal.json pins them: its text. Left out of a smoke run, which takes nothing from anywhere. */
  primal?: string;
}

/** Everything the stem itself sets for a body. The supervisor and the smoke gate both start one with exactly this. */
export function bodyEnv(at: BodyPlaces): Record<string, string> {
  return {
    TENERAL_GEN: at.gen, TENERAL_JOURNAL: at.journal, TENERAL_WORKSPACE: at.workspace,
    TENERAL_ID: at.id, TENERAL_INBOX: at.inbox, TENERAL_PEERS: at.peers,
    TENERAL_SOUL: at.soul, TENERAL_OWNER: at.owner,
    ...(at.provider ? { TENERAL_PROVIDER: at.provider } : {}),
    ...(at.auth ? { TENERAL_AUTH: at.auth } : {}),
    ...(at.organs ? { TENERAL_ORGANS: at.organs } : {}),
    ...(at.pulse ? { TENERAL_PULSE: at.pulse } : {}),
    ...(at.primal ? { TENERAL_PRIMAL: at.primal } : {}),
  };
}

/**
 * What tells the database not to wait for the disk at each file it writes. A check writes only what
 * goes with the gate checkout, so nothing of it has to outlast a crash, and waiting for the disk was
 * nearly all the time the tests of the database took: a store of forty events opened in 4.6 s with
 * it and 26 ms without, and the checks ran into their limit on a machine doing anything else.
 */
export const NO_SYNC = 'RAYFORCE_NO_FSYNC';

/** The only variables passed on to a check. The supervisor's own environment holds API keys; candidate code under test must not. */
const CHECK_ENV = ['PATH', 'HOME', 'LANG', 'BUN_INSTALL'];

/**
 * What a check sees. Its temp directory is `tmp`, made for this gate checkout (`makeGateTmp`), so what the tests
 * leave behind goes with the checkout instead of piling up in the machine's. The ceiling keeps git, run
 * from a temp directory that is not a repository, from finding the checkout around it and acting on that.
 */
function checkEnv(tmp: string): Record<string, string> {
  const env: Record<string, string> = { TMPDIR: tmp, TMP: tmp, TEMP: tmp, GIT_CEILING_DIRECTORIES: tmp, [NO_SYNC]: '1' };
  for (const name of CHECK_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/**
 * Why a `bun test` run that exited 0 still does not count, or null when it does.
 * A test file can end the process with exit 0 before anything ran; only the summary
 * bun prints last shows it got to the end. bun writes it to stderr, as one block:
 *
 *      2 pass
 *      0 fail
 *      3 expect() calls
 *     Ran 2 tests across 1 file. [4.00ms]
 *
 * So only stderr is read, the `Ran` line must be its last line, and the counts must
 * be in the lines directly above it. This keeps out a summary-shaped line a test
 * happened to print; it cannot tell bun's summary from the same text written to
 * stderr by a test that then exits 0, and is not meant to.
 */
export function bunSummaryProblem(stderr: string): string | null {
  const missing = 'bun test exited 0 but its stderr does not end with its summary, so nothing shows the tests ran to the end';
  const lines = stderr.trimEnd().split('\n');
  if (!/^Ran \d+ tests? across \d+ files?\. \[.*\]$/.test(lines.at(-1) ?? '')) return missing;
  let passed: number | null = null;
  let failed: number | null = null;
  for (let i = lines.length - 2; i >= 0 && lines[i] !== ''; i--) {
    const count = /^ (\d+) (pass|fail)$/.exec(lines[i]!);
    if (count?.[2] === 'pass' && passed === null) passed = Number(count[1]);
    if (count?.[2] === 'fail' && failed === null) failed = Number(count[1]);
  }
  if (passed === null || failed === null) return missing;
  if (failed !== 0) return `bun test exited 0 but its summary reports ${failed} failing`;
  if (passed < 1) return 'bun test ran no tests';
  return null;
}

/**
 * The NUL-separated paths a `-z` git command prints, exactly as git gave them.
 * Never trimmed: ` body/x` is not `body/x`, and trimming would let it through the allowlist.
 */
export function gitPaths(dir: string, ...args: string[]): string[] {
  return gitRaw(dir, ...args).split('\0').filter(Boolean);
}

export interface BodyEntry {
  path: string;
  /** Git's file mode, e.g. 100644. */
  mode: string;
  /** Blob size in bytes; 0 for entries that are not blobs. */
  size: number;
}

/** What `commit` holds under body/, brain/ and heart/, read from the commit itself, never from a worktree. */
export function bodyEntries(dir: string, commit: string): BodyEntry[] {
  // Each record is `<mode> <type> <object> <size>\t<path>`, the size padded with spaces.
  return gitPaths(dir, 'ls-tree', '-r', '-l', '-z', commit, '--', 'body', 'brain', 'heart').map((record) => {
    const tab = record.indexOf('\t');
    const [mode = '', , , size = ''] = record.slice(0, tab).split(/ +/);
    return { path: record.slice(tab + 1), mode, size: Number(size) || 0 };
  });
}

/** Regular and executable files. Anything else (a symlink, a nested repo) is not plain. */
const PLAIN_MODES = new Set(['100644', '100755']);

/**
 * Makes the repo's dependencies visible in a worktree without copying them. A link that points
 * somewhere else, as after the install was moved, is replaced; a real directory is left alone.
 */
export function linkModules(root: string, dir: string): void {
  const source = join(root, 'node_modules');
  const target = join(dir, 'node_modules');
  if (!existsSync(source)) return;
  let stat: ReturnType<typeof lstatSync> | null = null;
  try { stat = lstatSync(target); } catch { /* nothing there */ }
  if (stat?.isSymbolicLink()) {
    if (readlinkSync(target) === source) return;
    rmSync(target, { force: true });
  } else if (stat) {
    return;
  }
  symlinkSync(source, target);
}

/**
 * The packages in the install's `node_modules` that its lock does not name, at most `max` of them.
 * Every checkout lies under the install, so code in any of them finds such a package by its name:
 * it type-checks, passes the gates and runs here, and is missing from every other install, because
 * nothing pins it. What the body takes belongs in body/package.json (immune/packages.ts).
 */
export function strayModules(root: string, max = 8): { names: string[]; more: number } {
  const none = { names: [], more: 0 };
  let locked: Set<string>;
  try {
    const lock = Bun.JSONC.parse(readFileSync(join(root, 'bun.lock'), 'utf8')) as { packages?: Record<string, unknown> } | null;
    // A key is where the package lies in the tree: `a` or `@scope/a` at the top, `a/b` inside another.
    locked = new Set(Object.keys(lock?.packages ?? {}).filter((name) => name.split('/').length === (name.startsWith('@') ? 2 : 1)));
  } catch {
    return none;
  }
  const found: string[] = [];
  try {
    for (const name of readdirSync(join(root, 'node_modules')).sort()) {
      if (name.startsWith('.')) continue;
      if (!name.startsWith('@')) { if (!locked.has(name)) found.push(name); continue; }
      for (const inner of readdirSync(join(root, 'node_modules', name)).sort()) if (!locked.has(`${name}/${inner}`)) found.push(`${name}/${inner}`);
    }
  } catch {
    return none;
  }
  return { names: found.slice(0, max), more: Math.max(0, found.length - max) };
}

/** The files of `commit` that the files `entries` are made of: themselves and whatever they load (immune/closure.ts). */
export function closureAt(dir: string, commit: string, entries: readonly string[]): string[] {
  const files = new Set(gitPaths(dir, 'ls-tree', '-r', '-z', '--name-only', commit));
  return importClosure(entries, (path) => (files.has(path) ? gitRaw(dir, 'show', `${commit}:${path}`) : null));
}

/** Where a stem is started from. */
export const STEM_ENTRIES: readonly string[] = ['stem/main.ts'];

/**
 * The paths in which commits `a` and `b` differ that the stem of either is made of: what it is
 * started from and everything that loads. Some of those are the agent's own files, which it changes
 * on its own word; a commit that changes one still brings another stem than the one running.
 */
export function stemDiff(dir: string, a: string, b: string): string[] {
  const made = new Set([...closureAt(dir, a, STEM_ENTRIES), ...closureAt(dir, b, STEM_ENTRIES)]);
  return gitPaths(dir, 'diff', '--name-only', '--no-renames', '-z', a, b).filter((path) => made.has(path));
}

/** What `commit` pins as its organs: the text of its body/organs.json, or null when it has no such file. */
export function organsAt(dir: string, commit: string, file: string = ORGANS_FILE): string | null {
  if (gitPaths(dir, 'ls-tree', '-z', '--name-only', commit, '--', file).length === 0) return null;
  return gitRaw(dir, 'show', `${commit}:${file}`);
}

/** What `commit` takes from the registry: the text of its body/package.json and of the lock, or null when it has no such manifest (immune/packages.ts). */
export function packagesAt(dir: string, commit: string): Packages | null {
  const manifest = organsAt(dir, commit, PACKAGES_FILE);
  return manifest === null ? null : { manifest, lock: organsAt(dir, commit, PACKAGES_LOCK) };
}

/** Everything `commit` pins: its body's organs and its brain's engines (immune/organs.ts). */
export function pinsAt(dir: string, commit: string): Pins {
  return { organs: organsAt(dir, commit), engines: organsAt(dir, commit, ENGINES_FILE) };
}

/** The main checkout of the repo that `dir` (possibly one of its worktrees) belongs to. */
export function repoRoot(dir: string): string {
  return dirname(git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
}

/**
 * How long a gate may take, from the owner's setting `value` in `unit` milliseconds: undefined when it is not
 * set or says nothing usable, so the gate's own default holds; 0 means no limit, which a timer takes as its longest wait.
 */
export function allowance(value: string | undefined, unit: number): number | undefined {
  const n = Number((value ?? '').trim() || NaN);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n === 0 ? 2_147_483_647 : Math.min(Math.round(n * unit), 2_147_483_647);
}
/** Removes every gate checkout a killed gate run left
 under the repo's .teneral/. Never throws. */
export function dropLeftoverGateTrees(root: string): string[] {
  const home = join(root, '.teneral');
  let names: string[] = [];
  try {
    if (!lstatSync(home).isDirectory()) return [];
    const entries = readdirSync(home);
    names = entries.filter((name) => name.startsWith('gate-'));
    // A kill can leave just the ownership record. Never scan the shared temp directory.
    for (const entry of entries) {
      const slot = tmpRecordSlot(entry);
      if (slot && !names.includes(slot)) dropTmpRecord(join(home, slot), entry);
    }
  } catch {
    return [];
  }
  for (const name of names) dropGateTree(root, join(home, name));
  return names;
}

/** Best effort, only for gate slots in the install. */
export function dropGateTree(root: string, tree: string): void {
  // What a check left closed to writing would stay, and the checkout with it, and the next gate run
  // on this commit would find its place taken: a test of a tree that is closed on purpose
  // (immune/packages.ts) leaves just that. So everything here is opened first. Links are not followed.
  const home = join(root, '.teneral');
  if (resolve(dirname(tree)) !== resolve(home) || !basename(tree).startsWith('gate-')) return;
  try {
    if (!lstatSync(home).isDirectory()) return;
    for (const entry of readdirSync(home)) {
      if (tmpRecordSlot(entry) === basename(tree)) dropTmpRecord(tree, entry);
    }
    const stat = lstatSync(tree, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) return; // chmod and the inner paths would follow a checkout symlink.
    if (stat) run(['chmod', '-R', 'u+rwX', resolve(tree)], { cwd: root });
  } catch { return; }
  // The checks' temp files first: they can hold whole repositories, which git would not remove.
  for (const inner of [GATE_TMP, GATE_SMOKE]) {
    try { rmSync(join(tree, inner), { recursive: true, force: true }); } catch { /* the removal below says more */ }
  }
  if (existsSync(tree)) gitRun(root, 'worktree', 'remove', '--force', tree);
  try { rmSync(tree, { recursive: true, force: true }); } catch { /* left for the owner; the next gate run will say why it cannot start */ }
  // Git can suffix a registration when basenames collide. Its gitdir points back to
  // the checkout even after the tree is gone. Never prune unrelated stale worktrees.
  const registrations = join(root, '.git', 'worktrees');
  const target = resolve(tree, '.git');
  let names: string[];
  try { names = readdirSync(registrations); } catch { return; }
  for (const name of names) {
    const entry = join(registrations, name);
    try {
      const gitdir = readFileSync(join(entry, 'gitdir'), 'utf8').replace(/\r?\n$/, '');
      if (resolve(entry, gitdir) === target) rmSync(entry, { recursive: true, force: true });
    } catch { /* leave unreadable registrations alone */ }
  }
}

/** Inside a gate checkout: the checks' temp directory (or see `makeGateTmp`), and the throwaway install the smoke run lives in. Both dot-named, so bun's test scan skips them. */
const GATE_TMP = '.tmp';
const GATE_SMOKE = '.smoke';

// The install, not the checkout or a file in shared /tmp, remembers what it allocated.
// A record holds no arbitrary path. Bind the random allocation to this particular gate slot.
// A partial write or an unverifiable witness must not reserve the slot.
const tmpRecord = (tree: string, nonce: string): string => `.${basename(tree)}.${nonce}.tmp.json`;
const tmpRecordSlot = (entry: string) => /^\.(gate-.*)\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp\.json$/s.exec(entry)?.[1];
const tmpRootHash = (root: string): string => createHash('sha256').update(resolve(root)).digest('hex');
const tmpPrefix = (tree: string): string => `teneral-gate-${createHash('sha256').update(resolve(tree)).digest('hex').slice(0, 16)}-`;

function tmpIdentity(dir: string): string {
  const stat = lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || (process.getuid && stat.uid !== BigInt(process.getuid()))) throw new Error('not a gate temp directory');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

/** A name can be reused after deletion. Check the directory itself before even opening permissions. */
function removeGateTmp(dir: string, identity: string): void {
  if (tmpIdentity(dir) !== identity) return;
  run(['chmod', '-R', 'u+rwX', dir]);
  if (tmpIdentity(dir) === identity) rmSync(dir, { recursive: true, force: true });
}

// Some filesystems immediately recycle both inode and birth time. Require a second,
// per-allocation witness inside the directory, never a pointer supplied by the checkout.
const tmpWitness = '.teneral-gate-owner';

function dropTmpRecord(tree: string, entry: string): void {
  const record = join(dirname(tree), entry);
  try {
    const stat = lstatSync(record);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 || (stat.mode & 0o022) !== 0 || (process.getuid && stat.uid !== process.getuid())) return;
    const { name, identity, nonce, rootHash } = JSON.parse(readFileSync(record, 'utf8'));
    if (typeof nonce !== 'string' || tmpRecord(tree, nonce) !== entry) return;
    if (typeof identity !== 'string' || !/^\d+:\d+:-?\d+$/.test(identity)) return;
    // Absence under a different TMPDIR says nothing about the original allocation.
    const root = tmpdir();
    if (rootHash !== tmpRootHash(root)) return;
    const prefix = tmpPrefix(tree);
    if (typeof name !== 'string' || !name.startsWith(prefix) || !/^[a-zA-Z0-9]{6}$/.test(name.slice(prefix.length))) return;
    const dir = join(root, name);
    if (lstatSync(dir, { throwIfNoEntry: false })) {
      if (tmpIdentity(dir) !== identity) return;
      const marker = join(dir, tmpWitness);
      const witness = lstatSync(marker);
      if (!witness.isFile() || (witness.mode & 0o400) === 0 || witness.size !== 36 || readFileSync(marker, 'utf8') !== nonce) return;
      removeGateTmp(dir, identity);
    }
    rmSync(record);
  } catch { /* Missing or unverifiable means leave it alone. */ }
}

/**
 * Whether the disk under `dir` keeps two names apart that differ only in case, and a file closed to writing closed.
 * A directory of a Mac given to a container does neither, and there the tests of just these things
 * fail whatever the candidate is. Found by trying. Root may write to any file, so it is not asked the second.
 */
export function keepsFiles(dir: string): boolean {
  let at: string | null = null;
  try {
    at = mkdtempSync(join(dir, '.disk-'));
    const file = join(at, 'name');
    writeFileSync(file, '');
    if (existsSync(join(at, 'NAME'))) return false;
    if (process.getuid?.() === 0) return true;
    chmodSync(file, 0o444);
    try { accessSync(file, constants.W_OK); return false; } catch { return true; }
  } catch {
    return false;
  } finally {
    if (at !== null) try { rmSync(at, { recursive: true, force: true }); } catch { /* it goes with the checkout */ }
  }
}

/**
 * Makes the temp directory of the checks of `tree`: inside it, unless its disk does not keep files as the
 * tests need (`keepsFiles`) and the machine's own temp directory does. On 23 Dec 2026 an individual in a
 * container on a Mac could take no mutation at all, not even the species' own: two tests failed on that disk.
 */
export function makeGateTmp(tree: string, keeps: (dir: string) => boolean = keepsFiles): string {
  const inside = join(tree, GATE_TMP);
  const root = tmpdir();
  if (keeps(tree) || !keeps(root)) {
    mkdirSync(inside, { recursive: true, mode: 0o700 });
    if (!lstatSync(inside).isDirectory()) throw new Error('invalid gate temp directory');
    return inside;
  }
  const outside = mkdtempSync(join(root, tmpPrefix(tree)));
  const identity = tmpIdentity(outside);
  try {
    const nonce = randomUUID();
    writeFileSync(join(outside, tmpWitness), nonce, { flag: 'wx', mode: 0o600 });
    const record = join(dirname(tree), tmpRecord(tree, nonce));
    writeFileSync(record, JSON.stringify({ name: basename(outside), identity, nonce, rootHash: tmpRootHash(root) }), { flag: 'wx', mode: 0o600 });
    return outside;
  } catch (err) {
    try { removeGateTmp(outside, identity); } catch { /* preserve the setup error */ }
    throw err;
  }
}

/**
 * A fresh, stem-owned checkout of exactly `commit`. Checks run here, so nothing
 * that exists only in the agent's worktree (ignored files, edits git was told to
 * overlook) can make them pass.
 */
function makeGateTree(root: string, commit: string, whose = ''): { tree: string; tmp: string } {
  // `whose` keeps apart two checkouts of one commit that may stand at the same moment: making one removes what has its name.
  const tree = join(root, '.teneral', `gate-${whose}${commit.slice(0, 12)}`);
  if (dirname(tree) !== join(root, '.teneral') || !basename(tree).startsWith('gate-')) throw new Error('invalid gate checkout path');
  mkdirSync(dirname(tree), { recursive: true });
  if (!lstatSync(dirname(tree)).isDirectory()) throw new Error('invalid gate checkout parent');
  // A gate run that was killed may have left its checkout behind.
  dropGateTree(root, tree);
  git(root, 'worktree', 'add', '--detach', tree, commit);
  try {
    linkModules(root, tree);
    return { tree, tmp: makeGateTmp(tree) };
  } catch (err) {
    dropGateTree(root, tree);
    throw err;
  }
}

/** The last `max` bytes of a stream. */
class Tail {
  private chunks: Buffer[] = [];
  private size = 0;

  constructor(private readonly max: number) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.chunks.length > 1 && this.size - this.chunks[0]!.length >= this.max) {
      this.size -= this.chunks.shift()!.length;
    }
  }

  text(): string {
    return Buffer.concat(this.chunks).subarray(-this.max).toString('utf8');
  }
}


/** Asks the process group a command was started in to end. What does not, and what it started in groups of their own, `endSession` ends. */
function askToEnd(pid: number): void {
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  }
}

interface Running {
  pid: number;
  stdout: Tail;
  stderr: Tail;
  /** The exit code; 1 when it was ended by a signal. Resolves once its output has been read. */
  exited: Promise<number>;
  done: () => boolean;
  /** SIGTERM, then SIGKILL after `graceMs`. False only if it is still there after that. */
  stop: (graceMs: number) => Promise<boolean>;
}

/**
 * What a started command runs under, so that it ends when the process that started it is gone. A
 * command has a process group of its own, so that all of it can be stopped; for the same reason
 * nothing stops it when its starter is killed outright: a test run cut by a time limit in the
 * middle of a smoke run left the body it had started alive for good, with a database of its own,
 * asking a stand-in model that was no longer there.
 *
 * So the command is started by this, which leads the group and holds the reading end of a pipe
 * whose writing end only the starter has. The starter writes nothing; when it is gone, however it
 * went, the pipe ends, and this kills all it started, itself with it (`endSession`). Nothing is looked at on a
 * timer, and there is no moment in which the command runs and this does not. It ends with the
 * command's own exit code, and leaves a request to end to the command: it outlives a SIGTERM, so
 * that the command has its time to end well.
 */
const UNDER = `
const { spawn } = require('node:child_process');
const { endSession } = require(${JSON.stringify(join(import.meta.dir, 'run.ts'))});
const [cmd, ...args] = JSON.parse(process.argv.at(-1));
process.on('SIGTERM', () => {});
const gone = () => { try { endSession(process.pid); } catch {} try { process.kill(0, 'SIGKILL'); } catch {} process.exit(1); };
process.stdin.on('end', gone); process.stdin.on('close', gone); process.stdin.on('error', gone);
process.stdin.resume();
const c = spawn(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'] });
c.on('error', (e) => { process.stderr.write('could not start ' + [cmd, ...args].join(' ') + ': ' + e.message + '\\n'); process.exit(127); });
c.on('exit', (code) => process.exit(code ?? 1));
`;

/**
 * Starts a command without waiting for it, in a process group of its own and with no terminal:
 * unlike `sh`, this leaves the event loop free, so a stop signal is heard while it runs.
 */
function start(cmd: readonly string[], cwd: string, env: Record<string, string>, keepBytes = 4_000_000, said: () => void = () => {}): Running {
  const stdout = new Tail(keepBytes);
  const stderr = new Tail(keepBytes);
  // Its input is the pipe that ends with this process: nothing is ever written to it, and it is never closed here.
  const child = spawn(process.execPath, ['-e', UNDER, JSON.stringify(cmd)], { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin!.on('error', () => { /* it ended first */ });
  const pid = child.pid ?? 0;
  child.stdout!.on('data', (chunk: Buffer) => { stdout.push(chunk); said(); });
  child.stderr!.on('data', (chunk: Buffer) => { stderr.push(chunk); said(); });
  let finished = false;
  const exited = new Promise<number>((resolve) => {
    const finish = (code: number) => {
      if (finished) return;
      finished = true;
      resolve(code);
    };
    child.on('error', (err) => {
      stderr.push(Buffer.from(`could not start ${cmd.join(' ')}: ${err.message}\n`));
      finish(127);
    });
    child.on('exit', (code) => {
      // Whatever it left running goes too; such a leftover may also hold the pipes open,
      // so the output is not waited for beyond a moment.
      if (pid > 0) endSession(pid);
      setTimeout(() => finish(code ?? 1), 500);
    });
    child.on('close', (code) => finish(code ?? 1));
  });
  const stop = async (graceMs: number): Promise<boolean> => {
    if (finished || pid === 0) return true;
    askToEnd(pid);
    await Promise.race([exited, pause(graceMs)]);
    if (finished) return true;
    endSession(pid);
    await Promise.race([exited, pause(5_000)]);
    return finished;
  };
  return { pid, stdout, stderr, exited, done: () => finished, stop };
}

/** Resolves when `signal` aborts; never, without one. `forget` drops the listener. */
function aborted(signal: AbortSignal | undefined): { promise: Promise<void>; forget: () => void } {
  if (!signal) return { promise: new Promise<void>(() => {}), forget: () => {} };
  let listener = () => {};
  const promise = new Promise<void>((resolve) => {
    listener = () => resolve();
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', listener, { once: true });
  });
  return { promise, forget: () => signal.removeEventListener('abort', listener) };
}

interface CheckRun {
  code: number;
  stdout: string;
  stderr: string;
  /** stdout followed by stderr, for showing to a reader. */
  output: string;
  interrupted: boolean;
}

const FAILURE_LIMIT = 4000;

/** Bun prints the assertion and stack before `(fail)`, then repeats just the name in its recap. */
function bunFailureExcerpt({ stdout, stderr, output }: CheckRun): string {
  if (output.length <= FAILURE_LIMIT) return output;
  const recap = /^\d+ tests? failed:\r?$/m.exec(stderr);
  const details = recap ? stderr.slice(0, recap.index) : stderr;
  const failure = /^\(fail\) [^\r\n]{0,300}/m.exec(details);
  if (!failure) return output;

  const end = failure.index + failure[0].length;
  const start = Math.max(0, end - 3000);
  // If the ordinary tail already contains this context, don't shorten it.
  if (output.length - stdout.length - start <= FAILURE_LIMIT) return output;
  const context = stderr.slice(start, end);
  const gap = '\n[...]\n';
  return context + gap + output.slice(-(FAILURE_LIMIT - context.length - gap.length));
}

/** How long a check may print nothing and do no work before it is stopped: the measure a body is judged by. */
const CHECK_SILENCE_MS = 60_000;
/**
 * How long a check and everything it starts may compute, in the processor's time, before it is stopped. Silence
 * does not end a check that computes for ever, and while the gates run no body does: without this a commit whose
 * test never returns would leave the agent with no body. Counted in what the check computed and not by the clock,
 * so that a slow disk or a busy machine fails no check.
 */
const CHECK_COMPUTE_MS = 60 * 60_000;

/** What ends a check before it ends itself. */
export interface CheckBounds { signal?: AbortSignal; graceMs: number; silenceMs?: number; computeMs?: number }

export async function runCheck(
  cmd: readonly string[], cwd: string, env: Record<string, string>, o: CheckBounds,
): Promise<CheckRun> {
  let watched: ReturnType<typeof watchSilence> | undefined;
  const running = start(cmd, cwd, env, undefined, () => watched?.heard());
  const abort = aborted(o.signal);
  // No term is set for a check. It is stopped when it has gone silent, or has computed more than a check may.
  const silenceMs = o.silenceMs ?? CHECK_SILENCE_MS, computeMs = o.computeMs ?? CHECK_COMPUTE_MS;
  const stalled = new Promise<'silent' | 'spent'>((resolve) => {
    watched = watchSilence(running.pid, silenceMs, () => resolve('silent'), () => {}, { computeMs, over: () => resolve('spent') });
  });
  const first = await Promise.race([running.exited, abort.promise.then(() => 'abort' as const), stalled]);
  watched?.end();
  abort.forget();
  let note = '';
  if (typeof first !== 'number') {
    const stopped = await running.stop(o.graceMs);
    const could = stopped ? '' : ', and could not be killed';
    if (first === 'silent') note = `\n[stopped: for ${silenceMs / 1000} s it printed nothing, computed nothing and read and wrote nothing${could}]`;
    if (first === 'spent') note = `\n[stopped: it had computed for more than ${Math.round(computeMs / 60_000)} minutes of the processor's time, which is what a check may (TENERAL_CHECK_MINUTES)${could}]`;
  }
  const code = typeof first === 'number' ? first : 1;
  const stdout = running.stdout.text();
  const stderr = running.stderr.text();
  return { code, stdout, stderr, output: stdout + stderr + note, interrupted: first === 'abort' };
}

/**
 * What the `organs` gate does, for pins already read: every archive is in the cache under its
 * hash and is unpacked, and every check an organ names exits with 0. A check runs in its organ's
 * root with what any check sees (`tmp` is its temp directory) and TENERAL_ORGANS, and nothing
 * else. Returns the directory to hand on as TENERAL_ORGANS, null when nothing is pinned.
 */
export async function tryOrgans(
  root: string, organs: readonly Organ[], tmp: string, o: Partial<CheckBounds> = {},
): Promise<{ dir: string | null; problem?: string; interrupted?: boolean }> {
  const provided = await provideOrgans(root, organs, { verify: true, signal: o.signal });
  if (provided.problem !== undefined) return provided.interrupted ? { dir: null, interrupted: true } : { dir: null, problem: provided.problem };
  if (provided.dir === null) return { dir: null };
  const env = { ...checkEnv(tmp), TENERAL_ORGANS: provided.dir };
  for (const organ of organs) {
    if (!organ.check) continue;
    const cwd = organRoot(root, organ);
    const r = await runCheck([join(cwd, organ.check[0]!), ...organ.check.slice(1)], cwd, env, { ...o, graceMs: o.graceMs ?? 5_000 });
    if (r.interrupted) return { dir: null, interrupted: true };
    if (r.code !== 0) {
      // The reason goes last: a gate's output is kept from its end.
      return { dir: null, problem: `${r.output.trimEnd()}\norgan ${organ.name}: its check (${organ.check.join(' ')}), run in the organ's directory, `
        + 'did not exit with 0' };
    }
  }
  return { dir: provided.dir };
}

/** What the stub endpoint says, whatever it is asked. Plain text and no tool calls, so a turn ends with it. */
const STUB_REPLY = 'This is the stem\'s stand-in for the model during a smoke test. Nothing to do.';

/**
 * A model endpoint on a free local port that answers every request with one fixed assistant
 * message: as chat-completions (streamed if the request asks for that), at `/responses` as a
 * Responses event stream, or at `/messages` as an Anthropic Messages reply. It exists only while a smoke run needs it: the candidate has to show it
 * can take a turn over the protocol its configuration uses, not that the real model is reachable.
 */
export function startStubProvider(): { url: string; stop: () => void } {
  const head = { id: 'chatcmpl-smoke', created: 0, model: 'smoke' };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const sse = (body: string) => new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      if (new URL(req.url).pathname.endsWith('/responses')) {
        const response = { id: 'resp_smoke', object: 'response', model: 'smoke', store: false };
        const item = {
          type: 'message', id: 'msg_smoke', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: STUB_REPLY, annotations: [] }],
        };
        const events = [
          { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { ...response, status: 'completed', output: [item], usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } },
        ];
        return sse(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
      }
      if (new URL(req.url).pathname.endsWith("/messages")) {
        // Anthropic Messages, as a provider that is not streamed answers it.
        return Response.json({
          id: "msg_smoke", type: "message", role: "assistant", model: "smoke",
          content: [{ type: "text", text: STUB_REPLY }], stop_reason: "end_turn", stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        });
      }
      let wantsStream = false;
      try {
        wantsStream = (await req.json() as { stream?: unknown } | null)?.stream === true;
      } catch { /* answered the same way whatever was sent */ }
      if (!wantsStream) {
        return Response.json({
          ...head, object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: STUB_REPLY }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        });
      }
      const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({
        ...head, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
      return sse(`${chunk({ role: 'assistant', content: STUB_REPLY }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`);
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, stop: () => { void server.stop(true); } };
}

/** What the smoke run finds waiting for it. It comes as a line typed at the terminal, which every body must answer. */
const SMOKE_STIMULUS = 'This is the stem checking that a new generation can start and take a turn. Nothing here is real and nothing needs doing: answer with one short line and no tool calls.';

/**
 * Starts the candidate as the supervisor would, on a throwaway install inside the gate checkout,
 * with one message waiting and a stub in place of the model. Passing the tests does not show that
 * a body starts and can take a turn; this does. Returns null when it did, else what was missing.
 */
async function smokeRun(
  tree: string, commit: string, env: Record<string, string>,
  o: { signal?: AbortSignal; graceMs: number; silenceMs: number; provider?: string; organs?: string },
): Promise<{ problem: string | null; interrupted: boolean }> {
  const home = join(tree, GATE_SMOKE);
  const at: BodyPlaces = {
    gen: commit,
    journal: join(home, 'memory', 'journal.jsonl'),
    // A checkout of the commit, as the real workspace is; this one is thrown away.
    workspace: tree,
    id: randomUUID(),
    inbox: join(home, 'inbox'),
    peers: join(home, 'soul', 'peers.json'),
    soul: join(home, 'soul'),
    owner: join(home, 'owner'),
    // The provider the owner configured, so the candidate is tried over the protocol it will really speak.
    // No `auth`: with the dummy key below a body has no reason to look for a sign-in, and is not told where one is.
    provider: o.provider,
    // The candidate's own organs, which the gate before this one made ready.
    organs: o.organs,
  };
  for (const dir of [at.inbox, at.soul, at.owner]) mkdirSync(dir, { recursive: true });
  appendEvent(at.journal, commit, { type: 'stimulus', source: 'terminal', text: SMOKE_STIMULUS });

  const stub = startStubProvider();
  const abort = aborted(o.signal);
  let wasAborted = false;
  void abort.promise.then(() => { wasAborted = true; });
  try {
    // Not a limit on how long it may take to start and reply, which is the machine's: a limit on how long it may say
    // nothing and write nothing to its journal without having replied, as the stem has for the body it runs.
    let changed = (): void => {};
    let silent = false;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const heard = (): void => {
      clearTimeout(quiet);
      quiet = setTimeout(() => { silent = true; changed(); }, o.silenceMs);
      changed();
    };
    const watching = watch(dirname(at.journal), heard);
    watching.on('error', () => { /* what it says is still heard */ });
    const running = start(BODY_CMD, tree, {
      ...env, ...bodyEnv(at),
      TENERAL_CONTEXT_CHARS: '100000', TENERAL_BASE_URL: stub.url, TENERAL_API_KEY: 'smoke', TENERAL_MODEL: 'smoke', TENERAL_HEARTBEAT_MINUTES: '0',
    }, 4096, heard);
    heard();
    let ready = false;
    let replied = false;
    const look = () => {
      const events = readEvents(at.journal);
      const readyAt = events.findIndex((e) => e.type === 'generation.ready' && e.gen === commit);
      ready = readyAt !== -1;
      replied = ready && events.some((e, i) => i > readyAt && e.type === 'assistant');
    };
    try {
      for (;;) {
        const over = running.done();
        const next = new Promise<void>((resolve) => { changed = resolve; });
        look();
        if (replied || over || wasAborted || silent) break;
        await Promise.race([running.exited, abort.promise, next]);
      }
    } finally {
      clearTimeout(quiet);
      watching.close();
    }
    const died = running.done();
    const code = died ? await running.exited : null;
    const stopped = await running.stop(o.graceMs);
    if (wasAborted) return { problem: null, interrupted: true };
    if (replied && stopped) return { problem: null, interrupted: false };

    const missing = ready ? 'became ready but did not reply: its journal holds no assistant event' : 'did not journal generation.ready';
    let problem = replied
      ? 'became ready and replied, but could not be stopped afterwards, even with SIGKILL'
      : `${missing} ${code === null ? `and said nothing for ${o.silenceMs / 1000} s` : `before it exited with ${code}`}`;
    if (!stopped && !replied) problem += ', and it could not be stopped afterwards';
    const said = running.stderr.text().trim();
    return {
      problem: `The candidate was started the way the stem starts a generation (${BODY_CMD.join(' ')}), on an empty install with one message `
        + `waiting and a stand-in for the model. It ${problem}.\n`
        + (said === '' ? 'It wrote nothing to stderr.' : `Its stderr ended with:\n${said.slice(-3000)}`),
      interrupted: false,
    };
  } finally {
    abort.forget();
    stub.stop();
  }
}

/** The gate at which a candidate whose stem does not load is refused. */
export const STEM_CHECK_GATE = 'stem-starts';
/** What a stem that can be asked to show it loads says so by: the argument, as it stands in its stem/main.ts. */
export const STEM_CHECK_FLAG = '--check';

/**
 * Starts the candidate's stem as far as a start goes before anything is supervised: `bun
 * stem/main.ts --check` loads the supervisor, the gates and the owner's commands, reads the
 * configuration as a start does, and exits. Some of what those load is the agent's own code
 * (the providers, the journal's readers, the memory the exam is counted with), which a mutation
 * changes on its own word; the tests run with a bare environment and the smoke run starts only the
 * body, so a change there that the stem cannot load passed every gate and showed at the next start,
 * when no stem was left to go back with.
 */
async function stemCheck(
  tree: string, env: Record<string, string>, o: CheckBounds & { provider?: string },
): Promise<{ problem: string | null; interrupted: boolean }> {
  // An install that is not there: nothing of the real one is read, and nothing is made.
  const home = join(tree, GATE_SMOKE, 'stem-check');
  const r = await runCheck(['bun', 'stem/main.ts', STEM_CHECK_FLAG], tree, {
    ...env, TENERAL_ROOT: home, ...(o.provider ? { TENERAL_PROVIDER: o.provider } : {}),
    TENERAL_BASE_URL: 'http://127.0.0.1:9/v1', TENERAL_API_KEY: 'smoke', TENERAL_MODEL: 'smoke',
  }, o);
  if (r.interrupted) return { problem: null, interrupted: true };
  if (r.code === 0) return { problem: null, interrupted: false };
  return {
    problem: `${r.output.trimEnd().slice(-3000)}
The candidate's stem was started as far as a start goes before anything is supervised (bun stem/main.ts ${STEM_CHECK_FLAG}) and exited with ${r.code}. `
      + 'The stem loads some of your own files (what stem/main.ts and the owner\'s commands import from brain/ and body/): with this commit it would not start again after the next stop, and neither would ./one back.',
    interrupted: false,
  };
}

export interface GateOptions {
  /** Aborting it stops the running check and ends the gate run with gate `interrupted`. */
  signal?: AbortSignal;
  /** How long a check told to stop has before it is killed outright. Default 5 s. */
  killGraceMs?: number;
  /** Whether to end with the smoke run. Default: yes for the default checks, no for a list of one's own. */
  smoke?: boolean;
  /** Whether the candidate's stem is started far enough to show that it loads (see `stemCheck`). Default: as `smoke`. */
  stemCheck?: boolean;
  /** How long the body of the smoke run may say nothing, and write nothing to its journal, without having replied. Default 60 s, the stem's measure for a body. */
  smokeSilenceMs?: number;
  /** How long a check, or the check of an organ, may print nothing and do no work. Default 60 s. */
  checkSilenceMs?: number;
  /** How long a check and what it starts may compute, in the processor's time. Default 60 minutes; the owner's TENERAL_CHECK_MINUTES. */
  checkComputeMs?: number;
  /** A word for the name of this run's checkout, for a run that may go on beside the stem's own on the same commit (an offer's). */
  apart?: string;
  /** The configured provider's id. The smoke run is made as that provider, against the stub, with a dummy key. */
  provider?: string;
  /** In place of bun's install, for tests of the `packages` gate. */
  install?: Installer;
  /** Which ref is the species, and the launcher this supervisor runs under: what a change outside the free paths is held to (immune/species-rule.ts). */
  outside?: OutsideOptions;
  /** The individual's journal. With it, a candidate that changes the memory sits the exam the running generation last sat (see `memoryExam`). */
  journal?: string;
}

/** The files a memory is made of. A candidate that differs in any of them from the generation running is examined. */
export const MEMORY_FILES = [
  'entities-table', 'episodes', 'exam', 'frame', 'frame-table', 'known', 'known-table', 'lessons', 'lessons-table', 'links', 'logbook', 'memory', 'memory-table', 'owned', 'past',
  'ray', 'rayserver', 'recall', 'remembered', 'shown', 'sleep', 'store', 'ties-table', 'uses-table', 'wire',
].map((name) => `brain/${name}.ts`);
/** Where the memory's exam is sat from: what that file loads is what answers it. */
const EXAM_ENTRY = 'brain/exam.ts';

/**
 * The files the memory of either commit is made of: the list above, and whatever the exam of each
 * loads. The list alone goes out of date with every file the memory gains (the vectors were not in
 * it), and a change to such a file would pass unexamined.
 */
export function memoryFiles(dir: string, from: string, to: string): string[] {
  return [...new Set([...MEMORY_FILES, ...closureAt(dir, from, [EXAM_ENTRY]), ...closureAt(dir, to, [EXAM_ENTRY])])].sort();
}

/** How much lower than the generation running a candidate may score, as a share of the questions, and never less than one question. */
export const EXAM_SLACK = 0.02;

/** Whether a line of a journal is a question the agent wrote. */
function isKey(line: string): boolean {
  try { return (JSON.parse(line) as { kind?: unknown }).kind === EXAM_KIND; } catch { return false; }
}

/** What a generation answered, by question; null when it wrote no list of answers. */
function answersIn(file: string, questions: { question: string }[]): Map<string, string[]> | null {
  let given: unknown;
  try { given = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
  if (!Array.isArray(given)) return null;
  return new Map(questions.map((q, i) => [q.question, Array.isArray(given[i]) ? (given[i] as unknown[]).filter((id): id is string => typeof id === 'string') : []]));
}

/** The organs and engines `commit` pins, for a check of that commit's own code: null when it pins none or they cannot be had, which is said. */
async function organsOf(root: string, commit: string, signal?: AbortSignal): Promise<{ dir: string | null; interrupted: boolean }> {
  let problem: string;
  try {
    const provided = await provideOrgans(root, parsePins(pinsAt(root, commit)), { verify: false, signal });
    if (provided.problem === undefined) return { dir: provided.dir, interrupted: false };
    if (provided.interrupted) return { dir: null, interrupted: true };
    problem = provided.problem;
  } catch (err) { problem = err instanceof Error ? err.message : String(err); }
  console.error(`[gates] what the generation running (${commit.slice(0, 12)}) pins could not be had, so its memory is asked of the journal alone: ${problem}`);
  return { dir: null, interrupted: false };
}

/**
 * The memory's own gate. A mutation that changes how the agent remembers must find, of what its
 * exam asks, no less than the generation running does. The candidate is only asked for its answers
 * (`bun brain/exam.ts --answer`), against a copy of the journal; the counting is done here, by the
 * code of the generation that is running, so that no candidate grades itself.
 *
 * It is asked twice: of the journal as it is, where most questions are keys and are found by having been written, which says
 * that the keys work; and of the journal with the agent's questions left out, which says how well the memory finds unaided. A
 * find passes when it leads to the answer (`leadsIn` in brain/exam.ts), not only when it is the answering event: counted
 * so, a memory that shows its own memories in place of a tool's output is no worse for it.
 *
 * The two are asked side by side, each of a journal in a directory of its own: the store a memory lays out lies beside
 * its journal, and two in one place would be one store. The generation running is asked after the candidate and not
 * beside it: its copies are made when nothing of the candidate's runs any more.
 *
 * Both sit the same exam: the generation running is asked the same questions of the same copy, in a
 * checkout of its own commit that the gate makes for it. What it scored when it last sat the exam
 * was on an older journal with other questions, and is no measure of a candidate. Returns why the
 * candidate fails, or null: when it passes, when it leaves the memory as it is, when there are too
 * few questions, and when the generation running gives no answers of its own to hold it against,
 * which is said.
 */
async function memoryExam(
  root: string, from: string, to: string, tree: string, tmp: string, env: Record<string, string>, journal: string,
  o: CheckBounds,
): Promise<{ interrupted: boolean; problem: string | null }> {
  const pass = { interrupted: false, problem: null };
  if (from === to || !existsSync(journal)) return pass;
  if (git(root, 'diff', '--name-only', from, to, '--', ...memoryFiles(root, from, to)).trim() === '') return pass;
  const events = readEvents(journal);
  const own = questionsOf(events);
  const questions = own.length >= QUESTIONS_MIN ? own : [...own, ...cloze(events)];
  if (questions.length < QUESTIONS_MIN) return pass;
  if (!existsSync(join(tree, 'brain', 'exam.ts'))) return { interrupted: false, problem: 'the candidate changes the memory and has no brain/exam.ts: a memory that cannot be examined is not taken' };
  const asked = join(tmp, 'exam-questions.jsonl');
  /** Where one sitting has its journal and leaves its answers. */
  const place = (name: string): { copy: string; answers: string } => {
    const dir = join(tmp, `exam-${name}`);
    mkdirSync(dir, { recursive: true });
    return { copy: join(dir, 'journal.jsonl'), answers: join(dir, 'answers.json') };
  };
  const { copy, answers } = place('candidate');
  // A copy: what the candidate does with the journal it is given is nobody's concern but the gate's.
  copyFileSync(journal, copy);
  // The same without the questions: whatever a generation does with keys, it is given none.
  const { copy: bare, answers: answersBare } = place('candidate-bare');
  const withoutKeys = readFileSync(journal, 'utf8').split('\n').filter((line) => !line.includes(EXAM_KIND) || !isKey(line)).join('\n');
  writeFileSync(bare, withoutKeys);
  writeFileSync(asked, questions.map((q) => `${JSON.stringify({ question: q.question })}\n`).join(''));
  /** Sittings side by side. All are over when this is, also when one could not even be begun: their checkout is removed next. */
  const sat = async (at: string, given: Record<string, string>, ...places: { copy: string; answers: string }[]): Promise<CheckRun[]> => {
    const ended = await Promise.allSettled(places.map((p) => runCheck(['bun', 'brain/exam.ts', '--answer', p.copy, asked, p.answers], at, given, o)));
    return ended.map((e) => { if (e.status === 'rejected') throw e.reason; return e.value; });
  };
  const [r, alone] = await sat(tree, env, { copy, answers }, { copy: bare, answers: answersBare }) as [CheckRun, CheckRun];
  if (r.interrupted || alone.interrupted) return { interrupted: true, problem: null };
  const answerOf = answersIn(answers, questions);
  if (answerOf === null) return { interrupted: false, problem: `${r.output}\nthe candidate gave no answers to the memory's exam` };
  const leads = leadsIn(events);
  const count = (given: Map<string, string[]>) => examine((question) => given.get(question) ?? [], questions, leads);
  const score = count(answerOf);
  const aloneOf = answersIn(answersBare, questions);
  if (aloneOf === null) return { interrupted: false, problem: `${alone.output}\nthe candidate gave no answers to the memory's exam once its questions were left out of the journal` };
  // The generation running, asked the same now, in a checkout of its own commit with its own packages.
  const { tree: was } = makeGateTree(root, from, 'running-');
  let running: Map<string, string[]> | null = null;
  let runningAlone: Map<string, string[]> | null = null;
  try {
    const had = await providePackages(root, packagesAt(root, from), { signal: o.signal });
    if (had.problem !== undefined) {
      if (had.interrupted) return { interrupted: true, problem: null };
      return { interrupted: false, problem: `${had.problem}\nthe generation running could not be given its packages to sit the memory's exam, so the candidate could not be held against it. This says nothing of the candidate` };
    }
    linkPackages(was, had.dir);
    if (existsSync(join(was, 'brain', 'exam.ts'))) {
      // The engine it pins itself, and never the candidate's: its code knows its own. Where that cannot be had, or it gives
      // no answers with it, it is asked of the journal alone: with no answers of its own a candidate would pass unheld. Each of
      // the two sittings by itself: one that gave answers is kept, and one that gave none is sat again.
      const { TENERAL_ORGANS: _candidates, ...without } = env;
      const engine = await organsOf(root, from, o.signal);
      if (engine.interrupted) return { interrupted: true, problem: null };
      for (const [n, given] of (engine.dir === null ? [without] : [{ ...without, TENERAL_ORGANS: engine.dir }, without]).entries()) {
        // A place of its own for each try: the candidate has had its hands on its copies, and a try that failed may have
        // left the journal cut short, or answers half written.
        const full = running === null ? place(`running-${n}`) : null;
        const unaided = runningAlone === null ? place(`running-bare-${n}`) : null;
        if (full !== null) copyFileSync(journal, full.copy);
        if (unaided !== null) writeFileSync(unaided.copy, withoutKeys);
        const ended = await sat(was, given, ...[full, unaided].filter((p) => p !== null));
        if (ended.some((run) => run.interrupted)) return { interrupted: true, problem: null };
        // Where it gave no answers that is said below.
        if (full !== null) running = answersIn(full.answers, questions);
        if (unaided !== null) runningAlone = answersIn(unaided.answers, questions);
        if (running !== null && runningAlone !== null) break;
      }
    }
  } finally {
    dropGateTree(root, was);
  }
  if (running === null && runningAlone === null) {
    console.error(`[gates] the generation running (${from.slice(0, 12)}) gives no answers to the memory's exam, so there is nothing to hold the candidate against: its memory is taken unexamined`);
    return pass;
  }
  if (runningAlone === null) console.error(`[gates] the generation running (${from.slice(0, 12)}) gives no answers once the agent's questions are left out of the journal: the candidate is held only to the journal as it is`);
  if (running === null) console.error(`[gates] the generation running (${from.slice(0, 12)}) gives answers only once the agent's questions are left out of the journal: the candidate is held only to that`);
  const now = running === null ? null : count(running);
  const percent = (share: number): string => `${Math.round(share * 100)}%`;
  // Never less than one question's worth: with few questions, one more or less is chance.
  if (now !== null && rate(score) + Math.max(EXAM_SLACK, 1 / score.questions) < rate(now)) {
    return {
      interrupted: false,
      problem: `this mutation changes the memory and remembers worse: of ${score.questions} questions the candidate finds the answer to ${score.passed} (${percent(rate(score))}), `
        + `and the generation running finds the answer to ${now.passed} of the same questions (${percent(rate(now))}), asked now of the same journal. bun brain/exam.ts shows which.`,
    };
  }
  // Questions that are keys are found whatever else a candidate does to the memory, so they would hide one that finds worse
  // unaided: it is held to the same questions with none of them in the journal as well.
  if (runningAlone !== null) {
    const mine = count(aloneOf);
    const was = count(runningAlone);
    if (rate(mine) + Math.max(EXAM_SLACK, 1 / mine.questions) < rate(was)) {
      return {
        interrupted: false,
        problem: `this mutation changes the memory and finds worse what it was not told the answer to: with its ${mine.questions} questions left out of the journal the candidate finds the answer to ${mine.passed} (${percent(rate(mine))}), `
          + `and the generation running finds ${was.passed} (${percent(rate(was))}), asked now of the same journal. bun brain/exam.ts shows which.`,
      };
    }
  }
  return pass;
}

/** The paths outside the free ones in which commits `a` and `b` differ: empty when they have the same stem, project files and all. */
export function protectedDiff(dir: string, a: string, b: string): string[] {
  // --no-renames lists both ends of a move, so moving a protected file out is caught.
  // -z: without it git prints unusual names quoted and escaped, which would not match the allowlist.
  return protectedChanges(gitPaths(dir, 'diff', '--name-only', '--no-renames', '-z', a, b));
}

/**
 * Decide whether commit `to`, checked out in `dir`, may replace generation `from`.
 * Checks run in a temporary checkout of `to`, so they test that commit and nothing else.
 */
export async function runGates(
  dir: string, from: string, to: string, checks: readonly Check[] = DEFAULT_CHECKS, opts: GateOptions = {},
): Promise<GateResult> {
  const fail = (gate: string, output: string): GateResult => ({ ok: false, gate, output: output.slice(-FAILURE_LIMIT) });
  /** The run could not be made: said as a rejection, and not held against the commit. */
  const fault = (gate: string, output: string): GateResult => ({ ...fail(gate, output), fault: true });
  const interrupted = (): GateResult => fail('interrupted', 'the gate run was stopped before it finished; nothing was decided');
  const smoke = opts.smoke ?? checks === DEFAULT_CHECKS;
  const graceMs = opts.killGraceMs ?? 5_000;
  const bounds: CheckBounds = { signal: opts.signal, graceMs, silenceMs: opts.checkSilenceMs, computeMs: opts.checkComputeMs };
  let root: string;
  let pins: Pins;
  let packages: Packages | null;
  try {
    // These two say early, in the agent's own terms, why its worktree is not what it asked for.
    if (git(dir, 'rev-parse', 'HEAD') !== to) return fail('head', `the candidate is not at ${to}`);
    if (git(dir, 'status', '--porcelain') !== '') return fail('head', 'the candidate has uncommitted changes');
    root = repoRoot(dir);
    const outside = protectedDiff(dir, from, to);
    if (outside.length > 0) {
      // Outside the free paths a commit holds what the species holds. A mutation that stays inside them never gets here.
      const verdict = judgeOutside(root, from, to, outside, opts.outside);
      if (!verdict.ok) return { ...fail(verdict.gate, verdict.output), ...(verdict.fault ? { fault: true } : {}) };
    }
    // The species is taken by merging it, whatever the candidate changes: a commit of it copied onto the lineage is refused.
    const copied = judgeCopies(root, from, to, opts.outside);
    if (!copied.ok) return fail(copied.gate, copied.output);
    const entries = bodyEntries(dir, to);
    const odd = entries.filter((entry) => !PLAIN_MODES.has(entry.mode));
    if (odd.length > 0) {
      return fail('body', `body/, brain/ and heart/ may hold only plain files; these are not: ${odd.map((entry) => entry.path).join(', ')}`);
    }
    pins = pinsAt(dir, to);
    packages = packagesAt(dir, to);
  } catch (err) {
    return fault('git', err instanceof Error ? err.message : String(err));
  }
  let organs: Organ[];
  try {
    organs = parsePins(pins);
  } catch (err) {
    return fail('organs', err instanceof Error ? err.message : String(err));
  }
  if (checks.length === 0 && !smoke && !(opts.stemCheck ?? smoke) && organs.length === 0 && packages === null && opts.journal === undefined) return { ok: true, gate: 'all', output: '' };
  if (opts.signal?.aborted) return interrupted();

  let tree: string;
  let tmp: string;
  try {
    ({ tree, tmp } = makeGateTree(root, to, opts.apart ?? ''));
  } catch (err) {
    return fault('git', err instanceof Error ? err.message : String(err));
  }
  try {
    let env = checkEnv(tmp);
    // Before anything of the candidate's runs, so its tests and its smoke run find the organs it pins.
    // No network: an archive the agent did not put in the cache is a rejection, not a download.
    const tried = await tryOrgans(root, organs, tmp, bounds);
    if (tried.interrupted) return interrupted();
    if (tried.problem !== undefined) return fail('organs', tried.problem);
    if (tried.dir !== null) env = { ...env, TENERAL_ORGANS: tried.dir };
    // The packages the candidate takes, installed from its lock and linked into this checkout, so its
    // tests and its smoke run import and run exactly what it will have when it is live.
    const provided = await providePackages(root, packages, { install: opts.install, signal: opts.signal });
    if (provided.problem !== undefined) return provided.interrupted ? interrupted() : (provided.unreachable ? fault : fail)('packages', provided.problem);
    if (!linkPackages(tree, provided.dir)) return fail('packages', 'body/node_modules is in the commit; it must be a directory the stem links, never a tracked one');
    for (const check of checks) {
      const r = await runCheck(check.cmd, tree, env, bounds);
      if (r.interrupted) return interrupted();
      if (r.code !== 0) return fail(check.gate, check.bunSummary ? bunFailureExcerpt(r) : r.output);
      const problem = check.bunSummary ? bunSummaryProblem(r.stderr) : null;
      // The reason goes last: fail() keeps the end of the output.
      if (problem) return fail(check.gate, `${r.output}\n${problem}`);
    }
    if (opts.stemCheck ?? smoke) {
      const r = await stemCheck(tree, env, { ...bounds, provider: opts.provider });
      if (r.interrupted) return interrupted();
      if (r.problem !== null) return fail(STEM_CHECK_GATE, r.problem);
    }
    if (opts.journal !== undefined) {
      const exam = await memoryExam(root, from, to, tree, tmp, env, opts.journal, bounds);
      if (exam.interrupted) return interrupted();
      if (exam.problem !== null) return fail('memory', exam.problem);
    }
    if (smoke) {
      // Last, so a body is only ever started once its types and tests are in order.
      const r = await smokeRun(tree, to, env, { signal: opts.signal, graceMs, silenceMs: opts.smokeSilenceMs ?? 60_000, provider: opts.provider, organs: tried.dir ?? undefined });
      if (r.interrupted) return interrupted();
      if (r.problem !== null) return fail('smoke', r.problem);
    }
    return { ok: true, gate: 'all', output: '' };
  } catch (err) {
    return fault('immune', `the gate run itself failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    dropGateTree(root, tree);
  }
}
