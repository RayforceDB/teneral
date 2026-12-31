import type { JournalEvent } from '../../brain/journal';
import { expect, test } from 'bun:test';
import { openCommunity } from '../../body/community';
import { writeFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOOLS } from '../../body/tools';
import { JOB_KIND, endedBatch, endedJob, jobHistory, jobStatus, jobsNow, jobsSince, stopCurrentJobs, stopPreviousJobs, stoppedUnder, tellStopped } from '../../body/jobs';
import { readEvents } from '../../brain/journal';
import { journalPast } from '../../brain/past';

/** Whether the journal records a job of this generation as left running. */
const jobsLeftRunning = (events: JournalEvent[], gen: string): boolean => [...jobHistory(events).values()].some((job) => job.gen === gen && job.state === 'running');

function tool(name: string) {
  const found = TOOLS.find((t) => t.spec.name === name);
  if (!found) throw new Error(`no ${name}`);
  return found;
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-jobs-'));
  return { dir, ctx: { workspace: dir, journal: join(dir, 'journal.jsonl'), past: journalPast(join(dir, 'journal.jsonl')), gen: 'g1', mutationCommit: null, community: openCommunity(null, []), toolNames: ['bash'], id: 'mica', inbox: join(dir, 'inbox'), peers: join(dir, 'peers.json'), soul: dir } };
}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    if (!alive(pid)) return true;
    await Bun.sleep(10);
  }
  return false;
}

test('a surviving bash group is named, listed and stopped by identity after restart', async () => {
  const { dir, ctx } = setup();
  const marker = `job-${Date.now()}-${Math.random()}`;
  const out = await tool('bash').run({ name: 'fixture', command: `echo ${marker}; sleep 300 >/dev/null 2>&1 & echo $! > pid` }, ctx);
  expect(out).toContain('background job fixture');
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
  const listed = await tool('jobs').run({ action: 'list' }, { ...ctx, gen: 'g2' });
  expect(listed).toContain('fixture: running');
  expect(await tool('jobs').run({ action: 'stop', name: 'fixture' }, { ...ctx, gen: 'g2' })).toBe('fixture: stopped');
  expect(await gone(pid)).toBe(true);
  expect(jobHistory(readEvents(ctx.journal)).get('fixture')?.state).toBe('stopped');
});

test('a previous generation group is stopped before the next generation works', async () => {
  const { ctx } = setup();
  await tool('bash').run({ name: 'old-generation', command: 'sleep 300 >/dev/null 2>&1 & echo $! > pid' }, ctx);
  const pid = Number(readFileSync(join(ctx.workspace, 'pid'), 'utf8'));
  expect(stopPreviousJobs(ctx.journal, 'g2', readEvents(ctx.journal))).toEqual(['old-generation']);
  expect(await gone(pid)).toBe(true);
  expect(jobHistory(readEvents(ctx.journal)).get('old-generation')?.reason).toBe('generation-exit');
});

test('same-generation restart lists rather than silently killing its jobs', async () => {
  const { ctx } = setup();
  try {
    await tool('bash').run({ name: 'same-generation', command: 'sleep 300 >/dev/null 2>&1 & echo $! > pid' }, ctx);
    const pid = Number(readFileSync(join(ctx.workspace, 'pid'), 'utf8'));
    expect(stopPreviousJobs(ctx.journal, ctx.gen, readEvents(ctx.journal))).toEqual([]);
    expect(alive(pid)).toBe(true);
    expect(await tool('jobs').run({ action: 'list' }, ctx)).toContain('same-generation: running');
    await tool('jobs').run({ action: 'stop', name: 'same-generation' }, ctx);
  } finally {
    await tool('jobs').run({ action: 'stop', name: 'same-generation' }, ctx).catch(() => {});
  }
});

test('an active name cannot be overwritten and a missing name cannot stop anything', async () => {
  const { ctx } = setup();
  try {
    await tool('bash').run({ name: 'unique', command: 'sleep 300 >/dev/null 2>&1 &' }, ctx);
    await expect(tool('bash').run({ name: 'unique', command: 'touch should-not-exist' }, ctx)).rejects.toThrow(/already running/);
    expect(existsSync(join(ctx.workspace, 'should-not-exist'))).toBe(false);
    await expect(tool('jobs').run({ action: 'stop', name: 'absent' }, ctx)).rejects.toThrow(/unknown background job/);
  } finally {
    await tool('jobs').run({ action: 'stop', name: 'unique' }, ctx);
  }
});

test('a group number that is now another group\'s is a job that has ended: it is closed and told, and the other group is never killed', async () => {
  const { ctx } = setup();
  const bash = Bun.spawn(['bash', '-c', 'sleep 300'], { detached: true, stdout: 'ignore', stderr: 'ignore' });
  const other = Bun.spawn(['bash', '-c', `kill -STOP ${bash.pid}; kill -CONT ${bash.pid}; sleep 300`], { detached: true, stdout: 'ignore', stderr: 'ignore' });
  try {
    // Construct a stale registry through a real job-shaped note rather than trusting a bare PID.
    const { appendEvent } = await import('../../brain/journal');
    const members = (await import('../../body/jobs')).groupMembers(bash.pid);
    expect(members.length).toBeGreaterThan(0);
    // The group `other` leads was never this job's: none of the recorded processes is in it, and its leader is there.
    appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: 'body.job.v1', data: {
      name: 'stale', gen: ctx.gen, pgid: other.pid, cwd: ctx.workspace, command: 'unrelated', members, state: 'running',
    } });
    expect(await tool('jobs').run({ action: 'list' }, ctx)).toContain('stale: gone');
    // Told as ended, once, which closes the record: nobody looks at it every two seconds for the rest of the generation.
    expect(endedJob(ctx.journal, ctx.gen, readEvents(ctx.journal))?.text).toContain('stale');
    expect(jobsLeftRunning(readEvents(ctx.journal), ctx.gen)).toBe(false);
    expect(endedJob(ctx.journal, ctx.gen, readEvents(ctx.journal))).toBeNull();
    await expect(tool('jobs').run({ action: 'stop', name: 'stale' }, ctx)).resolves.toBe('stale: stopped');
    expect(alive(other.pid)).toBe(true);
  } finally {
    try { process.kill(-bash.pid, 'SIGKILL'); } catch {}
    try { process.kill(-other.pid, 'SIGKILL'); } catch {}
  }
});

test('a group that still holds processes, none of them recorded and none its leader, is not killed and not called ended', async () => {
  const { ctx } = setup();
  const marker = `300.${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  // The leader ends and leaves one of its own in the group: what a job that started something later looks like.
  const bash = Bun.spawn(['bash', '-c', `sleep ${marker} & disown; exit 0`], { detached: true, stdout: 'ignore', stderr: 'ignore' });
  await bash.exited;
  try {
    const { appendEvent } = await import('../../brain/journal');
    appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: 'body.job.v1', data: {
      name: 'later', gen: ctx.gen, pgid: bash.pid, cwd: ctx.workspace, command: 'x', members: [{ pid: bash.pid, started: '1' }], state: 'running',
    } });
    expect(await tool('jobs').run({ action: 'list' }, ctx)).toContain('later: unverified');
    await expect(tool('jobs').run({ action: 'stop', name: 'later' }, ctx)).resolves.toBe('later: unverified');
    expect(endedJob(ctx.journal, ctx.gen, readEvents(ctx.journal))).toBeNull();
    expect(Bun.spawnSync(['pgrep', '-f', `sleep ${marker}`]).stdout.toString().trim()).not.toBe('');
  } finally {
    Bun.spawnSync(['pkill', '-f', `sleep ${marker}`]);
  }
});

test('what a job starts later in a group of its own does not keep the job from being told as ended, and is not killed on a guess', async () => {
  const { ctx } = setup();
  const said = String(await tool('bash').run({ command: 'sleep .2; set -m; sleep 300 & echo "late $!"', background: true, name: 'late' }, ctx));
  expect(said).toContain('Started the job late');
  const job = () => jobHistory(readEvents(ctx.journal)).get('late')!;
  let late = 0;
  try {
    for (let i = 0; i < 200 && jobStatus(job()) !== 'gone'; i++) await Bun.sleep(25);
    late = Number(/late (\d+)/.exec(readFileSync(job().log!, 'utf8'))![1]);
    expect(jobStatus(job())).toBe('gone');
    expect(endedJob(ctx.journal, ctx.gen, readEvents(ctx.journal))?.text).toContain('It exited with status 0.');
    expect(alive(late)).toBe(true);
  } finally { if (late > 0) try { process.kill(late, 'SIGKILL'); } catch {} }
});

test('what a command left in a group of its own is recorded with the job, and stopped with it', async () => {
  const { ctx } = setup();
  const said = String(await tool('bash').run({ command: 'set -m; sleep 300 >/dev/null 2>&1 & echo "left $!"', name: 'apart' }, ctx));
  const left = Number(/left (\d+)/.exec(said)![1]);
  try {
    expect(said).toContain('the background job apart');
    expect(jobStatus(jobHistory(readEvents(ctx.journal)).get('apart')!)).toBe('running');
    await expect(tool('jobs').run({ action: 'stop', name: 'apart' }, ctx)).resolves.toBe('apart: stopped');
    for (let i = 0; i < 100 && alive(left); i++) await Bun.sleep(20);
    expect(alive(left)).toBe(false);
  } finally { try { process.kill(left, 'SIGKILL'); } catch {} }
});

test('a job left running is told once when it has ended, and its record is closed first', async () => {
  const { ctx } = setup();
  const out = await tool('bash').run({ name: 'suite', command: 'sleep 0.3 >/dev/null 2>&1 &' }, ctx);
  expect(out).toContain('the background job suite.');
  expect(out).toContain('You are woken when it ends');
  const ask = () => endedJob(ctx.journal, 'g1', readEvents(ctx.journal));
  // Still running: nothing to tell, and someone has to look again.
  expect(ask()).toBeNull();
  expect(jobsLeftRunning(readEvents(ctx.journal), 'g1')).toBe(true);
  await Bun.sleep(600);
  const told = ask();
  expect(told?.source).toBe('work');
  expect(told?.text).toStartWith('The background job suite that you left running has ended. It ran: sleep 0.3');
  expect(told?.text).toContain('in the place where you said it');
  expect(jobHistory(readEvents(ctx.journal)).get('suite')).toMatchObject({ state: 'stopped', reason: 'ended' });
  expect(ask()).toBeNull();
  expect(jobsLeftRunning(readEvents(ctx.journal), 'g1')).toBe(false);
});

test('jobs that have ended are told together, in one message, and each once', async () => {
  const { dir, ctx } = setup();
  // Hold both processes until observed, even when starting the second is slow.
  const command = '(for ((i=0;i<500;i++)); do [[ -f release ]] && break; sleep 0.02; done) >/dev/null 2>&1 &';
  try {
    await tool('bash').run({ name: 'first', command }, ctx);
    await Bun.sleep(300); // Simulate slow startup of the second job.
    await tool('bash').run({ name: 'second', command }, ctx);
    expect(jobsNow(readEvents(ctx.journal), 'g1')).toEqual({ ended: 0, running: 2 });
  } finally {
    writeFileSync(join(dir, 'release'), '');
  }
  const deadline = performance.now() + 3000;
  while (jobsNow(readEvents(ctx.journal), 'g1').ended !== 2 && performance.now() < deadline) await Bun.sleep(20);
  const events = readEvents(ctx.journal);
  expect(jobsNow(events, 'g1')).toEqual({ ended: 2, running: 0 });
  const first = events.find(e => e.type === 'note' && e.kind === JOB_KIND);
  expect(jobsSince(events, 'g1')).toBe(Date.parse(first!.ts));
  expect(jobsSince(readEvents(ctx.journal), 'g2')).toBeUndefined();
  const told = endedJob(ctx.journal, 'g1', readEvents(ctx.journal));
  expect(told?.text).toContain('The background job first');
  expect(jobsSince(readEvents(ctx.journal), 'g1')).toBeUndefined();
  expect(told?.text).toContain('The background job second');
  expect(endedJob(ctx.journal, 'g1', readEvents(ctx.journal))).toBeNull();
  expect(jobsNow(readEvents(ctx.journal), 'g1')).toEqual({ ended: 0, running: 0 });
});

test('a job of another generation, one still running and one the agent stopped are not told', async () => {
  const { dir, ctx } = setup();
  await tool('bash').run({ name: 'old', command: 'sleep 0.2 >/dev/null 2>&1 &' }, { ...ctx, gen: 'g0' });
  await tool('bash').run({ name: 'long', command: 'sleep 300 >/dev/null 2>&1 & echo $! > pid' }, ctx);
  await tool('bash').run({ name: 'halted', command: 'sleep 300 >/dev/null 2>&1 &' }, ctx);
  await tool('jobs').run({ action: 'stop', name: 'halted' }, ctx);
  try {
    await Bun.sleep(500);
    expect(endedJob(ctx.journal, 'g1', readEvents(ctx.journal))).toBeNull();
    expect(jobsLeftRunning(readEvents(ctx.journal), 'g1')).toBe(true);
  } finally {
    await tool('jobs').run({ action: 'stop', name: 'long' }, ctx);
    expect(await gone(Number(readFileSync(join(dir, 'pid'), 'utf8')))).toBe(true);
  }
});

test('as the process ends its jobs are stopped from the journal: nothing is asked of a past whose database is gone by then', async () => {
  const { dir, ctx } = setup();
  await tool('bash').run({ name: 'left', command: 'sleep 300 >/dev/null 2>&1 & echo $! > pid' }, ctx);
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
  // At the exit the past is not asked: the database was stopped first, and the journal is read.
  stopCurrentJobs(ctx.journal, ctx.gen);
  expect(await gone(pid)).toBe(true);
  expect(jobHistory(readEvents(ctx.journal)).get('left')?.state).toBe('stopped');
});

test('a job killed as the process ended is told once at the next start, and one the agent stopped itself is not', async () => {
  const { ctx } = setup();
  await tool('bash').run({ name: 'suite', command: 'sleep 300 >/dev/null 2>&1 &' }, ctx);
  await tool('bash').run({ name: 'halted', command: 'sleep 300 >/dev/null 2>&1 &' }, ctx);
  await tool('jobs').run({ action: 'stop', name: 'halted' }, ctx);
  // The process ends without having been told to: what it left running is killed and closed, and endedJob has nothing to say of it.
  stopCurrentJobs(ctx.journal, ctx.gen);
  expect(jobHistory(readEvents(ctx.journal)).get('suite')).toMatchObject({ state: 'stopped', reason: 'process-exit' });
  expect(endedJob(ctx.journal, ctx.gen, readEvents(ctx.journal))).toBeNull();
  // The next start tells it, once, and only of the one that was stopped under the agent.
  const under = stoppedUnder(readEvents(ctx.journal));
  expect(under.map((j) => j.name)).toEqual(['suite']);
  const told = tellStopped(ctx.journal, ctx.gen, under);
  expect(told?.source).toBe('work');
  expect(told?.text).toContain('suite: sleep 300');
  expect(told?.text).toContain('no word of their ending will come');
  expect(stoppedUnder(readEvents(ctx.journal))).toEqual([]);
  expect(tellStopped(ctx.journal, ctx.gen, [])).toBeNull();
  // One stopped more than a day ago is passed over: the agent has long since gone on.
  expect(stoppedUnder(readEvents(ctx.journal).map((e) => (e.type === 'note' && (e.data as { told?: boolean }).told ? { ...e, data: { ...(e.data as object), told: false } } : e)), Date.now() + 25 * 60 * 60_000)).toEqual([]);
});

test('a command started as a job returns at once, and its ending tells the agent how it went with the end of what it printed', async () => {
  const { ctx } = setup();
  const started = await tool('bash').run({ name: 'suite', background: true, command: 'echo first; sleep 0.3; echo "12 pass"; exit 3' }, ctx);
  expect(started).toStartWith('Started the job suite. You are woken when it ends, with its exit status');
  const job = jobHistory(readEvents(ctx.journal)).get('suite')!;
  expect(job).toMatchObject({ state: 'running' });
  expect(job.log).toEndWith('output.log');
  expect(endedJob(ctx.journal, ctx.gen, readEvents(ctx.journal))).toBeNull();
  await Bun.sleep(900);
  const told = endedJob(ctx.journal, ctx.gen, readEvents(ctx.journal))!;
  expect(told.source).toBe('work');
  expect(told.text).toStartWith('The background job suite has ended. It ran: echo first');
  expect(told.text).toContain('It failed: it exited with status 3.');
  expect(told.text).toContain('first\n12 pass');
  expect(told.text).toContain(`All it printed is in ${job.log}`);
  expect(told.text).not.toContain('Nothing told you how it went');
  expect(endedJob(ctx.journal, ctx.gen, readEvents(ctx.journal))).toBeNull();

  // One that passes says so; one that was killed left no status, and is not taken for a pass.
  await tool('bash').run({ name: 'green', background: true, command: 'true' }, ctx);
  await tool('bash').run({ name: 'long', background: true, command: 'echo begun; sleep 300' }, ctx);
  await Bun.sleep(400);
  await tool('jobs').run({ action: 'stop', name: 'long' }, ctx);
  const again = jobHistory(readEvents(ctx.journal));
  const green = again.get('green');
  // It may have ended before it was recorded: then the call itself answered with its status.
  if (green !== undefined) expect(endedJob(ctx.journal, ctx.gen, readEvents(ctx.journal))?.text ?? 'It exited with status 0.').toContain('It exited with status 0.');
  const { resultOf } = await import('../../body/jobs');
  expect(resultOf(again.get('long')!)).toMatchObject({ status: expect.stringContaining('It left no exit status'), tail: 'begun' });
  // A job left the old way keeps nothing, and is told as before.
  expect(resultOf({})).toBeNull();
});

test('a command started as a job is given the environment any other command is given, and nothing of the job itself', async () => {
  const { ctx } = setup();
  // Split records before extracting names: a value can contain blank lines or look like another variable.
  const names = `export JOB_MULTILINE_FIXTURE='one\n\nNOT_A_JOB_NAME=two'; env -0 | cut -z -d= -f1 | tr '\\0' '\\n' | sort | grep -v -e "^_$" -e "^SHLVL$" -e "^PWD$" -e "^OLDPWD$"`;
  const direct = await tool('bash').run({ command: names }, ctx);
  await tool('bash').run({ name: 'envs', background: true, command: `${names}; sleep 0.3` }, ctx);
  await Bun.sleep(900);
  const { resultOf } = await import('../../body/jobs');
  const printed = resultOf(jobHistory(readEvents(ctx.journal)).get('envs')!)!.tail;
  expect(printed.split('\n')).toContain('JOB_MULTILINE_FIXTURE');
  expect(printed).not.toContain('NOT_A_JOB_NAME');
  expect(printed).not.toContain('TENERAL_JOB');
  expect(printed.split('\n')).toEqual(direct.split('\n').slice(1).filter((l) => l !== ''));
});

test('a job that had ended by itself when the body came to stop it is told at the next start as an ending, with how it went', async () => {
  const { ctx } = setup();
  await tool('bash').run({ name: 'suite', background: true, command: 'sleep 0.2; echo "12 pass"; exit 0' }, ctx);
  await tool('bash').run({ name: 'long', command: 'sleep 300 >/dev/null 2>&1 &' }, ctx);
  await Bun.sleep(600);
  // The body ends (a mutation) before anything looked whether the job had: nobody stopped it, and nobody was told.
  stopCurrentJobs(ctx.journal, ctx.gen);
  expect(jobHistory(readEvents(ctx.journal)).get('suite')).toMatchObject({ state: 'stopped', reason: 'ended-unseen' });
  expect(await tool('jobs').run({ action: 'list', name: 'suite' }, { ...ctx, gen: 'g2' })).toContain('found ended during shutdown or restart; exit status 0');
  expect(endedJob(ctx.journal, ctx.gen, readEvents(ctx.journal))).toBeNull();
  const under = stoppedUnder(readEvents(ctx.journal));
  expect(under.map((j) => j.name).sort()).toEqual(['long', 'suite']);
  const told = tellStopped(ctx.journal, ctx.gen, under)!;
  expect(told.text).toStartWith('The background job suite has ended. It ran: sleep 0.2; echo "12 pass"');
  expect(told.text).toContain('It exited with status 0.');
  // The one that was cut short is told as cut short, and the ended one is not among those.
  expect(told.text).toContain('A background job you left running was stopped');
  expect(told.text).toContain('long: sleep 300');
  expect(told.text).not.toContain('suite: sleep');
  expect(stoppedUnder(readEvents(ctx.journal))).toEqual([]);
  // Asked for by the agent, a job already gone is answered as gone and not told again.
  await tool('bash').run({ name: 'quick', background: true, command: 'sleep 0.1' }, ctx);
  await Bun.sleep(400);
  await tool('jobs').run({ action: 'stop', name: 'quick' }, ctx);
  expect(jobHistory(readEvents(ctx.journal)).get('quick')).toMatchObject({ state: 'stopped', reason: 'gone' });
  expect(stoppedUnder(readEvents(ctx.journal))).toEqual([]);
});

test('jobs list summarizes stopped history and selects one exact name on request', async () => {
  const { ctx } = setup();
  const { appendEvent } = await import('../../brain/journal');
  for (let i = 0; i <= 100; i++) {
    appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: 'body.job.v1', data: {
      name: 'fixture-' + i, gen: ctx.gen, cwd: ctx.workspace, members: [], pgid: 2147483647,
      command: 'sample command ' + i, state: i === 100 ? 'running' : 'stopped',
    } });
  }
  const list = (name?: string) => tool('jobs').run({ action: 'list', name }, ctx);
  const result = await list();
  expect(result.length).toBeLessThan(200);
  expect(result).toContain('fixture-100: gone');
  expect(result).toContain('100 stopped');
  expect(result).not.toContain('sample command');
  const selected = await list('fixture-1');
  expect(selected).toContain('fixture-1: stopped');
  expect(selected).toContain('sample command 1');
  expect(selected).not.toContain('fixture-10:');
  expect(await list('missing')).toContain('unknown background job');
});

test('a batch shares matching tails but not status, log pointers, or continuation duties', () => {
  const { dir } = setup();
  const tail = 'a'.repeat(200);
  const jobs = ['green', 'red', 'unknown', 'other'].map((name, i) => {
    const log = join(dir, name), exit = `${log}.exit`;
    writeFileSync(log, i === 3 ? tail + '!' : tail);
    if (i !== 2) writeFileSync(exit, i === 1 ? '3' : '0');
    return { name, command: `check ${name}`, log, exit };
  });
  const text = endedBatch([...jobs, { name: 'legacy', command: 'sleep 2' }]);
  for (const job of jobs) expect(text).toContain(`All it printed is in ${job.log}.`);
  expect(text).toContain('check green\nIt exited with status 0.');
  expect(text).toContain('check red\nIt failed: it exited with status 3.\nThe end of what it printed is the same as that of green, above.');
  expect(text).toContain('check unknown\nIt left no exit status');
  expect(text).toContain(`${tail}!`);
  // One whose result nobody has is told as before, by itself; what to do with the results of the others is said once, in the words it is said in of one.
  expect(text).toContain('sleep 2\nNothing told you how it went: look once at what it left (its exit status, its log), then go on with what waited for it and record the state with work.');
  expect(endedBatch(jobs)).not.toContain('Nothing told you how it went');
  expect(endedBatch(jobs).match(/record the state with work/g)).toHaveLength(1);
  expect(text).toContain('These are their results: go on with what waited for each and record the state with work, and read a file only if the end of it does not tell you what you need.');
  // One job alone is told exactly as it was before there were batches.
  expect(endedBatch([jobs[0]!])).toEndWith(`All it printed is in ${jobs[0]!.log}. This is its result: go on with what waited for it and record the state with work, and read the file only if the end of it does not tell you what you need. If you told someone it was running, or that you would say how it went, tell them now, in the place where you said it.`);
  expect(endedBatch([jobs[1]!])).toContain(tail);
});

test('named listing shows exit evidence before collection and on reload without consuming the wake', async () => {
  const { ctx, dir } = setup();
  const { appendEvent } = await import('../../brain/journal');
  const { listJobs } = await import('../../body/jobs');
  const { unlinkSync } = await import('node:fs');
  const list = (name: string) => listJobs(readEvents(ctx.journal), name);
  for (const name of ['0', '17', 'missing', 'bad']) {
    const exit = join(dir, name), log = exit + '.log';
    if (name !== 'missing') writeFileSync(exit, name);
    writeFileSync(log, 'log-only');
    appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: 'body.job.v1', data: {
      name, gen: ctx.gen, cwd: dir, members: [], pgid: 2147483647, command: 'sample', state: 'running', exit, log,
    } });
    expect(list(name)).toContain('ended; awaiting collection');
    expect(list(name)).toContain(name === '0' || name === '17' ? `exit status ${name}` : 'exit status unknown');
    expect(list(name)).not.toContain('log-only');
  }
  expect(endedJob(ctx.journal, ctx.gen, readEvents(ctx.journal))?.text).toContain('failed: it exited with status 17');
  expect(list('17')).toContain('ended; collected; exit status 17');
  unlinkSync(join(dir, '17.log'));
  expect(list('17')).toContain('exit status 17');
  unlinkSync(join(dir, '17'));
  expect(list('17')).toContain('exit status unknown; verify before retrying');
  expect(endedJob(ctx.journal, ctx.gen, readEvents(ctx.journal))).toBeNull();
});
