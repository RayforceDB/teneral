import { readsState } from '../brain/states-table';
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { endSession } from '../immune/run';
import { appendEvent, readEvents, type JournalEvent } from '../brain/journal';
import type { Stimulus } from './sensors';

/** A surviving process group created by one bash call. Notes are the durable registry. */
export const JOB_KIND = 'body.job.v1';

export interface JobMember {
  pid: number;
  /** Linux /proc starttime, kept as a string: PID alone is reusable. */
  started: string;
}

export interface JobRecord {
  name: string;
  gen: string;
  pgid: number;
  cwd: string;
  command: string;
  members: JobMember[];
  state: 'running' | 'stopped';
  reason?: string;
  /** Set once the agent was told that this job was stopped under it (`stoppedUnder`). */
  told?: boolean;
  /** Of a job started as one (`bash` with `background`): the file that holds everything it printed, and the file its exit status is written to as it ends. */
  log?: string;
  exit?: string;
}

export function jobName(value: string | undefined): string {
  const name = value?.trim() || `bash-${randomUUID().slice(0, 8)}`;
  if (!/^[a-z0-9][a-z0-9._-]{0,47}$/.test(name)) throw new Error('job name must be 1–48 characters: a-z, 0-9, dot, underscore or dash');
  return name;
}

function member(pid: number): (JobMember & { pgid: number; session: number; zombie: boolean }) | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    // After comm: state, ppid, pgrp … starttime is field 22, hence index 19 here.
    const fields = stat.slice(close + 1).trim().split(/\s+/);
    const pgid = Number(fields[2]);
    const started = fields[19];
    if (!Number.isSafeInteger(pgid) || pgid <= 0 || !started || !/^\d+$/.test(started)) return null;
    return { pid, started, pgid, session: Number(fields[3]), zombie: fields[0] === 'Z' };
  } catch {
    return null;
  }
}

/** All non-zombie processes of what `pgid` leads, a group and a session both (`endSession` in immune/run.ts), with identities that survive a restart. */
export function groupMembers(pgid: number): (JobMember & { pgid: number })[] {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return [];
  let names: string[];
  try { names = readdirSync('/proc'); } catch { return []; }
  const found: (JobMember & { pgid: number })[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const p = member(Number(name));
    if (p !== null && !p.zombie && (p.pgid === pgid || p.session === pgid)) found.push({ pid: p.pid, started: p.started, pgid: p.pgid });
  }
  return found.sort((a, b) => a.pid - b.pid);
}

function record(value: unknown): JobRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  const j = value as Partial<JobRecord>;
  if (typeof j.name !== 'string' || typeof j.gen !== 'string' || !Number.isSafeInteger(j.pgid) || (j.pgid ?? 0) <= 0
    || typeof j.cwd !== 'string' || typeof j.command !== 'string' || !Array.isArray(j.members)
    || (j.state !== 'running' && j.state !== 'stopped')) return null;
  const members = j.members.filter((m): m is JobMember => typeof m === 'object' && m !== null
    && Number.isSafeInteger((m as JobMember).pid) && (m as JobMember).pid > 0
    && typeof (m as JobMember).started === 'string' && /^\d+$/.test((m as JobMember).started));
  return { name: j.name, gen: j.gen, pgid: j.pgid!, cwd: j.cwd, command: j.command, members, state: j.state, ...(typeof j.reason === 'string' ? { reason: j.reason } : {}), ...(j.told === true ? { told: true } : {}), ...(typeof j.log === 'string' && typeof j.exit === 'string' ? { log: j.log, exit: j.exit } : {}) };
}

// How a job stands is the last said of its name (brain/states-table.ts): the database is asked which are running.
readsState(JOB_KIND, 'job', (e) => { const j = record(e.data); return j === null ? null : { key: j.name, state: j.state, gen: j.gen }; });

export function jobHistory(events: JournalEvent[]): Map<string, JobRecord> {
  const jobs = new Map<string, JobRecord>();
  for (const e of events) {
    if (e.type !== 'note' || e.kind !== JOB_KIND) continue;
    const j = record(e.data);
    if (j !== null) jobs.set(j.name, j);
  }
  return jobs;
}

/** Register only survivors. The command's own bash is normally gone by now. */
export function trackBackground(journal: string, gen: string, name: string, pgid: number, cwd: string, command: string, kept?: { log: string; exit: string }): JobRecord | null {
  const members = groupMembers(pgid).map(({ pid, started }): JobMember => ({ pid, started }));
  if (members.length === 0) return null;
  const job: JobRecord = { name, gen, pgid, cwd, command: command.slice(0, 500), members, state: 'running', ...(kept ?? {}) };
  appendEvent(journal, gen, { type: 'note', kind: JOB_KIND, data: job });
  return job;
}

function sameMember(a: JobMember, b: JobMember): boolean {
  return a.pid === b.pid && a.started === b.started;
}

/**
 * How a job stands. `gone` also when its group's number is now another's: a group is named by the
 * process that leads it, a number is not given out again while any process is left in the group it
 * named, and a job is recorded after its own bash, which led it, has ended. So a leader that is
 * there now and was not recorded was born after the last of the job had gone. Without this such a
 * job was `unverified` for good: never told as ended, never closed, and looked at every two seconds.
 * What stays `unverified` is a group with processes in it, none of them recorded and none its leader:
 * what the job started later, perhaps, which nothing here can prove. What is left in another group of the same session
 * and was not recorded proves as little, and does not keep the job from being told as ended: a server left there would
 * keep it for good. It is not killed on a guess either; the measure of what is left running finds it (body/leftovers.ts).
 */
export function jobStatus(job: JobRecord): 'running' | 'stopped' | 'gone' | 'unverified' {
  if (job.state === 'stopped') return 'stopped';
  const members = groupMembers(job.pgid);
  if (members.length === 0) return 'gone';
  if (job.members.some((old) => members.some((p) => sameMember(old, p)))) return 'running';
  const group = members.filter((p) => p.pgid === job.pgid);
  return group.length === 0 || group.some((p) => p.pid === job.pgid) ? 'gone' : 'unverified';
}

/** Why a job was closed that had ended by itself before a body that was ending, or a new one, came to stop it: its ending was told to nobody. */
const ENDED_UNSEEN = 'ended-unseen';

function stop(journal: string, gen: string, job: JobRecord, reason: string): string {
  if (job.state === 'stopped') return 'stopped';
  const status = jobStatus(job);
  if (status === 'running') {
    endSession(job.pgid);
  } else if (status === 'unverified') {
    // Never signal a reused or otherwise unproven group. Keep the record open for inspection.
    return 'unverified';
  }
  // Found ended by whoever came to stop it: nobody stopped it. When the agent asked, it hears so in the answer; when its
  // body was ending or beginning, nobody hears, and it is told as an ending at the next start (`stoppedUnder`).
  appendEvent(journal, gen, { type: 'note', kind: JOB_KIND, data: { ...job, state: 'stopped', reason: status !== 'gone' ? reason : reason === 'requested' ? 'gone' : ENDED_UNSEEN } });
  return status === 'gone' ? 'gone' : 'stopped';
}

/** Stops the job of that name. `notes` are the notes of jobs, asked of the past by whoever calls. */
export function stopJob(journal: string, gen: string, name: string, notes: JournalEvent[]): string {
  const job = jobHistory(notes).get(name);
  if (job === undefined) throw new Error(`unknown background job: ${name}`);
  return stop(journal, gen, job, 'requested');
}

function exitCode(path: string): string | undefined {
  try {
    const code = readFileSync(path, 'utf8').trim();
    if (/^\d+$/.test(code)) return code;
  } catch { /* missing or unreadable */ }
  return undefined;
}

export function listJobs(events: JournalEvent[], name?: string): string {
  const jobs = jobHistory(events);
  if (name) {
    const j = jobs.get(name);
    if (!j) return 'unknown background job';
    const status = jobStatus(j);
    // Collection records that a wake was built, not that it reached the agent.
    let detail: string = status;
    if (j.exit && (status === 'gone' || (status === 'stopped' && ['ended', ENDED_UNSEEN, 'gone'].includes(j.reason ?? '')))) {
      const phase = status === 'gone' ? 'awaiting collection' : j.reason === 'gone' ? 'found ended at stop'
        : j.reason === ENDED_UNSEEN && !j.told ? 'found ended during shutdown or restart' : 'collected';
      detail = 'ended; ' + phase + '; exit status ' + (exitCode(j.exit) ?? 'unknown; verify before retrying') + '; recorded log path ' + j.log;
    }
    return `${j.name}: ${detail}; generation ${j.gen}; pgid ${j.pgid}; ${j.command}`;
  }
  if (!jobs.size) return 'No background jobs recorded.';
  const lines: string[] = [];
  for (const j of jobs.values()) {
    if (j.state === 'running') lines.push(j.name + ': ' + jobStatus(j));
  }
  const stopped = jobs.size - lines.length;
  if (stopped) lines.push(stopped + ' stopped; list with name for details.');
  return lines.join('\n');
}

/** Called before a new generation starts any work. Same-generation restarts retain manageable jobs. */
export function stopPreviousJobs(journal: string, gen: string, notes: JournalEvent[]): string[] {
  const stopped: string[] = [];
  for (const job of jobHistory(notes).values()) {
    if (job.gen === gen || job.state !== 'running') continue;
    const result = stop(journal, gen, job, 'generation-exit');
    if (result === 'stopped') stopped.push(job.name);
  }
  return stopped;
}

/**
 * Normal process exits do not get a later generation to clean up after them.
 *
 * The journal is read, and nothing is asked of the body's past: this runs as the process ends, when
 * the database's server has been stopped already (it is stopped by the first thing registered for
 * the exit). Asked then, the past would answer from the journal all the same, and would say that
 * the database had failed: a trouble noted at every mutation that was no trouble.
 */
export function stopCurrentJobs(journal: string, gen: string): void {
  for (const job of jobHistory(readEvents(journal)).values()) {
    if (job.gen === gen && job.state === 'running') stop(journal, gen, job, 'process-exit');
  }
}

/** How much of the end of a job's output the agent is told. */
const TAIL_BYTES = 2_500;

/** How a job started as one went, from the two files it leaves: null for a job that keeps none. */
export function resultOf(job: Pick<JobRecord, 'log' | 'exit'>): { status: string; tail: string } | null {
  if (job.log === undefined || job.exit === undefined) return null;
  let status = 'It left no exit status: it was killed or cut off before it could end by itself, so nothing it was to produce can be relied on.';
  const code = exitCode(job.exit);
  if (code !== undefined) status = code === '0' ? 'It exited with status 0.' : `It failed: it exited with status ${code}.`;
  let tail = '';
  try {
    const fd = openSync(job.log, 'r');
    try {
      const size = fstatSync(fd).size, from = Math.max(0, size - TAIL_BYTES);
      const buf = Buffer.alloc(size - from);
      readSync(fd, buf, 0, buf.length, from);
      tail = buf.toString('utf8').replace(/^[^\n]*\n/, from > 0 ? '' : '$&').trimEnd();
      if (from > 0) tail = `[…]\n${tail}`;
    } finally { closeSync(fd); }
  } catch { /* it printed to nowhere that is left */ }
  return { status, tail };
}

type Ending = Pick<JobRecord, 'name' | 'command' | 'log' | 'exit'>;

/**
 * What the agent is told when jobs it left running have ended, all of them in one message. It comes by the same source as the other
 * wakes for the agent's own work. Only how they are shown is shared among them, never how one of them went: each keeps its own
 * command, status and file, and where the end of what one printed is the same as an earlier one's in this message, that is said
 * and it is not printed again.
 */
export function endedBatch(jobs: readonly Ending[]): string {
  if (jobs.length === 0) return '';
  const tails = new Map<string, string>();
  let told = 0;
  const rows = jobs.map((job) => {
    const result = resultOf(job);
    if (result === null) return `The background job ${job.name} that you left running has ended. It ran: ${job.command}\nNothing told you how it went: look once at what it left (its exit status, its log), then go on with what waited for it and record the state with work. If you told someone it was running, or that you would say how it went, tell them now, in the place where you said it. If you already have its result and have said it, there is nothing to do.`;
    told += 1;
    const first = result.tail === '' ? undefined : tails.get(result.tail);
    if (first === undefined && result.tail.length >= 100) tails.set(result.tail, job.name);
    const printed = result.tail === '' ? ' It printed nothing.' : first !== undefined ? `\nThe end of what it printed is the same as that of ${first}, above.` : `\nThe end of what it printed:\n${result.tail}`;
    return `The background job ${job.name} has ended. It ran: ${job.command}\n${result.status}${printed}\nAll it printed is in ${job.log}.`;
  });
  // A job started as one says how it went, and the turn that was spent on going to look is not needed: of the wakes
  // an agent had in a day, the endings of its jobs were a fifth of everything it read, each a turn of four or five
  // requests to find an exit status. Said once for all that ended together, in the words it is said in of one.
  const then = told === 0 ? ''
    : told === 1 ? 'This is its result: go on with what waited for it and record the state with work, and read the file only if the end of it does not tell you what you need. If you told someone it was running, or that you would say how it went, tell them now, in the place where you said it.'
    : 'These are their results: go on with what waited for each and record the state with work, and read a file only if the end of it does not tell you what you need. If you told someone one of them was running, or that you would say how it went, tell them now, in the place where you said it.';
  return jobs.length === 1 ? `${rows[0]}${then === '' ? '' : ` ${then}`}` : `${rows.join('\n\n')}${then === '' ? '' : `\n\n${then}`}`;
}

/** What the agent is told when one job it left running has ended. */
export function endedText(job: Ending): string {
  return endedBatch([job]);
}

/**
 * A job of this generation that the agent left running and that has ended, as what the agent is
 * told of it; null when none has. Without this an agent that says "the tests are running" and
 * ends its turn hears nothing of them until a time it set itself, or the clock's next tick. The
 * record is closed in the journal before the agent is told, so a job is told once. All that have
 * ended are told together. It is the heart that asks (heart/coordinator.ts).
 */
export function endedJob(journal: string, gen: string, events: JournalEvent[]): Stimulus | null {
  // All that have ended, in one message: each told by itself was a turn of its own (body/gather.ts).
  const told: Ending[] = [];
  for (const job of jobHistory(events).values()) {
    if (job.gen !== gen || job.state !== 'running' || jobStatus(job) !== 'gone') continue;
    appendEvent(journal, gen, { type: 'note', kind: JOB_KIND, data: { ...job, state: 'stopped', reason: 'ended' } });
    told.push(job);
  }
  return told.length === 0 ? null : { source: 'work', text: endedBatch(told) };
}

/** Of this generation's jobs that have ended and are not yet told: when the earliest of them was started; undefined when there is none. */
export function jobsSince(events: JournalEvent[], gen: string): number | undefined {
  const started = new Map<string, number>();
  for (const e of events) {
    if (e.type !== 'note' || e.kind !== JOB_KIND) continue;
    const j = record(e.data);
    if (j === null) continue;
    if (j.gen === gen && j.state === 'running' && jobStatus(j) === 'gone') started.set(j.name, Date.parse(e.ts)); else started.delete(j.name);
  }
  return started.size === 0 ? undefined : Math.min(...started.values());
}

/** Of this generation's jobs that are recorded as running, how many have ended and how many still run: nothing is closed or told. */
export function jobsNow(events: JournalEvent[], gen: string): { ended: number; running: number } {
  let ended = 0, running = 0;
  for (const job of jobHistory(events).values()) {
    if (job.gen !== gen || job.state !== 'running') continue;
    if (jobStatus(job) === 'gone') ended += 1; else running += 1;
  }
  return { ended, running };
}

/** How long after it was stopped a job is still worth telling of: an older one the agent has long since passed. */
const STOPPED_TOLD_MS = 24 * 60 * 60_000;

/**
 * Jobs that were stopped under the agent and of which it was never told: those its own process
 * killed as it ended, and those a new generation killed before it worked. A job that ends by
 * itself is told by `endedJob`; one that is killed is closed in the journal at once, so `endedJob`
 * never sees it, and nothing said a word. An agent that had written "when the job ends, verify
 * it" then waited for an ending that had already happened, with nothing set to look again: after
 * an installation that stopped half way the same generation started again, two
 * full checks were dead, and the commitments that waited for them stood for twelve hours.
 */
export function stoppedUnder(events: JournalEvent[], now = Date.now()): JobRecord[] {
  const last = new Map<string, { job: JobRecord; at: number }>();
  for (const e of events) {
    if (e.type !== 'note' || e.kind !== JOB_KIND) continue;
    const j = record(e.data);
    if (j !== null) last.set(j.name, { job: j, at: Date.parse(e.ts) });
  }
  return [...last.values()]
    .filter(({ job, at }) => job.state === 'stopped' && !job.told && (job.reason === 'process-exit' || job.reason === 'generation-exit' || job.reason === ENDED_UNSEEN) && now - at < STOPPED_TOLD_MS)
    .map(({ job }) => job);
}

/** What the agent is told of them, once: each is marked as told in the journal first, as `endedJob` closes a record before it tells. */
export function tellStopped(journal: string, gen: string, jobs: JobRecord[]): Stimulus | null {
  if (jobs.length === 0) return null;
  for (const job of jobs) appendEvent(journal, gen, { type: 'note', kind: JOB_KIND, data: { ...job, told: true } });
  // One that had ended by itself is told as any ending is, with how it went; only the others were cut short.
  const ended = endedBatch(jobs.filter((j) => j.reason === ENDED_UNSEEN));
  jobs = jobs.filter((j) => j.reason !== ENDED_UNSEEN);
  if (jobs.length === 0) return { source: 'work', text: ended };
  const rows = jobs.map((j) => `${j.name}: ${j.command}`).join('\n');
  return {
    source: 'work',
    text: `${ended.length === 0 ? '' : `${ended}\n\n`}${jobs.length === 1 ? 'A background job you left running was' : `${jobs.length} background jobs you left running were`} stopped when your body was started again, before ${jobs.length === 1 ? 'it' : 'they'} had ended:\n${rows}\n`
      + 'Nothing they were to produce can be relied on, and no word of their ending will come. For each, look at what waits for it among your commitments: start it again if its result is still needed, and record with `work` what now holds, so that nothing is left waiting for an ending that has already happened.',
  };
}
