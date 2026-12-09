import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { run } from '../../immune/run';
import { SILENT_EXIT, computedMs, underSilence, watchSilence, workOf } from '../../immune/silence';

// Where the system counts what a process does (Linux). Elsewhere nothing is told of a silent program, and it is not judged.
const counted = test.skipIf(!existsSync('/proc/self/stat'));

const started = (script: string) => spawn('sh', ['-c', script], { stdio: 'ignore' });

counted('a program that computes or writes is at work though it says nothing; one that only waits is not', async () => {
  const busy = started('while :; do :; done'), writing = started('while :; do echo x; sleep 0.01; done > /dev/null');
  // Both commands are shell builtins. Leave stdin open and empty so read cannot finish.
  const waiting = spawn('sh', ['-c', 'printf R; read -r line'], { stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    await once(waiting, 'spawn');
    const deadline = performance.now() + 5_000;
    let marked = false;
    for (;;) {
      if (waiting.exitCode !== null || waiting.signalCode !== null) throw new Error('waiting shell exited before sampling');
      marked ||= waiting.stdout.read(1)?.toString() === 'R';
      // Seeing the marker alone can race the end of printf. Wait until the shell is asleep in read.
      if (marked && /^State:\s+S\b/m.test(readFileSync(`/proc/${waiting.pid}/status`, 'utf8'))) break;
      if (performance.now() >= deadline) throw new Error('waiting shell did not block after its ready marker');
      await Bun.sleep(5);
    }
    const before = [busy, writing, waiting].map((c) => workOf(c.pid!)!);
    await Bun.sleep(400);
    const after = [busy, writing, waiting].map((c) => workOf(c.pid!)!);
    expect(after[0]!).toBeGreaterThan(before[0]!);
    // What the children it started did is counted with it: the loop itself only starts them.
    expect(after[1]!).toBeGreaterThan(before[1]!);
    expect(after[2]!).toBe(before[2]!);
  } finally {
    for (const c of [busy, writing, waiting]) c.kill('SIGKILL');
    waiting.stdin.destroy(); waiting.stdout.destroy();
  }
  // One that is gone has done nothing more.
  expect(workOf(2 ** 22 + 7)).toBe(0);
});

counted('silence is nothing heard and no work done for the whole stretch: a program at work is never silent, and a word begins the stretch again', async () => {
  const waiting = started('sleep 30'), busy = started('while :; do :; done');
  const events: string[] = [];
  const began = Date.now();
  const a = watchSilence(waiting.pid!, 900, () => events.push(`silent after ${Date.now() - began >= 900 ? 'the stretch' : 'less'}`));
  const b = watchSilence(busy.pid!, 900, () => events.push('the busy one called silent'), () => { if (!events.includes('at work')) events.push('at work'); });
  try {
    await Bun.sleep(450);
    a.heard();
    await Bun.sleep(600);
    // Heard 450 ms in: 1050 ms after the start, more than the stretch, it is not silent yet.
    expect(events).not.toContain('silent after the stretch');
    await Bun.sleep(900);
    expect(events.sort()).toEqual(['at work', 'silent after the stretch']);
  } finally { a.end(); b.end(); waiting.kill('SIGKILL'); busy.kill('SIGKILL'); }
});

counted('a program that computes for ever is never silent, and is ended by what it has computed, not by the clock', async () => {
  const busy = started('while :; do :; done'), waiting = started('sleep 30');
  const events: string[] = [];
  const a = watchSilence(busy.pid!, 5_000, () => events.push('busy silent'), () => {}, { computeMs: 300, over: () => events.push('busy over') });
  // One that waits has computed nothing however long it takes.
  const b = watchSilence(waiting.pid!, 5_000, () => events.push('waiting silent'), () => {}, { computeMs: 300, over: () => events.push('waiting over') });
  try {
    for (let i = 0; i < 400 && events.length === 0; i++) await Bun.sleep(20);
    expect(events).toEqual(['busy over']);
    expect(computedMs(busy.pid!)!).toBeGreaterThan(300);
    expect(computedMs(waiting.pid!)!).toBeLessThan(100);
  } finally { a.end(); b.end(); busy.kill('SIGKILL'); waiting.kill('SIGKILL'); }
});

counted('a command that is waited for without being looked at is run under what stops it for silence, and ends as itself when it does not fall silent', () => {
  const said = run([...underSilence(60_000), 'sh', '-c', 'echo out; echo err >&2; exit 7'], { timeoutMs: 0 });
  expect([said.code, said.stdout.toString(), said.stderr]).toEqual([7, 'out\n', 'err\n']);
  const began = Date.now();
  const hung = run([...underSilence(600), 'sleep', '60'], { timeoutMs: 0 });
  expect(hung.code).toBe(SILENT_EXIT);
  expect(hung.stderr).toContain('[stopped: for 0.6 s it printed nothing, computed nothing and read and wrote nothing]');
  expect(Date.now() - began).toBeLessThan(10_000);
  // One that works all the while, with nothing said, is not stopped.
  const working = run([...underSilence(600), 'sh', '-c', 'i=0; while [ $i -lt 300000 ]; do i=$((i+1)); done; exit 3'], { timeoutMs: 0 });
  expect(working.code).toBe(3);
  expect(run([...underSilence(600), 'no-such-program-here'], { timeoutMs: 0 }).code).toBe(127);
});
