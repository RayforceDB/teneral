import {test, expect} from 'bun:test';
import {mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import {runLines} from '../../body/driver-cli';

async function expectExit(pid: number) {
  expect(pid).toBeGreaterThan(1);
  const until = Date.now() + 2000;
  while (Date.now() < until) {
    try { process.kill(pid, 0); }
    catch (e: any) { if (e.code === 'ESRCH') return; throw e; }
    // procfs can establish zombie state, but its absence says nothing about liveness.
    try {
      if (readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ')) return;
    } catch (e: any) { if (!['ENOENT', 'ESRCH', 'EACCES'].includes(e.code)) throw e; }
    await Bun.sleep(10);
  }
  throw Error('Process did not exit');
}

for (const mode of ['death', 'spawn failure']) test(mode + ' before watchdog registration never starts the worker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'driver-start-'));
  try {
    const code = `import {runLines} from ${JSON.stringify(import.meta.resolve('../../body/driver-cli.ts'))};
      import {writeFileSync} from 'node:fs';
      const spawn = Bun.spawn;
      let gated = false;
      Bun.spawn = (...args) => {
        if (gated) throw Error('watchdog unavailable');
        const child = spawn(...args);
        if (args[1]?.detached) {
          writeFileSync('pid', String(child.pid));
          gated = true;
          if ('${mode}' === 'spawn failure') return child;
          process.kill(process.pid, 'SIGKILL');
        }
        return child;
      };
      await runLines(['/bin/sh','-c','echo ran > started'], process.cwd(), {}, new AbortController().signal, () => {}).catch(e => process.exit(e.message === "watchdog unavailable" ? 42 : 1));`;
    const child = Bun.spawn([process.execPath, '-e', code], {cwd: dir});
    await child.exited;
    if (mode === 'death') expect(child.signalCode).toBe('SIGKILL');
    else expect(child.exitCode).toBe(42);
    await expectExit(Number(readFileSync(join(dir,'pid'),'utf8')));
    expect(existsSync(join(dir,'started'))).toBe(false);
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

test('worker receives literal arguments after watchdog registration', async () => {
  const seen: unknown[] = [];
  const result = await runLines([process.execPath, '-e', 'console.log(JSON.stringify({args: process.argv.slice(1)}))', '--', 'a b', '$HOME', ''], process.cwd(), {}, new AbortController().signal, row => seen.push(row));
  expect(result.code).toBe(0);
  expect(seen).toEqual([{args:['a b','$HOME','']}]);
});

test('original environment, closed stdin and literal shell-looking arguments', async () => {
  const seen: unknown[] = [];
  const args = ['*', '$(echo surprise)', 'a\nb', "'quoted'"];
  const code = "console.log(JSON.stringify({values:[process.env.start,process.env['a-b'],process.env.PWD,process.env.TEST_TOKEN ?? null,require('fs').readFileSync(0,'utf8'),...process.argv.slice(1)]}))";
  await runLines([process.execPath, '-e', code, '--', ...args], process.cwd(), {start:'original','a-b':'dashed',PWD:'/synthetic',TEST_TOKEN:'filtered'}, new AbortController().signal, row => seen.push(row));
  expect(seen).toEqual([{values:['original','dashed','/synthetic',null,'',...args]}]);
});

test('relative cwd resolves once for explicit paths and PATH, preserving argv[0]', async () => {
  const dir = mkdtempSync(join(process.cwd(), 'driver-relative-'));
  try {
    symlinkSync('/bin/sh', join(dir, 'worker'));
    for (const name of ['./worker', 'worker']) {
      const seen: unknown[] = [];
      const result = await runLines([name, '-c', `printf '{"name":"%s"}\\n' "$0"`], relative(process.cwd(), dir),
        {PATH:'.'}, new AbortController().signal, row => seen.push(row));
      expect(result.code).toBe(0);
      expect(seen).toEqual([{name}]);
    }
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

test('non-executable files and directories reject with EACCES', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'driver-permissions-'));
  try {
    writeFileSync(join(dir, 'blocked'), 'not executable', {mode:0o600});
    for (const name of ['./blocked', 'blocked', dir]) {
      await expect(runLines([name], dir, {PATH:dir}, new AbortController().signal, () => {})).rejects.toMatchObject({code:'EACCES'});
    }
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

test('invalid worker programs reject before launch', async () => {
  const run = (argv:string[]) => runLines(argv, process.cwd(), {}, new AbortController().signal, () => {});
  await expect(run([])).rejects.toThrow();
  await expect(run(['/no/such/worker'])).rejects.toMatchObject({code:'ENOENT'});
});

test('pre-abort, active abort and idle timeout stop the worker', async () => {
  for (const mode of ['pre', 'active', 'idle']) {
    const controller = new AbortController();
    if (mode === 'pre') controller.abort();
    let started = false;
    const result = await runLines(['/bin/sh','-c','echo {}; exec /bin/sleep 10'], process.cwd(), {}, controller.signal, () => {
      started = true;
      if (mode === 'active') controller.abort();
    }, 500);
    expect(result.killed).toBe(mode === 'idle' ? 'idle' : 'signal');
    expect(started).toBe(mode !== 'pre');
  }
});

test('parent death after registration stops worker and same-group child', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'driver-group-'));
  try {
    const code = `import {runLines} from ${JSON.stringify(import.meta.resolve('../../body/driver-cli.ts'))};
      await runLines(['/bin/sh','-c','/bin/sleep 8 & echo $$ $! > pids; echo {}; wait'], process.cwd(), {}, new AbortController().signal, () => process.kill(process.pid,'SIGKILL'), 2000);`;
    const owner = Bun.spawn([process.execPath, '-e', code], {cwd: dir});
    await owner.exited;
    expect(owner.signalCode).toBe('SIGKILL');
    const ids = readFileSync(join(dir,'pids'),'utf8').trim().split(' ').map(Number);
    expect(ids.length).toBe(2);
    await Promise.all(ids.map(expectExit));
  } finally { rmSync(dir, {recursive:true,force:true}); }
});
