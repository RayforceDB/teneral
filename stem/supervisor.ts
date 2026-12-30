import {
  existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { identity } from '../body/envelope';
import { BODY_CMD, DEFAULT_CHECKS, allowance, bodyEnv, dropLeftoverGateTrees, linkModules, organsAt, packagesAt, pinsAt, protectedDiff, runGates, stemDiff, strayModules, type GateResult } from '../immune/gates';
import { LINEAGE_BRANCH, git, gitOk, gitRun, run, reasonOf, COMMIT, pause } from '../immune/run';
import {
  appendEvent, isMutationRejection, isMutationRequest, journalSize, readEvents, readEventsFrom, type JournalEvent,
} from '../brain/journal';
import { organCache, parsePins, provideOrgans } from '../immune/organs';
import { linkPackages, packagesCache, providePackages } from '../immune/packages';
import { authDir, providerFor } from '../brain/providers';
import { cageNotice } from '../immune/species-rule';
import { isInert } from '../immune/protected';
import { describe, watchConfiguration, type Managed } from './configuration';
import { dropLeftAside, dropLeftUnfinished, writeWhole } from '../immune/whole';

/** The agent exits with this code to ask for a mutation. */
export const MUTATION_EXIT = 75;
/** Crashes in a row, with no reply in between, before a generation is given up on. */
export const CRASH_LIMIT = 3;
/** Rejections in a row of one and the same commit before the supervisor stops and leaves it to the owner. */
export const REJECTION_LIMIT = 3;
/** How often one and the same commit may be promoted and rolled back before it is refused unchanged. */
export const ROLLBACK_LIMIT = 2;

export interface Exit {
  code: number;
  /** The generation journaled `generation.ready` during this run. */
  ready: boolean;
}

export type Decision = 'stop' | 'gate' | 'restart' | 'rollback' | 'halt';

/** `crashes` counts earlier crashes of this generation since its last reply. */
export function decide(exit: Exit, s: { hasPrevious: boolean; crashes: number }): Decision {
  // A clean exit is the owner stopping an agent that ran. A generation promoted over another that never got
  // as far as ready did not run, whatever it exited with: it is given up like one that fell over.
  if (exit.code === 0 && (exit.ready || !s.hasPrevious)) return 'stop';
  // Only a generation that proved it can start may ask for a mutation, so `previous` is always one that did.
  if (exit.code === MUTATION_EXIT && exit.ready) return 'gate';
  const givenUp = !exit.ready || s.crashes + 1 >= CRASH_LIMIT;
  if (!givenUp) return 'restart';
  return s.hasPrevious ? 'rollback' : 'halt';
}

/** The longest the supervisor waits before restarting a crashed generation. */
export const RESTART_DELAY_CAP_MS = 30_000;

export interface Paths {
  root: string;
  /** Worktree the running agent's code is checked out in. */
  live: string;
  /** Worktree the agent edits. */
  candidate: string;
  journal: string;
  state: string;
  /** Holds the pid of the supervisor running this install. */
  lock: string;
  /** Names the body process while one runs, so a later supervisor can stop a body this one left behind. */
  child: string;
  /** Where other agents and programs drop messages for this one. */
  inbox: string;
  /** The owner's list of peers: name to inbox directory. */
  peers: string;
  /** The individual's soul files. Never in git. */
  soul: string;
  /** Where the owner's typed lines are left for the body, one file each. See keeper/owner.ts. */
  owner: string;
  /** Where sign-in credentials are kept. See brain/signin.ts. */
  auth: string;
  /** What the brain is doing with the model right now, for the owner's terminal. See brain/pulse.ts. */
  pulse: string;
  /** Names a generation whose stem is new and not yet proven, for the launcher. See stem/launcher.ts. */
  trial: string;
}

export function paths(root: string): Paths {
  return {
    root,
    live: join(root, '.teneral', 'live'),
    candidate: join(root, '.teneral', 'candidate'),
    journal: join(root, 'memory', 'journal.jsonl'),
    state: join(root, '.teneral', 'state.json'),
    lock: join(root, '.teneral', 'lock'),
    child: join(root, '.teneral', 'child.json'),
    inbox: join(root, 'inbox'),
    peers: join(root, 'soul', 'peers.json'),
    soul: join(root, 'soul'),
    owner: join(root, '.teneral', 'owner'),
    auth: authDir(root),
    trial: join(root, '.teneral', 'trial.json'),
    pulse: join(root, '.teneral', 'pulse.json'),
  };
}

export interface State {
  current: string;
  /** The generation to return to if `current` fails; null when there is none. */
  previous: string | null;
}

/**
 * The install a stem entry point acts on, given where its own stem/ directory is. The launcher
 * says it in TENERAL_ROOT. Without that, a stem in a generation's checkout, `.teneral/live`,
 * belongs to the install two directories up, and any other is the install's own.
 */
export function installRoot(stemDir: string, env: Record<string, string | undefined> = process.env): string {
  if (env.TENERAL_ROOT) return env.TENERAL_ROOT;
  const home = dirname(stemDir);
  return home.endsWith(join('.teneral', 'live')) ? dirname(dirname(home)) : home;
}

const isCommit = (value: unknown): value is string => typeof value === 'string' && COMMIT.test(value);

export function readState(p: Paths): State {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(p.state, 'utf8'));
  } catch (err) {
    throw new Error(`${p.state} cannot be read as JSON: ${reasonOf(err)}`);
  }
  const s = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>;
  if (!isCommit(s.current) || !(s.previous === null || isCommit(s.previous))) {
    throw new Error(`${p.state} does not hold a state: "current" must be a 40-character commit and "previous" a commit or null`);
  }
  return { current: s.current, previous: s.previous };
}

/** The state reaches the disk before anything is done about it, so a kill at any point can be repaired from it. */
export function saveState(p: Paths, state: State): void {
  writeWhole(p.state, `${JSON.stringify(state, null, 2)}\n`, { durable: true });
}

const isWorktree = (dir: string): boolean => existsSync(join(dir, '.git'));

/** Why an individual's two worktrees are locked, as `git worktree list` shows it. */
export const WORKTREE_LOCK = 'a teneral individual lives here; its path may exist only inside its container';

/**
 * Create whatever is missing of: the live worktree, the candidate worktree on the
 * lineage branch, the state file. Safe to run again after an init that died partway,
 * and on every start. The state is written last, so its presence means init finished.
 */
export function init(root: string): State {
  const p = paths(root);
  const known = existsSync(p.state) ? readState(p) : null;
  const head = known?.current ?? git(root, 'rev-parse', 'HEAD');
  mkdirSync(join(root, '.teneral'), { recursive: true });
  // `git gc` forgets worktrees whose directories it cannot find, after three months by default.
  // An individual raised in a container has its worktrees at paths that exist only in there
  // (/teneral/...), so a gc run on the host, by hand or by git itself, would count them as gone.
  git(root, 'config', '--local', 'gc.worktreePruneExpire', 'never');
  // An install that was moved has worktrees that point at where it used to be, and the repository at where
  // they used to be. Mend both directions before pruning, which would otherwise forget them as gone.
  const present = [p.live, p.candidate].filter(isWorktree);
  if (present.length > 0) gitRun(root, 'worktree', 'repair', ...present);
  // Both are locked below, and a locked worktree is never forgotten: one whose directory is really gone, as seen from here, is unlocked first.
  for (const dir of [p.live, p.candidate]) if (!existsSync(dir)) gitRun(root, 'worktree', 'unlock', dir);
  // Forget worktrees whose directories are gone; git refuses to add those again otherwise.
  git(root, 'worktree', 'prune');
  const works = (dir: string): boolean => gitOk(dir, 'rev-parse', '--git-dir');
  // live holds nothing that is not in a commit, so one that cannot be mended is made again.
  if (isWorktree(p.live) && !works(p.live)) rmSync(p.live, { recursive: true, force: true });
  if (isWorktree(p.candidate) && !works(p.candidate)) {
    throw new Error(`${p.candidate} is no longer a checkout git can use, and it may hold work that is not committed; `
      + 'mend it by hand (git worktree repair) or move it away');
  }
  if (!isWorktree(p.live)) git(root, 'worktree', 'add', '--detach', p.live, head);
  if (!isWorktree(p.candidate)) {
    const hasBranch = gitOk(root, 'show-ref', '--verify', '--quiet', `refs/heads/${LINEAGE_BRANCH}`);
    if (hasBranch) git(root, 'worktree', 'add', p.candidate, LINEAGE_BRANCH);
    else git(root, 'worktree', 'add', '-b', LINEAGE_BRANCH, p.candidate, head);
  }
  // An individual raised in a container has these two at paths that exist only in there. A `git worktree prune`
  // run on the host, by a person, by a tool that makes a worktree of its own here, or by a gate run there,
  // counts them as gone and forgets them, and the running agent loses its checkouts. Git never prunes a
  // locked worktree. Locking one that is locked already fails, which is as good.
  for (const dir of [p.live, p.candidate]) gitRun(root, 'worktree', 'lock', '--reason', WORKTREE_LOCK, dir);
  linkModules(root, p.live);
  linkModules(root, p.candidate);
  if (known) return known;
  const state: State = { current: head, previous: null };
  saveState(p, state);
  return state;
}

/** Make the live worktree exactly `commit`: no other checkout, no local edits, no stray files. */
function syncLive(p: Paths, commit: string): void {
  git(p.live, 'checkout', '-q', '-f', '--detach', commit);
  // Twice forced: once leaves a directory that is a repository of its own, such as something cloned
  // there, and live would hold what no commit does. Only the two links the stem makes are spared;
  // by the bare name, a real `node_modules` anywhere in the checkout was.
  git(p.live, 'clean', '-q', '-ffdx', '-e', '/node_modules', '-e', '/body/node_modules');
}

/**
 * Makes the packages of the running generation what its checkout finds. A real directory at
 * `body/node_modules` there is in no commit (the gates refuse one that tracks it) and was not made by
 * the stem: it would stand in for the tree the generation was gated with, so it is removed.
 */
function linkLive(p: Paths, dir: string | null, log: (line: string) => void): void {
  if (linkPackages(p.live, dir)) return;
  const stray = join(p.live, 'body', 'node_modules');
  log(`${stray} is a directory nobody pinned, where the stem links this generation's packages; removed it`);
  run(['chmod', '-R', 'u+rwX', stray], { cwd: p.root });
  rmSync(stray, { recursive: true, force: true });
  if (!linkPackages(p.live, dir)) throw new Error(`${stray} could not be replaced by the link to the generation's packages`);
}

/**
 * The state is saved before the journal hears of a promotion or rollback. If the
 * supervisor died in between, write the missing event now, so the agent still
 * finds the stem's note about what happened to it.
 */
function reconcileJournal(p: Paths, state: State, events: JournalEvent[]): void {
  let journaled: string | null = null;
  for (let i = events.length - 1; i >= 0 && journaled === null; i--) {
    const e = events[i]!;
    if (e.type === 'generation.promoted') journaled = e.commit;
    else if (e.type === 'generation.rolledback') journaled = e.to;
  }
  if (journaled === state.current) return;
  if (state.previous !== null) {
    appendEvent(p.journal, state.current, { type: 'generation.promoted', commit: state.current, previous: state.previous });
  } else if (journaled !== null) {
    appendEvent(p.journal, state.current, {
      type: 'generation.rolledback', commit: journaled, to: state.current,
      reason: 'the stem was stopped while rolling back, before it recorded why',
    });
  }
}

/** What the agent is told when a mutation it asked for was never judged. */
const INTERRUPTED = 'The stem was stopped, or the body died, before the gates finished with this commit. Nothing was decided about it. Ask for it again.';

/**
 * A mutation request must not be left hanging: the agent waits for one of three answers. If the
 * latest request in `events` has none after it, say that it was interrupted. Returns whether it did.
 */
function answerPendingMutation(p: Paths, gen: string, events: JournalEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (isMutationRejection(e) || e.type === 'generation.promoted' || e.type === 'generation.rolledback') return false;
    if (isMutationRequest(e)) {
      appendEvent(p.journal, gen, { type: 'mutation.rejected', commit: e.commit, gate: 'interrupted', output: INTERRUPTED });
      return true;
    }
  }
  return false;
}

/** The kind of the note the stem journals when the owner changed the model while the agent ran. */
const PROVIDER_CHANGED = 'provider.changed';

/** Journals which model the agent thinks with from here on, and from which provider. Never the key or the address. */
function noteProvider(p: Paths, gen: string, to: Managed): void {
  appendEvent(p.journal, gen, { type: 'note', kind: PROVIDER_CHANGED, data: { provider: providerFor(to.TENERAL_PROVIDER).id, model: to.TENERAL_MODEL ?? '' } });
}

/**
 * Whether the current generation still has to show it can reply. One that was promoted over
 * another is on probation until its first assistant event; one with nothing to go back to never is.
 */
function onProbation(state: State, events: JournalEvent[]): boolean {
  if (state.previous === null) return false;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === 'assistant' && e.gen === state.current) return false;
    if (e.type === 'generation.promoted' && e.commit === state.current) return true;
  }
  return true;
}

/**
 * Whether a generation on probation that has not replied is excused for now, because its owner
 * interrupted it (keeper/owner.ts) and either nothing has been said to it since, so that no reply
 * is owed, or the first thing said since came only within the time just measured (`lately`), so
 * that it has not had its full time for it yet. Being stopped by the owner is not silence. It is
 * not a reply either: the generation stays on probation and is measured again.
 */
export function excused(gen: string, all: JournalEvent[], lately: JournalEvent[]): boolean {
  const stopped = all.findLastIndex((e) => e.type === 'turn.interrupted' && e.gen === gen);
  if (stopped === -1) return false;
  const owed = all.slice(stopped + 1).find((e) => isMutationRejection(e) || ['stimulus', 'generation.promoted', 'generation.rolledback'].includes(e.type));
  return owed === undefined || lately.some((e) => e.id === owed.id);
}

/**
 * Whether a generation that has not replied was kept from it by its provider: the last thing its
 * body journaled about a turn is that the request may be accepted later (a limit of the plan, a
 * rate, a server fault, no answer: `passing` in brain/retry.ts) and that it will ask again. That is
 * not silence, and going back a generation would mend nothing: the one before asks the same
 * provider. It holds for `withinMs` from the time of that note, or from when the body said it
 * would ask again if that is later, so that a body which then neither answers nor says why is
 * still found silent.
 */
export function unanswered(gen: string, all: JournalEvent[], now: number, withinMs: number): boolean {
  const last = all.findLast((e) => e.gen === gen && (e.type === 'assistant' || (e.type === 'note' && e.kind === 'turn.failed')));
  if (last === undefined || last.type !== 'note') return false;
  const data = (typeof last.data === 'object' && last.data !== null ? last.data : {}) as { kind?: unknown; retryAt?: unknown };
  if (data.kind !== 'passing') return false;
  const again = typeof data.retryAt === 'string' ? Date.parse(data.retryAt) : NaN;
  const from = Math.max(Date.parse(last.ts) || 0, Number.isFinite(again) ? again : 0);
  return now - from < withinMs;
}

/** The reason `./one back` gives (keeper/back.ts, which takes it from here). */
export const SET_ASIDE = 'was set aside by your owner';

/**
 * How often `commit` was promoted and then rolled back by a stem: by the supervisor, or by the
 * launcher for a stem that failed its trial. Being sent back by the owner (`./one back`) is the
 * owner's choice and says nothing against the commit.
 */
export function rolledBack(commit: string, events: JournalEvent[]): number {
  return events.filter((e) => e.type === 'generation.rolledback' && e.commit === commit && e.reason !== SET_ASIDE).length;
}

/** Locks this process holds, so a lock file naming our own pid can be told from one a dead process with the same pid left. */
const heldLocks = new Set<string>();

/** The command line of a running process as /proc gives it, or null where there is no /proc or no such process. */
function cmdlineOf(pid: number | 'self'): string[] | null {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * Whether `pid` is alive and still the program `cmd` says it was. A pid is given to another
 * program sooner or later, at the latest after a reboot; where /proc exists, the command line
 * tells the two apart. Without /proc, or with nothing recorded, being alive is all there is.
 */
function isProgram(pid: number, cmd: string[] | null): boolean {
  if (!pidAlive(pid)) return false;
  const now = cmdlineOf(pid);
  if (cmd === null || now === null) return true;
  return now.join('\0') === cmd.join('\0');
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** What a lock file says: a pid, and what that process was when it took the lock. NaN for a file that is gone or is not a lock. */
function lockRecord(lock: string): { pid: number; cmd: string[] | null } {
  let pid = Number.NaN;
  let cmd: string[] | null = null;
  try {
    const [first = '', second = ''] = readFileSync(lock, 'utf8').split('\n');
    pid = Number(first.trim());
    const parsed: unknown = second.trim() === '' ? null : JSON.parse(second);
    if (Array.isArray(parsed)) cmd = parsed.map(String);
  } catch { /* gone again, or not a lock */ }
  return { pid, cmd };
}

/**
 * The pid of the live supervisor that holds the lock, or null when nobody does. Only looks: for
 * the owner's screen, which says whether the agent is running. It has to be asked from where
 * the supervisor's pid means something, which `./one talk` is: it runs in the same container.
 */
export function holder(lock: string): number | null {
  const { pid, cmd } = lockRecord(lock);
  return Number.isInteger(pid) && pid > 0 && isProgram(pid, cmd) ? pid : null;
}

/**
 * Whether the body the record at `child` names is running: the record alone does not say so, since a body that was
 * killed leaves it behind. Asked by the owner's clients, which show a body that is gone as gone.
 */
export function bodyRunning(child: string): boolean {
  try {
    const record = JSON.parse(readFileSync(child, 'utf8')) as Partial<ChildRecord> | null;
    return typeof record?.pid === 'number' && Number.isInteger(record.pid) && record.pid > 1
      && isProgram(record.pid, Array.isArray(record.cmd) ? record.cmd : null);
  } catch { return false; }
}

/** Takes the lock and returns null, or returns the pid of the live supervisor that holds it. */
export function takeLock(lock: string): number | null {
  mkdirSync(dirname(lock), { recursive: true });
  // Written aside and linked into place, so the lock never exists without a pid in it.
  const mine = `${lock}.${process.pid}`;
  // The pid, and on a second line what this process is, so the pid alone is not taken for a supervisor later.
  const self = cmdlineOf('self');
  writeFileSync(mine, `${process.pid}\n${self === null ? '' : `${JSON.stringify(self)}\n`}`);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        linkSync(mine, lock);
        heldLocks.add(lock);
        return null;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      const { pid, cmd } = lockRecord(lock);
      const ours = pid === process.pid && heldLocks.has(lock);
      const alive = Number.isInteger(pid) && pid > 0 && isProgram(pid, cmd) && (pid !== process.pid || ours);
      if (alive) return pid;
      rmSync(lock, { force: true });
    }
    throw new Error('it keeps reappearing');
  } finally {
    rmSync(mine, { force: true });
  }
}

export function dropLock(lock: string): void {
  heldLocks.delete(lock);
  rmSync(lock, { force: true });
}

/** What is written to `Paths.child` while a body runs. */
interface ChildRecord {
  pid: number;
  gen: string;
  cmd: string[];
}


async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (pidAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await pause(20);
  }
  return true;
}

/**
 * A supervisor that was killed outright leaves its body running, still writing to the
 * journal and reading the terminal. Stop it before starting another. Returns false
 * only if it could not be stopped.
 */
async function stopOrphan(p: Paths, graceMs: number, log: (line: string) => void): Promise<boolean> {
  if (!existsSync(p.child)) return true;
  let record: { pid: number; gen: string; cmd: string[] | null } | null = null;
  try {
    const parsed = JSON.parse(readFileSync(p.child, 'utf8')) as Partial<ChildRecord> | null;
    if (parsed && Number.isInteger(parsed.pid) && parsed.pid! > 1) {
      // The pid is the only handle a later supervisor has. A torn record must not make it safe to
      // start another writer beside that process; where /proc can identify it, still require the
      // body command line, and otherwise leave an unknown live pid alone rather than kill by guess.
      record = { pid: parsed.pid!, gen: String(parsed.gen), cmd: Array.isArray(parsed.cmd) ? parsed.cmd.map(String) : null };
    }
  } catch { /* an unreadable record names nobody */ }
  if (record !== null && record.pid !== process.pid && pidAlive(record.pid)) {
    const { pid, gen, cmd } = record;
    if (cmd !== null && !isProgram(pid, cmd)) {
      // A pid that now belongs to another program is stale, not a second writer. With a torn
      // command line there is no identity to compare: the recorded live pid is enough to stop it.
      rmSync(p.child, { force: true });
      return true;
    }
    log(`a body from an earlier supervisor is still running (pid ${pid}, generation ${gen}); stopping it`);
    try {
      process.kill(pid, 'SIGTERM');
      if (!await goneWithin(pid, graceMs)) {
        log(`pid ${pid} did not stop within ${graceMs} ms; killing it`);
        process.kill(pid, 'SIGKILL');
        if (!await goneWithin(pid, 5_000)) {
          log(`pid ${pid} could not be killed; not starting another body beside it`);
          return false;
        }
      }
    } catch (err) {
      // ESRCH: it went away by itself in the meantime.
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
        log(`pid ${pid} could not be signalled (${reasonOf(err)}); not starting another body beside it`);
        return false;
      }
    }
  }
  rmSync(p.child, { force: true });
  return true;
}

export interface Options {
  root: string;
  agentCmd?: string[];
  /** What runs beside the gates, from the generation that asked. Default: its porter, when it has one. */
  porterCmd?: readonly string[];
  /** Judges a candidate. `stop` is aborted when the supervisor is told to stop; the run should then end at once. */
  gates?: (dir: string, from: string, to: string, stop?: AbortSignal) => GateResult | Promise<GateResult>;
  /** How long a generation has to journal `generation.ready` before it is killed. Default 60 s. */
  readyTimeoutMs?: number;
  /** How long a generation told to stop (SIGTERM) has before it is killed outright (SIGKILL). Default 5 s. */
  killGraceMs?: number;
  /** Wait before a restart: this times the crashes in a row (or the rejections in a row of the same commit) so far, at most RESTART_DELAY_CAP_MS. Default 1 s. */
  restartDelayMs?: number;
  /** Restarts after a crash one generation gets, whether or not it replied in between, before it is given up on. A long run gives them back; see `stableRunMs`. Default 10. */
  restartBudget?: number;
  /**
   * How long a generation promoted over another may, in each run until its first reply, show nothing: no reply
   * journaled, and nothing new in what its brain says it is doing with the model (the pulse). The promotion note
   * always owes a turn, so a healthy one replies; one that is alive but silent is killed and rolled back. It is no
   * term for the reply: a model that is still being read, however slowly, is not silence. Default 10 minutes.
   */
  probationMs?: number;
  /** A run that lasted at least this long before ending abnormally gives the generation its restart budget back. Default 1 hour. */
  stableRunMs?: number;
  /** Where the body's stderr is shown as it comes. Default: this process's stderr. */
  stderr?: (chunk: Uint8Array) => void;
  log?: (line: string) => void;
  /** How the record of a started body is written. Default: whole or not at all (immune/whole.ts). */
  record?: (path: string, text: string) => void;
}

const PORTER_CMD: readonly string[] = ['bun', 'body/porter.ts'];

/** Starts what answers the owner while no body runs, and gives what ends it. A courtesy: nothing of it can stop or delay a mutation. */
export function startPorter(cmd: readonly string[] | null, live: string, env: Record<string, string | undefined>, show: (chunk: Uint8Array) => void): (() => Promise<void>) | null {
  if (cmd === null || !existsSync(resolve(live, cmd.at(-1)!))) return null;
  try {
    const running = Bun.spawn([...cmd], { cwd: live, env: { ...env, TENERAL_PORTER_STEM: String(process.pid) }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    void (async () => { for await (const chunk of running.stderr) show(chunk); })().catch(() => {});
    // Outright: it holds nothing that must be put down, and the next body is not to wait for it.
    return async () => { running.kill('SIGKILL'); await running.exited; };
  } catch { return null; }
}

/** How much of a body's stderr is kept to explain a rollback. */
const STDERR_TAIL_BYTES = 4096;

/**
 * Passes a body's stderr on as it arrives and keeps the end of it. `tail` waits a moment for
 * what is still in the pipe after the body has exited, and no longer: something the body
 * started may hold the pipe open for good.
 */
function forwardStderr(stream: ReadableStream<Uint8Array>, show: (chunk: Uint8Array) => void, heard: () => void = () => {}): { tail: () => Promise<string> } {
  let kept = Buffer.alloc(0);
  const reader = stream.getReader();
  const drained = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      heard();
      try { show(value); } catch { /* showing it is a courtesy; keeping it is not */ }
      kept = Buffer.concat([kept, value]).subarray(-STDERR_TAIL_BYTES);
    }
  })().catch(() => {});
  return {
    tail: async () => {
      await Promise.race([drained, pause(500)]);
      void reader.cancel().catch(() => {});
      return kept.toString('utf8').trim();
    },
  };
}

/**
 * Run generations until the agent exits cleanly or the owner stops it ('stopped'), or nothing
 * can run ('halted'), or the generation was changed to one whose stem is not this one
 * ('relaunch'): the stem of a generation is the stem that runs it, so this supervisor ends
 * there and the launcher starts that generation's own (stem/launcher.ts).
 */
export async function supervise(opts: Options): Promise<'stopped' | 'halted' | 'relaunch'> {
  const p = paths(opts.root);
  const cmd = opts.agentCmd ?? [...BODY_CMD];
  // A command of a test's own is no body with chats.
  const porterCmd = opts.porterCmd ?? (opts.agentCmd === undefined ? PORTER_CMD : null);
  /** The environment of the body that ran last. */
  let envOf: Record<string, string | undefined> = {};
  const readyTimeoutMs = opts.readyTimeoutMs ?? 60_000;
  const killGraceMs = opts.killGraceMs ?? 5_000;
  const restartDelayMs = opts.restartDelayMs ?? 1_000;
  const restartBudget = opts.restartBudget ?? 10;
  const probationMs = opts.probationMs ?? 600_000;
  const stableRunMs = opts.stableRunMs ?? 3_600_000;
  const showStderr = opts.stderr ?? ((chunk: Uint8Array) => { process.stderr.write(chunk); });
  const log = opts.log ?? ((line: string) => console.error(`[teneral] ${line}`));
  const gates = opts.gates
    ?? ((dir: string, from: string, to: string, stop?: AbortSignal) => runGates(dir, from, to, DEFAULT_CHECKS, {
      signal: stop, killGraceMs, provider: process.env.TENERAL_PROVIDER,
      checkComputeMs: allowance(process.env.TENERAL_CHECK_MINUTES, 60_000),
      // What lies outside the body is held to the species, whose head the stem fetches itself before it judges.
      outside: { upstream: process.env.TENERAL_UPSTREAM, launcher: Number(process.env.TENERAL_LAUNCHER) || null, log },
      // With the journal, a candidate that changes the memory is held against the running generation, which sits the same exam of the same journal now.
      journal: p.journal,
    }));

  try {
    const holder = takeLock(p.lock);
    if (holder !== null) {
      log(`another supervisor is running this install (pid ${holder}, named in ${p.lock}); not starting`);
      return 'halted';
    }
  } catch (err) {
    log(`cannot take the lock ${p.lock}: ${reasonOf(err)}`);
    return 'halted';
  }

  let stopping = false;
  /** Stops the running generation, or the running gates, if there is one. */
  let terminate: (() => void) | null = null;
  /** Ends the wait before a restart, if one is in progress. */
  let wake: (() => void) | null = null;
  const onSignal = () => { stopping = true; terminate?.(); wake?.(); };
  // SIGHUP is what a closing terminal sends. Unhandled, it would cut the supervisor down and leave the body running.
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of signals) process.on(signal, onSignal);

  const pause = (ms: number) => new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); wake = null; resolve(); };
    const timer = setTimeout(done, ms);
    wake = done;
  });

  try {
    if (!await stopOrphan(p, killGraceMs, log)) return 'halted';
    let state: State;
    /** The current generation was promoted over another and has not replied yet. */
    let probation: boolean;
    try {
      state = init(opts.root);
      reconcileJournal(p, state, readEvents(p.journal));
      // Read again: the line above may have added the note of a promotion or rollback.
      const events = readEvents(p.journal);
      if (answerPendingMutation(p, state.current, events)) log('a mutation was asked for and never answered; told the agent to ask again');
      probation = onProbation(state, events);
    } catch (err) {
      log(`cannot start: ${reasonOf(err)}`);
      return 'halted';
    }
    const leftover = dropLeftoverGateTrees(p.root);
    if (leftover.length > 0) log(`removed gate checkouts left by an earlier run: ${leftover.join(', ')}`);
    // What a writer killed in the middle of a file left beside it (immune/whole.ts), where this install's files are written.
    const kits = join(p.auth, 'kits');
    let ofKits: string[] = [];
    try { ofKits = readdirSync(kits).map((name) => join(kits, name)); } catch { /* no kit has signed in */ }
    const aside = dropLeftAside([join(p.root, '.teneral'), p.owner, p.auth, kits, ...ofKits, join(p.root, '.teneral', 'offers'), p.inbox, p.soul]);
    if (aside.length > 0) log(`removed ${aside.length} unfinished ${aside.length === 1 ? 'file' : 'files'} a killed writer left`);
    const caches = organCache(p.root);
    const unfinished = dropLeftUnfinished([packagesCache(p.root), caches.archives, caches.trees, caches.sets]);
    if (unfinished.length > 0) log(`removed ${unfinished.length} unfinished ${unfinished.length === 1 ? 'install' : 'installs'} a killed start left in the caches`);
    // The cage is the owner's and stays as it is, whatever the generation's commit holds; the owner is only told.
    const cage = cageNotice(p.root, dirname(import.meta.dir));
    if (cage !== null) log(cage);
    const strays = strayModules(p.root);
    if (strays.names.length > 0) {
      log(`${join(p.root, 'node_modules')} holds packages the install's lock does not name: ${strays.names.join(', ')}${strays.more > 0 ? ` and ${strays.more} more` : ''}. `
        + 'Code that imports one passes the gates here and is broken in every other install: what the body takes belongs in body/package.json');
    }
    /** Crashes in a row with no reply in between. */
    let crashes = 0;
    /** Restarts of this generation after a crash, in total. */
    let restarts = 0;
    /** The commit last rejected, and how many times in a row it has been. */
    let rejected: { commit: string; times: number } | null = null;
    /** Gate runs in a row that could not be made, whatever the commit: they slow the next try and stop nothing. */
    let faults = 0;
    const delayAfter = (count: number) => Math.min(restartDelayMs * count, RESTART_DELAY_CAP_MS);
    // The owner may change the model, or where it comes from, while the agent runs: `.env` is looked at, and what
    // it newly says is put in this process's environment, which every body and every run of the gates is given.
    const configuration = watchConfiguration(p.root, process.env, log);
    /** Takes up a change made while no body was running: during the gates, or a wait. The next body starts with it. */
    const reconfigure = (gen: string): void => {
      const to = configuration.take();
      if (to === null) return;
      log(`the owner changed the model to ${describe(to)}; the agent starts with it`);
      try { noteProvider(p, gen, to); } catch { /* the note is a courtesy; the change is not */ }
    };

    /**
     * Whether the stem of `next` is another than the one of `gen`, which is the one running here:
     * whether anything outside the free paths differs between the two commits, other than the
     * project's page, documents and CI, which no stem runs.
     */
    const otherStem = (gen: string, next: string): boolean => {
      try {
        if (protectedDiff(p.root, gen, next).some((path) => !isInert(path))) return true;
        // The stem loads some of the agent's own files, which it changes on its own word. A commit
        // that changes one of those brings another stem all the same: this one
        // goes on with the modules it has loaded, and the next start would be the first time anything
        // ran the new ones. So it is handed over now, and the launcher holds it on trial.
        return stemDiff(p.root, gen, next).length > 0;
      } catch {
        // Not known: the launcher looks again, which costs a moment and can do no harm.
        return true;
      }
    };
    /**
     * Write-ahead: the state first, then the checkout, and only then (by the caller) the journal.
     * With `handover`, the checkout is left to the launcher: this stem may be running from it, and
     * its own files are not replaced under it.
     */
    const moveTo = (next: State, handover = false): boolean => {
      try {
        saveState(p, next);
        if (!handover) syncLive(p, next.current);
      } catch (err) {
        log(`cannot switch to generation ${next.current}: ${reasonOf(err)}`);
        return false;
      }
      state = next;
      crashes = 0;
      restarts = 0;
      rejected = null;
      probation = next.previous !== null;
      return true;
    };

    for (;;) {
      if (stopping) return 'stopped';
      try {
        // Whatever a kill, a stray process or the body itself left in live, this is what runs.
        syncLive(p, state.current);
      } catch (err) {
        log(`cannot check out generation ${state.current}: ${reasonOf(err)}`);
        return 'halted';
      }
      const gen = state.current;
      reconfigure(gen);
      // The organs this generation pins, from its own commit: after a rollback that is the older pin,
      // whose tree is still in the cache. A tree that is gone is unpacked again from its archive. When
      // that is gone too, nothing is started: a body without the organ it was gated with would only
      // crash, and going back a generation would give up a sound one for a file the owner can put back.
      let organs: string | null;
      // Unpacking an organ again takes seconds, and a stop is heard meanwhile.
      const preparing = new AbortController();
      terminate = () => preparing.abort();
      try {
        const provided = await provideOrgans(p.root, parsePins(pinsAt(p.root, gen)), { verify: false, signal: preparing.signal });
        if (provided.problem !== undefined && provided.interrupted) return 'stopped';
        if (provided.problem !== undefined) throw new Error(provided.problem);
        organs = provided.dir;
        // Its packages likewise: the tree it was gated with is in the cache, and one that is gone is
        // installed again from the lock, which needs the registry. The workspace gets the same link
        // unless the agent has an install of its own there.
        const packages = await providePackages(p.root, packagesAt(p.root, gen), {
          signal: preparing.signal,
          // An install prints nothing; whoever waits for this start (stem/launcher.ts) is told that it is at work.
          atWork: () => log(`still installing the packages of ${gen.slice(0, 12)}`),
        });
        if (packages.problem !== undefined && packages.interrupted) return 'stopped';
        if (packages.problem !== undefined) throw new Error(packages.problem);
        linkLive(p, packages.dir, log);
        linkPackages(p.candidate, packages.dir);
      } catch (err) {
        log(`cannot start generation ${gen}: ${reasonOf(err)}`);
        log('nothing was changed, and no generation was given up: it starts once that is mended');
        return 'halted';
      } finally {
        terminate = null;
      }
      if (stopping) return 'stopped';
      const mark = journalSize(p.journal);
      appendEvent(p.journal, gen, { type: 'generation.started', commit: gen });
      const since = () => readEventsFrom(p.journal, mark);
      const isReady = () => since().some((e) => e.type === 'generation.ready' && e.gen === gen);

      // The organs are this generation's or nobody's: never a directory the supervisor's own environment happened to name.
      // What the launcher told this stem about itself is the stem's to know, not something a body's tests should find set.
      const { TENERAL_ORGANS: _inherited, TENERAL_ROOT: _root, TENERAL_LAUNCHER: _launcher, ...inherited } = process.env;
      const running = Bun.spawn(cmd, {
        cwd: p.live,
        env: envOf = {
          ...inherited,
          ...bodyEnv({
            gen, journal: p.journal, workspace: p.candidate, id: identity(join(p.root, '.teneral')),
            inbox: p.inbox, peers: p.peers, soul: p.soul, owner: p.owner,
            provider: process.env.TENERAL_PROVIDER, auth: p.auth, organs: organs ?? undefined, pulse: p.pulse,
            // The kits every agent has, as this generation pins them: the body takes what it lacks of them (body/kit-tools.ts).
            primal: organsAt(p.root, gen, 'species/primal.json') ?? undefined,
          }),
        },
        // stderr is passed on as it comes and its end kept, to say why if this generation has to be given up on.
        stdin: 'inherit', stdout: 'inherit', stderr: 'pipe',
      });
      const startedAt = Date.now();
      // Whatever the body says before it is ready shows it at work: the time it has to be ready is counted from its last word.
      let heard = (): void => {};
      const said = forwardStderr(running.stderr, showStderr, () => heard());
      const record: ChildRecord = { pid: running.pid, gen, cmd };
      try {
        // Aside and renamed: a record cut short names nobody, and a later supervisor would start a second body beside this one.
        (opts.record ?? writeWhole)(p.child, JSON.stringify(record));
      } catch (err) {
        // Nothing would name this body to a supervisor that comes after this one: it does not run unrecorded.
        running.kill('SIGKILL');
        await running.exited;
        log(`cannot record the body of generation ${gen} in ${p.child}: ${reasonOf(err)}; it was stopped`);
        return 'halted';
      }
      const timers: { ready?: ReturnType<typeof setTimeout>; kill?: ReturnType<typeof setTimeout>; probation?: ReturnType<typeof setTimeout> } = {};
      // Ask first; a generation that does not go within the grace period is killed outright.
      const stop = () => {
        if (timers.kill !== undefined) return;
        running.kill('SIGTERM');
        timers.kill = setTimeout(() => running.kill('SIGKILL'), killGraceMs);
      };
      terminate = stop;
      /** This run was ended by the stem because the generation was not ready in time. */
      let late = false;
      // Not a limit on how long a start may take: a body that lays out a long journal again on a slow disk takes what
      // that takes, and says how far it is. The limit is on how long it may say nothing and not be ready.
      const waitForReady = (): void => {
        clearTimeout(timers.ready);
        timers.ready = setTimeout(() => {
          heard = () => {};
          // Nothing may throw out of a timer: a journal that cannot be read counts as not ready.
          let ready = false;
          try { ready = isReady(); } catch { /* not ready */ }
          if (ready) return;
          late = true;
          stop();
        }, readyTimeoutMs);
      };
      heard = waitForReady;
      waitForReady();
      /** This run was ended because the owner changed the model: the body is started again with it, and nothing is counted. */
      let reconfigured = false;
      const changed = (): void => {
        // Once told to stop, a body is not told again, and what `.env` says then is taken up before the next start.
        if (timers.kill !== undefined || stopping) return;
        const to = configuration.take();
        if (to === null) return;
        reconfigured = true;
        log(`the owner changed the model to ${describe(to)}; starting the agent again with it`);
        try { noteProvider(p, gen, to); } catch { /* the note is a courtesy; the change is not */ }
        stop();
      };
      // `.env` is looked at when it is written, not on a timer: the install's directory is watched, since a file
      // that is replaced whole is another file than the one a watch of it would hold.
      let settings: FSWatcher | undefined;
      try {
        settings = watch(p.root, (_how, name) => { if (name === null || name === '.env') changed(); });
        settings.on('error', (err) => log(`.env is no longer watched (${err.message}): a change of the model is taken up when the agent next starts`));
      } catch (err) {
        log(`.env cannot be watched (${err instanceof Error ? err.message : String(err)}): a change of the model is taken up when the agent next starts`);
      }
      // What was written between the last look and the watch beginning.
      changed();
      /** This run was ended because a newly promoted generation stayed silent. */
      let silent = false;
      if (probation) {
        // `from`: where the journal ended when this measure of time began.
        const pulseNow = (): string => { try { return readFileSync(p.pulse, 'utf8'); } catch { return ''; } };
        const measure = (from: number): void => {
          const pulse = pulseNow();
          timers.probation = setTimeout(() => {
            let replied = false;
            let waived = false;
            let next = from;
            try {
              next = journalSize(p.journal);
              replied = since().some((e) => e.type === 'assistant' && e.gen === gen);
              const all = replied ? [] : readEvents(p.journal);
              waived = !replied && (excused(gen, all, readEventsFrom(p.journal, from)) || unanswered(gen, all, Date.now(), probationMs));
            } catch { /* not replied */ }
            if (replied) return;
            // The owner stopped its turn, or its provider would not answer: that is neither a reply nor silence. The time starts again.
            if (waived) return measure(next);
            // Its brain is at something with the model that it was not at when this stretch began: that is not silence either.
            if (pulseNow() !== pulse) return measure(next);
            silent = true;
            stop();
          }, probationMs);
        };
        measure(mark);
      }
      const exited = await running.exited;
      // Ended by this stem for not being ready: what the body answered the signal with says nothing, and a
      // body that answers it with 0 was not stopped by its owner.
      const code = late && exited === 0 ? 1 : exited;
      const ranMs = Date.now() - startedAt;
      clearTimeout(timers.ready);
      clearTimeout(timers.kill);
      clearTimeout(timers.probation);
      settings?.close();
      terminate = null;
      rmSync(p.child, { force: true });
      const lastWords = await said.tail();
      if (stopping) return 'stopped';

      const events = since();
      const replied = events.some((e) => e.type === 'assistant');
      if (replied) crashes = 0;
      if (events.some((e) => e.type === 'assistant' && e.gen === gen)) probation = false;
      // A generation that ran for a long time and then fell over is not one that keeps failing.
      if (ranMs >= stableRunMs) restarts = 0;
      const ready = events.some((e) => e.type === 'generation.ready' && e.gen === gen);
      const standing = { hasPrevious: state.previous !== null, crashes };
      let decision = decide({ code, ready }, standing);
      const request = events.findLast(isMutationRequest);
      if (decision === 'gate' && !request) {
        // A mutation with no commit named is a crash like any other, so it is counted and cannot spin.
        log(`generation ${gen} exited with ${code} but named no commit; treating it as a crash`);
        decision = decide({ code: 1, ready }, standing);
      }
      // The budget is not reset by a reply: a generation that answers and then dies, over and over, is still broken.
      const spent = decision === 'restart' && restarts >= restartBudget;
      if (spent) decision = state.previous !== null ? 'rollback' : 'halt';
      // Alive, ready and silent: the stem ended this run itself, so the exit code says nothing.
      if (silent && state.previous !== null) decision = 'rollback';
      // Anything but the gates or a rollback leaves a request made in this run without an answer.
      if (decision !== 'gate' && decision !== 'rollback' && answerPendingMutation(p, gen, events)) {
        log(`generation ${gen} asked for a mutation and did not exit to have it judged; told it to ask again`);
      }

      // Ended by this stem for the owner's change, not by a fault of its own: started again at once, and not held
      // against the generation, whatever it exited with: a body that answers the stem's signal with 0 was not
      // stopped by its owner. One that asked for a mutation in the same moment is judged as it asked.
      if (reconfigured && !silent && decision !== 'gate') continue;
      if (decision === 'stop') return 'stopped';
      if (decision === 'halt') {
        const why = spent ? `kept crashing after ${restartBudget} restarts` : late ? `said nothing for ${readyTimeoutMs / 1000} s and was not ready` : `exited with ${code}`;
        log(`generation ${gen} ${why} and there is nothing to roll back to`);
        return 'halted';
      }
      if (decision === 'restart') {
        crashes += 1;
        restarts += 1;
        const delay = delayAfter(crashes);
        log(`generation ${gen} exited with ${code}; restarting in ${delay} ms (${crashes}/${CRASH_LIMIT})`);
        await pause(delay);
        continue;
      }
      if (decision === 'rollback') {
        const to = state.previous!;
        let reason = late ? `said nothing for ${readyTimeoutMs / 1000} s without being ready, and was stopped` : `exited with ${code} before it was ready`;
        if (silent) reason = `started, but for ${probationMs / 1000} s after being promoted it neither replied nor showed anything new of a request to its model, so it was stopped`;
        else if (spent) reason = `kept crashing after ${restartBudget} restarts`;
        else if (ready) reason = `crashed ${CRASH_LIMIT} times without a reply`;
        // What it last wrote to stderr is usually the actual cause.
        if (lastWords !== '') reason += `. Its stderr ended with:\n${lastWords}`;
        const handover = otherStem(gen, to);
        if (!moveTo({ current: to, previous: null }, handover)) return 'halted';
        appendEvent(p.journal, to, { type: 'generation.rolledback', commit: gen, to, reason });
        log(`rolled back ${gen} to ${to}: ${reason}`);
        if (handover) {
          log(`generation ${to} has a stem of its own, which is not this one; handing over to it`);
          return 'relaunch';
        }
        continue;
      }
      // decision === 'gate', and the request exists or the decision would have been replaced above.
      if (!request) throw new Error('unreachable: gate without a mutation request');
      let result: GateResult;
      let undone = 0;
      try { undone = rolledBack(request.commit, readEvents(p.journal)); } catch { /* not known: the gates judge it */ }
      if (request.commit === gen) {
        // Nothing to test and nothing to switch to; promoting it would only erase `previous`.
        result = { ok: false, gate: 'same', output: `${gen} is the generation already running; commit a change in the workspace before asking to mutate` };
      } else if (undone >= ROLLBACK_LIMIT) {
        // The gates passed it each time and it did not run each time: they would pass it again, and nothing counts that.
        result = {
          ok: false, gate: 'rolledback',
          output: `${request.commit} was promoted and rolled back ${undone} times: it passes the gates and then does not run. It is not tried again as it is. `
            + 'The reason of each rollback is in your journal (generation.rolledback); mend what it names, commit, and ask for the new commit',
        };
      } else {
        // The gates take minutes. A stop signal aborts them; the request then stays unanswered in the
        // journal, and the next start answers it as interrupted.
        const abort = new AbortController();
        terminate = () => abort.abort();
        // No body runs meanwhile: whoever writes to the agent is told so by the generation that asked (body/porter.ts).
        const porter = startPorter(porterCmd, p.live, envOf, showStderr);
        try {
          result = await gates(p.candidate, gen, request.commit, abort.signal);
        } finally {
          terminate = null;
          await porter?.();
        }
        if (stopping) return 'stopped';
      }
      if (!result.ok) {
        appendEvent(p.journal, gen, { type: 'mutation.rejected', commit: request.commit, gate: result.gate, output: result.output });
        // Asking is never a reason to roll back, and asking for something new each time is iterating: it
        // waits one unit and is never stopped. Asking for the same rejected commit again is slowed more
        // each time and, at the limit, left to the owner. A run that was only interrupted judged nothing.
        const last = rejected as { commit: string; times: number } | null;
        // Nor did one that could not be made at all: git failed, the registry or the species was away, the run itself threw.
        const times: number = result.gate === 'interrupted' || result.fault ? 0 : (last?.commit === request.commit ? last.times : 0) + 1;
        if (times > 0) rejected = { commit: request.commit, times };
        faults = result.fault ? faults + 1 : 0;
        if (times >= REJECTION_LIMIT) {
          log(`mutation to ${request.commit} rejected at gate ${result.gate}`);
          log(`the same commit keeps being requested and rejected (${request.commit}, ${times} times in a row); stopping`);
          return 'halted';
        }
        const delay = delayAfter(Math.max(times, faults, 1));
        log(`mutation to ${request.commit} rejected at gate ${result.gate}; restarting in ${delay} ms`);
        await pause(delay);
        continue;
      }
      const handover = otherStem(gen, request.commit);
      if (handover) {
        // A mutation outside the body: the new generation comes with a stem of its own, and this one judged it
        // but will not run it. The launcher holds that stem on trial, and goes back to `gen` by its own hand if
        // it does not bring the generation to ready. Written before the state, so a state that names the new
        // generation is never without it; one left by a kill before the state was saved names nothing current.
        try {
          writeWhole(p.trial, `${JSON.stringify({ generation: request.commit, previous: gen })}\n`, { durable: true });
        } catch (err) {
          log(`cannot record that the stem of ${request.commit} is on trial: ${reasonOf(err)}`);
          return 'halted';
        }
      }
      if (!moveTo({ current: request.commit, previous: gen }, handover)) return 'halted';
      appendEvent(p.journal, request.commit, { type: 'generation.promoted', commit: request.commit, previous: gen });
      log(`promoted ${request.commit}`);
      if (handover) {
        log(`generation ${request.commit} has a stem of its own; handing over to it`);
        return 'relaunch';
      }
    }
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
    dropLock(p.lock);
  }
}
