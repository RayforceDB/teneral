import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { leftoversOf } from '../../body/leftovers';

const DAY = 86_400;
/** A `/proc` as Linux writes it: up for 30 days, each process with its parent, its session, its age in seconds and its words. */
function procOf(list: { pid: number; parent: number; age: number; words: string[]; cwd?: string; session?: number; state?: string }[]): string {
  const proc = mkdtempSync(join(tmpdir(), 'teneral-proc-'));
  writeFileSync(join(proc, 'uptime'), `${30 * DAY}.00 1.00\n`);
  for (const p of list) {
    const dir = join(proc, String(p.pid)), f = Array.from({ length: 30 }, () => '0');
    mkdirSync(dir);
    [f[0], f[1], f[2], f[3], f[19]] = [p.state ?? 'S', String(p.parent), String(p.pid), String(p.session ?? p.pid), String((30 * DAY - p.age) * 100)];
    writeFileSync(join(dir, 'stat'), `${p.pid} (a) name) ${f.join(' ')}\n`);
    // Of 23 MB resident 18 are its program's file, shared by all that run it; 4 MB are its own, and 1 MB of its own is swapped out.
    writeFileSync(join(dir, 'status'), 'Name:\ta\nVmRSS:\t   22528 kB\nRssAnon:\t    4096 kB\nRssFile:\t   18432 kB\nRssShmem:\t       0 kB\nVmSwap:\t    1024 kB\n');
    writeFileSync(join(dir, 'cmdline'), p.words.map((w) => `${w}\0`).join(''));
    symlinkSync(p.cwd ?? '/', join(dir, 'cwd'));
  }
  return proc;
}

test('what was left running is what nobody waits for, a day old and from the agent\'s places; it is named without what it was given', () => {
  const hub = (pid: number, more = {}) => ({ pid, parent: 1, age: 22 * DAY, words: ['/usr/local/bin/bun', '/teneral/test/fakehub.ts', '/teneral/x.git', 'secret-token'], cwd: '/teneral/gate (deleted)', ...more });
  const proc = procOf([
    { pid: 1, parent: 0, age: 25 * DAY, words: ['/sbin/docker-init'] },
    // The body's own line: the launcher is a child of the first process and old, and is no leftover.
    { pid: 7, parent: 1, age: 25 * DAY, words: ['bun', '/teneral/stem/launcher.ts'], cwd: '/teneral' },
    { pid: 8, parent: 7, age: 2 * DAY, words: ['bun', 'body/main.ts'], cwd: '/teneral' },
    hub(20), hub(21, { age: 3 * DAY }),
    // What one of them started is memory of it, and not one more.
    { pid: 22, parent: 21, age: 3 * DAY, words: ['git'], cwd: '/teneral' },
    { pid: 23, parent: 1, age: 2 * DAY, words: ['sleep', '9'], cwd: '/tmp/work' },
    // Young, a job, one that has ended, and one from elsewhere.
    hub(30, { age: 3600 }), hub(31, { session: 77 }), hub(32, { state: 'Z' }), { pid: 33, parent: 1, age: 9 * DAY, words: ['/usr/bin/other'], cwd: '/home/teneral-2' },
  ]);
  const left = leftoversOf(['/teneral', '/tmp'], [77], { proc, self: 8 });
  expect(left).toEqual({ count: 3, bytes: 4 * 5 * 1024 ** 2, days: 22, kinds: [{ what: 'bun fakehub.ts', times: 2 }, { what: 'sleep', times: 1 }] });
  expect(JSON.stringify(left)).not.toContain('secret');
  expect(leftoversOf(['/teneral'], [], { proc: '/not-there', self: 8 })).toBeNull();
  // Only a file named first is told: not a module's argument, a piece of code, an option's value, or what a plain program was given.
  for (const [words, what] of [
    [['python3', '-m', 'myapp', '--input', 'private.example'], 'python3'], [['node', '-e', 'process.exit()'], 'node'], [['bash', '-c', 'curl https://private.example/key'], 'bash'],
    [['node', '--require', './private.js', 'app.js'], 'node'], [['bun', 'process.exit("private")'], 'bun'],
    [['python3', '/opt/tool/serve', '--key', 'private.example'], 'python3 serve'], [['/opt/server', '/private/x.conf'], 'server'], [['bun', 'test', 'private.test.ts'], 'bun test'],
  ] as const) {
    const one = procOf([{ pid: 8, parent: 0, age: DAY, words: ['bun'] }, { pid: 40, parent: 1, age: 2 * DAY, words: [...words], cwd: '/teneral' }]);
    expect(leftoversOf(['/teneral'], [], { proc: one, self: 8 })?.kinds).toEqual([{ what, times: 1 }]);
  }
});
