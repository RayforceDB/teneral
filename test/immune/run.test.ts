import { expect, spyOn, test } from 'bun:test';
import { endSession, placeOf } from '../../immune/run';

test('a program is ended with all it started, also in groups of their own, and nothing else is', async () => {
  const start = (command: string) => Bun.spawn(['bash', '-c', command], { stdin: 'ignore', stdout: 'pipe', detached: true });
  const pids = async (p: ReturnType<typeof start>, n: number): Promise<number[]> => {
    let text = '';
    for await (const piece of p.stdout as unknown as AsyncIterable<Uint8Array>) { text += new TextDecoder().decode(piece); if (text.trim().split('\n').length >= n) break; }
    return text.trim().split('\n').map(Number);
  };
  const one = start('set -m; sleep 300 & echo $!; sleep 300 & echo $!; wait'), other = start('sleep 300 & echo $!; wait');
  try {
    const [a, b] = await pids(one, 2), [c] = await pids(other, 1);
    // Each has a group of its own, and both the session of what started them.
    expect(placeOf(a!)).toEqual({ group: a!, session: one.pid });
    expect(placeOf(b!)).toEqual({ group: b!, session: one.pid });
    // Also when what led it has already gone.
    one.kill('SIGKILL');
    await one.exited;
    expect(placeOf(a!)).not.toBeNull();
    endSession(one.pid);
    for (let i = 0; i < 100 && (placeOf(a!) !== null || placeOf(b!) !== null); i++) await Bun.sleep(20);
    expect([placeOf(a!), placeOf(b!)]).toEqual([null, null]);
    expect(placeOf(c!)).toMatchObject({ session: other.pid });
  } finally { endSession(one.pid); endSession(other.pid); }
});

test('where the group is gone nothing is signalled by the bare number, which may be another\'s by then', () => {
  const asked: number[] = [];
  const kill = spyOn(process, 'kill').mockImplementation(((pid: number) => { asked.push(pid); throw new Error('ESRCH'); }) as typeof process.kill);
  // A number no process has: Linux gives none past 2^22.
  try { endSession(5_000_000); } finally { kill.mockRestore(); }
  expect(asked).toEqual([-5_000_000]);
});
