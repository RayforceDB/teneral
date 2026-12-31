import { expect, test } from 'bun:test';
import { STORE_VERSION } from '../../brain/store';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { appendEvent, readEvents } from '../../brain/journal';
import { EPISODE_KIND } from '../../brain/remembered';
import { endStale, pidFile, serverAt, startRayServer } from '../../brain/rayserver';
import { library } from './rayforce';

const dir = (name: string): string => mkdtempSync(join(tmpdir(), `teneral-rayserver-${name}-`));
const BRAIN = join(import.meta.dir, '..', '..', 'brain');
/** The program of the pinned build lies beside its library. */
const program = library === null ? null : join(dirname(library), 'rayforce');
const real = library !== null && program !== null && existsSync(program);

/** A program that takes the server's arguments and accepts connections on the port it is given, as the database's does. */
function standIn(): string {
  const at = dir('stand-in');
  writeFileSync(join(at, 'serve.ts'), "const port = Number(process.argv[process.argv.indexOf('--port') + 1]!.split(':')[1]);\nBun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } });\nawait new Promise(() => {});\n");
  writeFileSync(join(at, 'server'), `#!/bin/sh\nexec ${process.execPath} ${join(at, 'serve.ts')} "$@"\n`);
  chmodSync(join(at, 'server'), 0o755);
  return join(at, 'server');
}

test('the server\'s program lies beside the library, and its process number beside the journal', () => {
  expect(serverAt('/organs')).toBe('/organs/rayforce/rayforce');
  expect(pidFile('/install/memory/journal.jsonl')).toBe('/install/memory/rayforce.pid');
});

test('a server is started on a port of this machine, is known by its process, and is gone when stopped', async () => {
  const journal = join(dir('journal'), 'memory', 'journal.jsonl');
  const logs: string[] = [];
  const server = await startRayServer(standIn(), journal, { log: (line) => logs.push(line) });
  expect(server.port).toBeGreaterThan(1023);
  expect(server.alive()).toBe(true);
  expect(readFileSync(pidFile(journal), 'utf8')).toBe(`${server.pid}\n`);
  expect(logs).toEqual([`[memory] the database runs in a process of its own (${server.pid}), on port ${server.port}`]);
  server.stop();
  await Bun.sleep(100);
  expect(server.alive()).toBe(false);
  expect(existsSync(pidFile(journal))).toBe(false);
  // Stopping what is stopped is nothing.
  server.stop();
});

test('a program that is not there, ends at once, or never listens is an error said in words, and leaves nothing behind', async () => {
  const journal = join(dir('journal'), 'journal.jsonl');
  await expect(startRayServer('/no/such/rayforce', journal)).rejects.toThrow("the database's program is not at /no/such/rayforce");
  await expect(startRayServer('/bin/false', journal)).rejects.toThrow("the database's server ended as soon as it was started");
  const deaf = join(dir('deaf'), 'server');
  writeFileSync(deaf, '#!/bin/sh\nexec sleep 30\n'); chmodSync(deaf, 0o755);
  await expect(startRayServer(deaf, journal, { waitMs: 300 })).rejects.toThrow('did not accept connections within 300 ms');
  expect(existsSync(pidFile(journal))).toBe(false);
});

test('a process number left behind is forgotten, and a process that is something else by now is left alone', () => {
  const journal = join(dir('journal'), 'journal.jsonl');
  // This very process, which was not started as the database's program.
  writeFileSync(pidFile(journal), `${process.pid}\n`);
  endStale(journal, '/organs/rayforce/rayforce');
  expect(existsSync(pidFile(journal))).toBe(false);
  for (const left of ['not a number\n', '1\n', '-5\n', '99999999\n']) {
    writeFileSync(pidFile(journal), left);
    endStale(journal, '/organs/rayforce/rayforce');
    expect(existsSync(pidFile(journal))).toBe(false);
  }
  endStale(journal, '/organs/rayforce/rayforce');
});

/** Runs `source` as a program of its own and gives back the lines it printed as JSON: the library has one runtime for a process, and this one's may be taken. */
async function alone(source: string): Promise<unknown[]> {
  const file = join(dir('alone'), 'run.ts');
  writeFileSync(file, source);
  const child = Bun.spawn([process.execPath, file], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, TENERAL_ORGANS: '' } });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if ((await child.exited) !== 0) throw new Error(`${err}\n${out}`);
  return out.split('\n').filter((line) => line.startsWith('{') || line.startsWith('[')).map((line) => JSON.parse(line) as unknown);
}

test.skipIf(!real)('as the client of a server, a query runs there: its result, its error, and source of any text come through whole', async () => {
  const journal = join(dir('journal'), 'journal.jsonl');
  const [answers] = await alone(`
import { openRay, RayError } from ${JSON.stringify(join(BRAIN, 'ray.ts'))};
import { startRayServer } from ${JSON.stringify(join(BRAIN, 'rayserver.ts'))};
const server = await startRayServer(${JSON.stringify(program)}, ${JSON.stringify(journal)});
const ray = openRay({ library: ${JSON.stringify(library)}, server: { port: server.port } });
const out: Record<string, unknown> = {};
out.sum = Number(ray.query('(+ 1 2)'));
// Quotes, a backslash and a line break in the source: it goes over as a value, so none of them ends anything.
out.text = ray.query('(count "a \\\\"quoted\\\\" back\\\\\\\\slash\\nline")');
ray.run('(set kept 41)');
out.kept = Number(ray.query('(+ kept 1)'));
// What is bound is bound there, and asked of there.
ray.bind('people', { name: { type: 'str', data: ['ann', 'bo', 'cy'] }, age: { type: 'i64', data: BigInt64Array.from([30n, 41n, 52n]) }, kind: { type: 'sym', data: ['a', 'b', 'a'] } });
const t = ray.table('(select {from: people where: (> age 35)})');
out.rows = t.rows; out.names = t.columns.name; out.kinds = t.columns.kind;
out.transport = ray.transport;
try { ray.query('(+ 1 no_such_name)'); out.error = 'none'; } catch (err) { out.error = err instanceof RayError ? err.code : String(err); }
// A symbol with a NUL in it would not arrive as itself, and the table would silently not be bound: it is replaced on the way in,
// here as in the database inside a process, so what is asked for afterwards is what was just bound and never an older table.
ray.bind('named', { name: { type: 'sym', data: ['one'] } });
ray.bind('named', { name: { type: 'sym', data: ['a\\0b', 'plain'] } });
out.nul = ray.table('(select {from: named})').columns.name;
out.build = ray.build !== '';
// The server is ended under the client: what is asked next is an error of kind io, and this process goes on.
server.stop(); await Bun.sleep(200);
try { ray.query('(+ 1 2)'); out.gone = 'answered'; } catch (err) { out.gone = err instanceof RayError ? err.code : String(err); }
ray.close();
console.log(JSON.stringify(out, (_, v) => typeof v === 'bigint' ? Number(v) : v));
`) as [Record<string, unknown>];
  expect(answers.sum).toBe(3);
  expect(Number(answers.text)).toBe('a "quoted" back\\slash\nline'.length);
  expect(answers.kept).toBe(42);
  expect(answers).toMatchObject({ rows: 2, names: ['bo', 'cy'], kinds: ['b', 'a'], error: 'name', gone: 'io', nul: ['a\uFFFDb', 'plain'], build: true });
  // On one machine the two speak through shared memory.
  expect(answers.transport).toBe('shm');
}, 60_000);

test.skipIf(!real)('a running agent\'s past is asked of the server, of the journal from the moment the server is gone, and of a new server a while later', async () => {
  const root = dir('install');
  const journal = join(root, 'memory', 'journal.jsonl');
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'what about the parted average over symbols?' });
  const [first] = readEvents(journal);
  appendEvent(journal, 'g1', { type: 'note', kind: EPISODE_KIND, data: { from: first!.id, to: first!.id, start: first!.ts, end: first!.ts, title: 'Parted average', text: 'The parted average over a symbol column was wrong because the group map was built per part.', outcome: 'done' } });
  const lines = await alone(`
import { openServedPast } from ${JSON.stringify(join(BRAIN, 'past.ts'))};
import { readFileSync, existsSync } from 'node:fs';
const organs = ${JSON.stringify(dirname(dirname(library!)))};
const logs: string[] = [];
const past = await openServedPast(${JSON.stringify(journal)}, organs, (line) => logs.push(line), { againMs: 300 });
const found = () => past.find('parted average symbol', { kinds: ['memory'], limit: 3 }).map((hit) => hit.event.type);
const out: Record<string, unknown> = { by: past.by, found: found(), ray: past.ray !== undefined };
const pid = Number(readFileSync(${JSON.stringify(pidFile(journal))}, 'utf8'));
out.server = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0')[0];
process.kill(pid, 'SIGKILL'); await Bun.sleep(200);
out.after = { found: found(), by: past.by, ray: past.ray !== undefined };
past.sync(); past.persist();
// Too soon: the journal is still read through. A while later a body's next sync starts the database again.
out.soon = past.by;
await Bun.sleep(400); past.sync();
for (let i = 0; i < 100 && past.by !== 'store'; i++) await Bun.sleep(50);
out.again = { found: found(), by: past.by, ray: past.ray !== undefined };
const pid2 = Number(readFileSync(${JSON.stringify(pidFile(journal))}, 'utf8'));
out.another = pid2 !== pid && existsSync('/proc/' + pid2);
past.close();
await Bun.sleep(100);
out.ended = !existsSync('/proc/' + pid2);
out.pidFile = existsSync(${JSON.stringify(pidFile(journal))});
out.logs = logs.map((line) => line.replace(/\\(\\d+\\), on port \\d+/, '(N), on port P').replace(/, \\d+ s after it started/, ', N s after it started').replace(/build [0-9a-f]+ \\(version [^)]*\\), over shm/, 'BUILD'));
console.log(JSON.stringify(out));
`) as [Record<string, unknown>];
  expect(lines[0]).toEqual({
    by: 'store', found: ['note'], ray: true, server: program,
    // The same answer, by another road; the handle to the database is no longer handed out.
    after: { found: ['note'], by: 'journal', ray: false },
    soon: 'journal',
    // And by the first road again, with another process, which ends with the body like the first.
    again: { found: ['note'], by: 'store', ray: true }, another: true, ended: true,
    pidFile: false,
    logs: [
      '[memory] the database runs in a process of its own (N), on port P',
      // Which build answers is said at every start: what was unpacked from the pinned archive can be changed by hand.
      '[memory] the database answers: BUILD',
      "[memory] the database's process failed: it ended by itself, killed by SIGKILL, N s after it started",
      '[memory] the database is gone, the journal is read through from here on: rayforce: io: connection closed',
      '[memory] the database runs in a process of its own (N), on port P',
      '[memory] the database runs again, and is asked from here on: BUILD',
    ],
  });
  // What the server kept is beside the journal, to be found by the next body.
  expect(existsSync(join(root, 'memory', `store-v${STORE_VERSION}`))).toBe(true);
}, 60_000);

test.skipIf(!real)('a client that has been quiet gives back the memory a large answer came in, and goes on answering', async () => {
  const journal = join(dir('journal'), 'journal.jsonl');
  const [seen] = await alone(`
import { dlopen, toArrayBuffer } from 'bun:ffi';
import { openRay } from ${JSON.stringify(join(BRAIN, 'ray.ts'))};
import { startRayServer } from ${JSON.stringify(join(BRAIN, 'rayserver.ts'))};
const server = await startRayServer(${JSON.stringify(program)}, ${JSON.stringify(journal)});
const ray = openRay({ library: ${JSON.stringify(library)}, server: { port: server.port }, quietMs: 300 });
// What the library in this process has taken of the machine, asked of it past the client: every question of the client goes to the server.
const own = dlopen(${JSON.stringify(library)}, { ray_eval_str: { args: ['ptr'], returns: 'ptr' }, ray_release: { args: ['ptr'], returns: 'void' } }).symbols;
const held = () => { const v = own.ray_eval_str(new TextEncoder().encode("(at (.sys.mem) 'anon-committed)\\0")) as any; const n = Number(new DataView(toArrayBuffer(v, 24, 8)).getBigInt64(0, true)); own.ray_release(v); return Math.round(n / 1e6); };
const large = () => (ray.query('(til 8000000)') as BigInt64Array).length;
const before = held(), first = large(), after = held();
// Asked again and again, it is not quiet, and keeps what the next answer may use.
for (let i = 0; i < 8; i++) { await Bun.sleep(80); ray.query('(+ 1 2)'); }
const busy = held();
await Bun.sleep(1000);
const quiet = held(), second = large();
ray.close(); server.stop();
console.log(JSON.stringify({ first, second, kept: after - before, busy: busy - before, quiet: quiet - before }));
`) as [Record<string, number>];
  expect([seen.first, seen.second]).toEqual([8_000_000, 8_000_000]);
  expect(seen.kept).toBeGreaterThan(60);
  expect(seen.busy).toBeGreaterThan(60);
  expect(seen.quiet).toBeLessThan(40);
}, 30_000);

test.skipIf(!real)('a server an earlier body left running is ended before the next one is started', async () => {
  const journal = join(dir('journal'), 'journal.jsonl');
  const first = await startRayServer(program!, journal);
  // As after a body that was killed: its server runs on, and only the file knows of it.
  const second = await startRayServer(program!, journal);
  await Bun.sleep(100);
  expect(first.alive()).toBe(false);
  expect(second.alive()).toBe(true);
  expect(second.port).not.toBe(first.port);
  second.stop();
}, 30_000);

test('without the pinned build there is no server to start: the journal is read through', async () => {
  const { openServedPast } = await import('../../brain/past');
  const journal = join(dir('journal'), 'journal.jsonl');
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'hello' });
  const none = await openServedPast(journal, null);
  expect(none.by).toBe('journal');
  const empty = await openServedPast(journal, dir('organs'));
  expect(empty.by).toBe('journal');
  expect(existsSync(pidFile(journal))).toBe(false);
});

/** What a body's past did, run as a program of its own, with the lines it logged. */
const served = (journal: string, body: string, organs = library === null ? '' : dirname(dirname(library)), options = '{ againMs: 300 }'): Promise<unknown[]> => alone(`
import { openServedPast } from ${JSON.stringify(join(BRAIN, 'past.ts'))};
import { appendEvent } from ${JSON.stringify(join(BRAIN, 'journal.ts'))};
import { readFileSync, existsSync } from 'node:fs';
const journal = ${JSON.stringify(journal)};
const logs: string[] = [];
const past = await openServedPast(journal, ${JSON.stringify(organs)}, (line) => logs.push(line), ${options});
const pid = () => Number(readFileSync(${JSON.stringify(pidFile(journal))}, 'utf8'));
const out: Record<string, unknown> = {};
${body}
out.logs = logs.map((line) => line.replace(/\\(\\d+\\), on port \\d+/, '(N), on port P').replace(/, \\d+ s after it started/, ', N s after it started').replace(/build [0-9a-f]+ \\(version [^)]*\\), over shm/, 'BUILD'));
past.close();
console.log(JSON.stringify(out));
process.exit(0);
`);

test.skipIf(!real)('a database that dies while the store holds rows not yet written is started again all the same', async () => {
  const journal = join(dir('install'), 'memory', 'journal.jsonl');
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'first words about parted averages' });
  const [out] = await served(journal, `
// A turn happens: its events are laid out and not yet written, as a body writes its store every few minutes.
appendEvent(journal, 'g1', { type: 'assistant', text: 'an answer about parted averages', toolCalls: [] });
past.sync();
process.kill(pid(), 'SIGKILL'); await Bun.sleep(200);
out.after = { found: past.find('parted averages', { limit: 3 }).length, by: past.by };
for (let i = 0; i < 60 && past.by !== 'store'; i++) { await Bun.sleep(100); past.sync(); }
out.again = { found: past.find('parted averages', { limit: 3 }).length, by: past.by };
`) as [{ after: unknown; again: unknown; logs: string[] }];
  expect(out.after).toEqual({ found: 2, by: 'journal' });
  // The runtime of the one that failed was closed although its rows could not be written, so another could be opened.
  expect(out.again).toEqual({ found: 2, by: 'store' });
  expect(out.logs.filter((line) => line.includes('could not be started again'))).toEqual([]);
  expect(out.logs.at(-1)).toBe('[memory] the database runs again, and is asked from here on: BUILD');
}, 60_000);

test.skipIf(!real)('a database that hangs is not waited for: the question comes back from the journal when its time is up', async () => {
  const journal = join(dir('install'), 'memory', 'journal.jsonl');
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'first words about parted averages' });
  const [out] = await served(journal, `
// Stopped, not dead: its port is open and nothing answers.
const stopped = pid();
process.kill(stopped, 'SIGSTOP');
const began = Date.now();
out.latest = past.latest('stimulus')?.type;
out.took = Date.now() - began;
out.by = past.by;
try { process.kill(stopped, 'SIGKILL'); } catch {}
`, undefined, '{ againMs: 60_000, timeoutMs: 700 }') as [{ latest: unknown; took: number; by: unknown; logs: string[] }];
  expect(out.latest).toBe('stimulus');
  expect(out.by).toBe('journal');
  expect(out.took).toBeGreaterThanOrEqual(600);
  expect(out.took).toBeLessThan(10_000);
  expect(out.logs.some((line) => /^\[memory\] the database failed, the journal is read through from here on: rayforce: io: .*timed out after 700 ms/.test(line))).toBe(true);
}, 60_000);

test.skipIf(!real)('how the database\'s process ended is said, also when a question finds it gone before anything else does', async () => {
  const journal = join(dir('install'), 'memory', 'journal.jsonl');
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'first words' });
  const [out] = await served(journal, `
process.kill(pid(), 'SIGSEGV');
// Asked in the same turn of the loop: nothing has told this side yet that the process ended.
const t = Date.now(); while (Date.now() - t < 300) { /* busy, no await */ }
out.latest = past.latest('stimulus')?.type;
await Bun.sleep(300);
`, undefined, '{ againMs: 60_000 }') as [{ latest: unknown; logs: string[] }];
  expect(out.latest).toBe('stimulus');
  expect(out.logs.slice(2)).toEqual([
    '[memory] the database is gone, the journal is read through from here on: rayforce: io: connection closed',
    "[memory] the database's process failed: it ended by itself, killed by SIGSEGV, N s after it started",
  ]);
}, 60_000);

/** A directory as TENERAL_ORGANS has it, with the real library and, as its program, `script` (a shell script that may start the real one). */
function organsWith(script: string): string {
  const at = dir('organs');
  mkdirSync(join(at, 'rayforce'));
  symlinkSync(library!, join(at, 'rayforce', 'librayforce.so'));
  writeFileSync(join(at, 'rayforce', 'rayforce'), script);
  chmodSync(join(at, 'rayforce', 'rayforce'), 0o755);
  return at;
}

test.skipIf(!real)('a database that cannot be started when the body starts is started a while later, as after any failure', async () => {
  const journal = join(dir('install'), 'memory', 'journal.jsonl');
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'first words about parted averages' });
  const flag = join(dir('flag'), 'once');
  // The first time it ends at once; from then on it is the database's own program. It names the commit, as the program does.
  const commit = (await alone(`import { openRay } from ${JSON.stringify(join(BRAIN, 'ray.ts'))}; const r = openRay({ library: ${JSON.stringify(library)} }); console.log(JSON.stringify([r.commit])); r.close();`) as [[string]])[0][0];
  const organs = organsWith(`#!/bin/sh\n# ${commit}\nif [ ! -e ${flag} ]; then : > ${flag}; exit 3; fi\nexec ${program} "$@"\n`);
  const [out] = await served(journal, `
out.first = past.by;
out.found = past.find('parted averages', { limit: 3 }).length;
for (let i = 0; i < 80 && past.by !== 'store'; i++) { await Bun.sleep(100); past.sync(); }
out.then = { by: past.by, found: past.find('parted averages', { limit: 3 }).length };
`, organs) as [{ first: unknown; found: unknown; then: unknown; logs: string[] }];
  expect(out.first).toBe('journal');
  expect(out.found).toBe(1);
  expect(out.then).toEqual({ by: 'store', found: 1 });
  expect(out.logs.some((line) => line.startsWith('[memory] the database could not be used, the journal is read through instead: the database\'s server ended as soon as it was started'))).toBe(true);
  expect(out.logs.at(-1)).toBe('[memory] the database runs again, and is asked from here on: BUILD');
}, 60_000);

test.skipIf(!real)('a program that is not of the library\'s build is said so and not used', async () => {
  const journal = join(dir('install'), 'memory', 'journal.jsonl');
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'first words' });
  // The database's own program behind a script that does not name the commit: as a program of another build would not.
  const organs = organsWith(`#!/bin/sh\nexec ${program} "$@"\n`);
  const [out] = await served(journal, 'out.by = past.by; out.latest = past.latest(\'stimulus\')?.type;', organs, '{ againMs: 60_000 }') as [{ by: unknown; latest: unknown; logs: string[] }];
  expect(out).toMatchObject({ by: 'journal', latest: 'stimulus' });
  expect(out.logs.some((line) => /the database could not be used, the journal is read through instead: the database's program at .* was not built from [0-9a-f]+, as the library beside it was/.test(line))).toBe(true);
  expect(existsSync(pidFile(journal))).toBe(false);
}, 60_000);

test('a question the database refuses is answered from the journal and the database kept; only one that is gone is given up', async () => {
  const { guarded, journalPast, ODD_MAX } = await import('../../brain/past');
  const { RayError } = await import('../../brain/ray');
  const journal = join(dir('journal'), 'journal.jsonl');
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'hello there' });
  const logs: string[] = [];
  let fault: Error | null = null;
  let closed = 0, stopped = 0;
  const real = journalPast(journal);
  // A past that answers like the database's, and fails the way it is told to.
  const store = { ...real, by: 'store' as const, count() { if (fault !== null) throw fault; return 41; }, close() { closed += 1; } };
  const serving = { served: store, server: { port: 1, pid: 1, alive: () => true, stop() { stopped += 1; } }, build: 'build test' };
  const past = guarded(serving, () => Promise.reject(new Error('no second start in this test')), journal, (line) => logs.push(line), 60_000);
  expect([past.by, past.count()]).toEqual(['store', 41]);
  // Refused, for a reason of the question's own: the journal says, the database stays, and it is said once.
  fault = new RayError('type', 'a value of type 77 cannot be read here');
  expect([past.count(), past.count(), past.by]).toEqual([1, 1, 'store']);
  expect(logs).toEqual(['[memory] a question could not be asked of the database and was answered from the journal: rayforce: type: a value of type 77 cannot be read here']);
  fault = null;
  expect(past.count()).toBe(41);
  expect([closed, stopped]).toEqual([0, 0]);
  // Refused again and again with nothing answered in between: it is in a state it cannot be asked in, and is started afresh.
  fault = new Error('not an answer');
  for (let i = 0; i < ODD_MAX; i++) expect(past.count()).toBe(1);
  expect([past.by, closed, stopped]).toEqual(['journal', 1, 1]);
  expect(logs.at(-1)).toStartWith(`[memory] the database failed, the journal is read through from here on: ${ODD_MAX} questions in a row came back with an error`);

  // Whoever keeps tables of their own in the database asks it through a handle that outlives one start of it, and says
  // so when it finds the database gone: the journal is read through from then on, and the handle is no longer handed out.
  const asked: string[] = [];
  let lost = false;
  const db = { query(source: string) { asked.push(source); if (lost) throw new RayError('io', 'connection closed'); return 7; }, commit: 'c0ffee1', build: 'version 1' };
  const third = guarded({ ...serving, served: { ...store, ray: db as never } }, () => Promise.reject(new Error('none')), journal, (line) => logs.push(line), 60_000);
  const handle = third.ray!;
  expect([handle.query('(+ 3 4)'), handle.commit, third.by]).toEqual([7, 'c0ffee1', 'store']);
  lost = true;
  expect(() => handle.query('(+ 3 4)')).toThrow('connection closed');
  expect([third.by, third.ray]).toEqual(['journal', undefined]);
  // Kept from before, it does not reach a database that is not there.
  expect(() => handle.query('(+ 3 4)')).toThrow('the database is not running');
  expect(asked.length).toBe(2);

  // Gone: given up at the first question.
  const second = guarded({ ...serving, served: { ...store, count() { throw new RayError('io', 'connection closed'); } } }, () => Promise.reject(new Error('none')), journal, (line) => logs.push(line), 60_000);
  expect([second.count(), second.by]).toEqual([1, 'journal']);
  expect(logs.at(-1)).toBe('[memory] the database failed, the journal is read through from here on: rayforce: io: connection closed');
});
