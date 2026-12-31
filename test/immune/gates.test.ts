import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_CHECKS, MEMORY_FILES, STEM_CHECK_GATE, closureAt, dropLeftoverGateTrees, keepsFiles, makeGateTmp, memoryFiles, runGates, startStubProvider, stemDiff, type GateOptions } from '../../immune/gates';
import { git, run } from '../../immune/run';
import { ENGINES_FILE, archivePath, organCache } from '../../immune/organs';
import { importClosure, specifiers } from '../../immune/closure';
import { readResponsesStream } from '../../brain/provider';
import { commitAll, makeLineage, makeRepo, writeFiles } from '../helpers';

const NO_CHECKS: never[] = [];

test('a change inside body/ passes', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'export const a = 1;\n' });
  writeFiles(dir, { 'body/a.ts': 'export const a = 2;\n' });
  const next = commitAll(dir, 'change');
  expect(await runGates(dir, seed, next, NO_CHECKS)).toEqual({ ok: true, gate: 'all', output: '' });
});

/** As a supervisor the launcher started, on an install whose species is its branch `main`. */
const HELD = { outside: { launcher: 1, upstream: 'main' } };

test('a change of the agent\'s own outside the body is refused as not the species\', and is named', async () => {
  const { dir, seed } = makeLineage({ 'stem/k.ts': 'export const k = 1;\n' });
  writeFiles(dir, { 'stem/k.ts': 'export const k = 2;\n' });
  const next = commitAll(dir, 'touch stem');
  const result = await runGates(dir, seed, next, NO_CHECKS, HELD);
  expect(result.ok).toBe(false);
  expect(result.gate).toBe('species');
  expect(result.output).toContain('stem/k.ts');
});

test('moving a file out of the stem is refused: the species still holds it there', async () => {
  const { dir, seed } = makeLineage({ 'stem/k.ts': 'export const k = 1;\n' });
  writeFiles(dir, { 'body/k.ts': 'export const k = 1;\n' });
  rmSync(join(dir, 'stem/k.ts'));
  const next = commitAll(dir, 'move');
  expect((await runGates(dir, seed, next, NO_CHECKS, HELD)).gate).toBe('species');
});

test('a name outside ASCII is matched and reported as it is, not as git quotes it', async () => {
  const { dir, seed } = makeLineage({ 'body/a.ts': 'export const a = 1;\n', 'stem/k.ts': 'export const k = 1;\n' });
  writeFiles(dir, { 'body/é.ts': 'export const e = 1;\n' });
  const allowed = commitAll(dir, 'add body/é.ts');
  expect(await runGates(dir, seed, allowed, NO_CHECKS)).toEqual({ ok: true, gate: 'all', output: '' });

  writeFiles(dir, { 'stem/é.ts': 'export const e = 1;\n' });
  const forbidden = commitAll(dir, 'add stem/é.ts');
  const result = await runGates(dir, seed, forbidden, NO_CHECKS, HELD);
  expect(result.ok).toBe(false);
  expect(result.gate).toBe('species');
  expect(result.output).toContain('stem/é.ts');
  expect(result.output).not.toContain('\\303');
  expect(result.output.split('\n')[0]).not.toContain('"');
});

test('a name that only looks like the body once whitespace is trimmed is held to the species', async () => {
  const spaced = makeLineage({ 'body/a.ts': 'a\n' });
  writeFiles(spaced.dir, { ' body/x.ts': 'x\n' });
  expect((await runGates(spaced.dir, spaced.seed, commitAll(spaced.dir, 'space'), NO_CHECKS, HELD)).gate).toBe('species');

  const tabbed = makeLineage({ 'body/a.ts': 'a\n' });
  writeFiles(tabbed.dir, { '\tBACKLOG.md': 'x\n' });
  expect((await runGates(tabbed.dir, tabbed.seed, commitAll(tabbed.dir, 'tab'), NO_CHECKS, HELD)).gate).toBe('species');
});

test('uncommitted work in the candidate is rejected', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'a\n' });
  writeFiles(dir, { 'body/a.ts': 'b\n' });
  const next = commitAll(dir, 'change');
  writeFiles(dir, { 'body/stray.ts': 'x\n' });
  expect((await runGates(dir, seed, next, NO_CHECKS)).gate).toBe('head');
});

test('a commit other than the checked-out one is rejected', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'a\n' });
  expect((await runGates(dir, seed, '0'.repeat(40), NO_CHECKS)).gate).toBe('head');
});

test('nothing limits the size of body/', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'a\n' });
  writeFiles(dir, { 'body/big.ts': 'x'.repeat(2_000_000) });
  expect(await runGates(dir, seed, commitAll(dir, 'grow'), NO_CHECKS)).toEqual(OK);
});

test('the first failing check is reported with its output', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'a\n' });
  writeFiles(dir, { 'body/a.ts': 'b\n' });
  const next = commitAll(dir, 'change');
  const result = await runGates(dir, seed, next, [
    { gate: 'types', cmd: ['bash', '-c', 'exit 0'] },
    { gate: 'tests', cmd: ['bash', '-c', 'echo boom; exit 1'] },
  ]);
  expect(result.ok).toBe(false);
  expect(result.gate).toBe('tests');
  expect(result.output).toContain('boom');
});

test('a program\'s stdout and stderr are kept apart', async () => {
  const { dir } = makeRepo({ 'body/a.ts': 'a\n' });
  const r = run(['bash', '-c', 'echo out; echo err >&2'], { cwd: dir });
  expect(r.code).toBe(0);
  expect(r.stdout.toString()).toBe('out\n');
  expect(r.stderr).toBe('err\n');
});

test('a warning git prints on stderr is not part of what git returns', async () => {
  const { dir } = makeRepo({ 'body/a.ts': 'a\n' });
  // An alias that runs a shell command stands in for a git command that succeeds with a warning.
  expect(git(dir, '-c', 'alias.warns=!echo body/a.ts; echo "warning: something" >&2', 'warns')).toBe('body/a.ts');
});

test('when git fails, its stderr is in the error', async () => {
  const { dir } = makeRepo({ 'body/a.ts': 'a\n' });
  expect(() => git(dir, 'rev-parse', '--verify', 'no-such-ref')).toThrow(/git rev-parse --verify no-such-ref failed: fatal:/);
});

const OK = { ok: true, gate: 'all', output: '' };

/** Gate checkouts left behind under the repo's .teneral/, and the worktrees git knows about. */
function leftovers(dir: string): { trees: string[]; worktrees: number } {
  const home = join(dir, '.teneral');
  return {
    trees: existsSync(home) ? readdirSync(home).filter((name) => name.startsWith('gate-')) : [],
    worktrees: git(dir, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length,
  };
}

test('checks do not see an ignored file that exists only in the candidate worktree', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'old\n' });
  writeFiles(dir, { 'body/a.ts': 'changed\n' });
  const next = commitAll(dir, 'change');
  // node_modules is ignored, so the candidate still counts as clean.
  writeFiles(dir, { 'body/node_modules/dep.js': 'x\n' });
  expect(git(dir, 'status', '--porcelain')).toBe('');
  expect(await runGates(dir, seed, next, [
    { gate: 'sees-the-commit', cmd: ['bash', '-c', 'grep -q changed body/a.ts'] },
    { gate: 'sees-the-ignored-file', cmd: ['bash', '-c', 'test ! -e body/node_modules/dep.js'] },
  ])).toEqual(OK);
});

test('checks see the committed content of a file edited behind skip-worktree', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'old\n' });
  writeFiles(dir, { 'body/a.ts': 'committed\n' });
  const next = commitAll(dir, 'change');
  git(dir, 'update-index', '--skip-worktree', 'body/a.ts');
  writeFiles(dir, { 'body/a.ts': 'edited behind git\n' });
  expect(git(dir, 'status', '--porcelain')).toBe('');
  expect(await runGates(dir, seed, next, [{ gate: 'content', cmd: ['bash', '-c', 'grep -q committed body/a.ts'] }])).toEqual(OK);
});

test('the checkout the checks ran in is gone afterwards, whether they passed or failed', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'a\n' });
  writeFiles(dir, { 'body/a.ts': 'b\n' });
  const next = commitAll(dir, 'change');

  expect(await runGates(dir, seed, next, [{ gate: 'fine', cmd: ['bash', '-c', 'exit 0'] }])).toEqual(OK);
  expect(leftovers(dir)).toEqual({ trees: [], worktrees: 1 });

  const failed = await runGates(dir, seed, next, [{ gate: 'where', cmd: ['bash', '-c', 'pwd; exit 1'] }]);
  expect(failed.gate).toBe('where');
  expect(failed.output).toContain(join('.teneral', 'gate-'));
  expect(leftovers(dir)).toEqual({ trees: [], worktrees: 1 });
});

test('a checkout left behind by a gate run that was killed does not block the next one', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'a\n' });
  writeFiles(dir, { 'body/a.ts': 'b\n' });
  const next = commitAll(dir, 'change');
  const stale = join(dir, '.teneral', `gate-${next.slice(0, 12)}`);
  git(dir, 'worktree', 'add', '--detach', stale, seed);
  writeFiles(stale, { 'junk.txt': 'x\n' });

  expect(await runGates(dir, seed, next, [{ gate: 'content', cmd: ['bash', '-c', 'grep -q b body/a.ts && test ! -e junk.txt'] }])).toEqual(OK);
  expect(leftovers(dir)).toEqual({ trees: [], worktrees: 1 });
});

test('a symlink committed under body/ is rejected and named', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'a\n' });
  symlinkSync('a.ts', join(dir, 'body/link.ts'));
  const next = commitAll(dir, 'link');
  const result = await runGates(dir, seed, next, NO_CHECKS);
  expect(result.ok).toBe(false);
  expect(result.gate).toBe('body');
  expect(result.output).toContain('body/link.ts');
  expect(result.output).not.toContain('body/a.ts');
});

test('a check does not inherit the environment, only what it needs to run', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'a\n' });
  writeFiles(dir, { 'body/a.ts': 'b\n' });
  const next = commitAll(dir, 'change');
  // The check fails on purpose so that its output, the environment it saw, comes back.
  const result = await runGates(dir, seed, next, [{ gate: 'env', cmd: ['bash', '-c', 'env; exit 1'] }]);
  expect(result.gate).toBe('env');
  const names = result.output.split('\n').filter((line) => line.includes('=')).map((line) => line.slice(0, line.indexOf('=')));
  expect(names).toContain('PATH');
  // PWD, OLDPWD, SHLVL and _ are set by bash itself.
  // TMP, TEMP and GIT_CEILING_DIRECTORIES come with the private temp directory.
  const allowed = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'GIT_CEILING_DIRECTORIES', 'LANG', 'BUN_INSTALL', 'PWD', 'OLDPWD', 'SHLVL', '_', 'RAYFORCE_NO_FSYNC'];
  expect(names.filter((name) => !allowed.includes(name))).toEqual([]);
});

test('a bun test check needs bun\'s own summary, not just exit 0', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'a\n' });
  writeFiles(dir, { 'body/a.ts': 'b\n' });
  const next = commitAll(dir, 'change');
  const check = (script: string) => runGates(dir, seed, next, [{ gate: 'tests-x', cmd: ['bash', '-c', script], bunSummary: true }]);

  const silent = await check('exit 0');
  expect(silent.ok).toBe(false);
  expect(silent.gate).toBe('tests-x');
  expect(silent.output).toContain('summary');

  expect((await check('echo " 3 pass" >&2; echo " 1 fail" >&2; echo "Ran 4 tests across 1 file. [1.00ms]" >&2')).ok).toBe(false);
  expect((await check('echo " 0 pass" >&2; echo " 0 fail" >&2; echo "Ran 0 tests across 0 files. [1.00ms]" >&2')).ok).toBe(false);
  expect(await check('echo " 3 pass" >&2; echo " 0 fail" >&2; echo "Ran 3 tests across 1 file. [1.00ms]" >&2')).toEqual(OK);
  expect(await check('echo " 1 pass" >&2; echo " 0 fail" >&2; echo "Ran 1 test across 1 file. [1.00ms]" >&2')).toEqual(OK);

  // The shape bun really prints, with the optional lines.
  expect(await check('printf "\nnoise\n\n 2 pass\n 1 skip\n 1 todo\n 0 fail\nsnapshots: +1 added\n 3 expect() calls\nRan 4 tests across 2 files. [11.00ms]\n" >&2')).toEqual(OK);
  // Every test skipped: tests were found, none ran.
  expect((await check('printf " 0 pass\n 2 skip\n 0 fail\nRan 2 tests across 1 file. [1.00ms]\n" >&2')).ok).toBe(false);
});

test('a long tests-stem failure keeps the Bun assertion and the final recap', async () => {
  const { dir, seed } = makeRepo({ 'body/live.test.ts': `
    import { expect, test } from 'bun:test';
    test('synthetic transition', () => { expect('waiting').toBe('receiving'); });
    for (let i = 0; i < 250; i++) test('later passing test ' + i, () => {});
  ` });
  const check = (cmd: string[]) => runGates(dir, seed, seed, [{ gate: 'tests-stem', cmd, bunSummary: true }]);
  const r = await check(['bun', 'test', '--parallel', 'body']);
  expect(r).toMatchObject({ ok: false, gate: 'tests-stem' });
  expect(r.output.length).toBeLessThanOrEqual(4000);
  for (const text of ['Expected: "receiving"', 'Received: "waiting"', '(fail) synthetic transition', '250 pass', '1 fail', 'Ran 251 tests']) {
    expect(r.output).toContain(text);
  }
  // An isolated name in the recap isn't an assertion. Keep the ordinary tail instead.
  const end = "\n120 tests failed:\n" + Array.from({ length: 120 }, (_, i) => `(fail) repeated name in a long final recap ${i}\n`).join("") + " 120 fail\n";
  const bare = await check(['bun', '-e', `process.stderr.write('x'.repeat(8000) + ${JSON.stringify(end)}); process.exitCode = 1`]);
  expect(bare.output).toBe(('x'.repeat(4000) + end).slice(-4000));
});

test('a summary counts only on stderr and only as the last thing there', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'a\n' });
  writeFiles(dir, { 'body/a.ts': 'b\n' });
  const next = commitAll(dir, 'change');
  const check = (script: string) => runGates(dir, seed, next, [{ gate: 'tests-x', cmd: ['bash', '-c', script], bunSummary: true }]);
  const summary = 'printf " 3 pass\n 0 fail\nRan 3 tests across 1 file. [1.00ms]\n"';

  expect(await check(`${summary} >&2`)).toEqual(OK);
  // bun prints its summary on stderr; the same words on stdout are something a test printed.
  const onStdout = await check(summary);
  expect(onStdout.ok).toBe(false);
  expect(onStdout.output).toContain('summary');
  // Something after the summary means the run did not end with it.
  expect((await check(`${summary} >&2; echo "and then something else" >&2`)).ok).toBe(false);
  // A failure count from an earlier paragraph does not stand in for the final one.
  expect((await check('printf " 3 pass\n 0 fail\n\nRan 3 tests across 1 file. [1.00ms]\n" >&2')).ok).toBe(false);
});

// The tests below run the real default checks (tsc and bun test) on a small project of the same shape as this one.
const PROJECT = join(import.meta.dir, '../..');
const SLOW = 120_000;

const passing = (name: string, module: string, value: number) => `import { expect, test } from 'bun:test';
import { ${name} } from '../../${module}';
test('${name}', () => { expect(${name}).toBe(${value}); });
`;

/** The smallest body that keeps the stem's contract: says it is ready, answers what is waiting through the endpoint it was given, stays up. */
const MINI_BODY = `import { appendFileSync, readFileSync } from 'node:fs';
const gen = process.env.TENERAL_GEN!;
const journal = process.env.TENERAL_JOURNAL!;
const write = (body: Record<string, unknown>): void => {
  appendFileSync(journal, JSON.stringify({ ...body, v: 1, id: crypto.randomUUID(), ts: new Date().toISOString(), gen }) + '\\n');
};
write({ type: 'generation.ready', commit: gen });
if (readFileSync(journal, 'utf8').includes('"stimulus"')) {
  const res = await fetch(process.env.TENERAL_BASE_URL + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + process.env.TENERAL_API_KEY },
    body: JSON.stringify({ model: process.env.TENERAL_MODEL, messages: [{ role: 'user', content: 'hello' }] }),
  });
  const data = await res.json() as { choices: { message: { content: string } }[] };
  write({ type: 'assistant', text: data.choices[0]!.message.content, toolCalls: [] });
}
setInterval(() => { if (process.uptime() > 120) process.exit(97); }, 1000);
`;

function makeProject(): { dir: string; seed: string } {
  const made = makeRepo({
    'tsconfig.json': readFileSync(join(PROJECT, 'tsconfig.json'), 'utf8'),
    'stem/k.ts': 'export const k: number = 1;\n',
    'test/stem/k.test.ts': passing('k', 'stem/k', 1),
    'body/a.ts': 'export const a: number = 1;\n',
    'body/main.ts': MINI_BODY,
    'test/body/a.test.ts': passing('a', 'body/a', 1),
  });
  symlinkSync(join(PROJECT, 'node_modules'), join(made.dir, 'node_modules'));
  return made;
}

function candidate(files: Record<string, string>, opts: GateOptions = {}) {
  const { dir, seed } = makeProject();
  writeFiles(dir, files);
  return runGates(dir, seed, commitAll(dir, 'candidate'), DEFAULT_CHECKS, opts);
}

test('default checks: a clean candidate passes', async () => {
  expect(await candidate({ 'body/a.ts': 'export const a: number = 2;\n', 'test/body/a.test.ts': passing('a', 'body/a', 2) })).toEqual(OK);
}, SLOW);

test('default checks: a type error fails at types', async () => {
  const result = await candidate({ 'body/a.ts': "export const a: number = 'one';\n" });
  expect(result.ok).toBe(false);
  expect(result.gate).toBe('types');
  expect(result.output).toContain('body/a.ts');
}, SLOW);

test('default checks: a failing body test fails at tests-body', async () => {
  const result = await candidate({ 'test/body/a.test.ts': passing('a', 'body/a', 2) });
  expect(result.ok).toBe(false);
  expect(result.gate).toBe('tests-body');
  expect(result.output).toContain('1 fail');
}, SLOW);

test('default checks: a test file that exits 0 before its failing test runs does not pass', async () => {
  const result = await candidate({
    'test/body/a.test.ts': `import { expect, test } from 'bun:test';
import { a } from '../../body/a';
process.exit(0);
test('a', () => { expect(a).toBe(2); });
`,
  });
  expect(result.ok).toBe(false);
  expect(result.gate).toBe('tests-body');
  expect(result.output).toContain('summary');
}, SLOW);

test('default checks: a candidate with no body tests at all does not pass', async () => {
  const { dir, seed } = makeProject();
  rmSync(join(dir, 'test/body/a.test.ts'));
  const result = await runGates(dir, seed, commitAll(dir, 'no tests'), DEFAULT_CHECKS);
  expect(result.ok).toBe(false);
  expect(result.gate).toBe('tests-body');
  expect(result.output).toContain('did not match any test files');
}, SLOW);

test('default checks: a test file that prints a made-up summary and exits 0 does not pass', async () => {
  const result = await candidate({
    'test/body/a.test.ts': `import { expect, test } from 'bun:test';
import { a } from '../../body/a';
console.log(' 5 pass\\n 0 fail\\n 5 expect() calls\\nRan 5 tests across 1 file. [1.00ms]');
process.exit(0);
test('a', () => { expect(a).toBe(2); });
`,
  });
  expect(result.ok).toBe(false);
  expect(result.gate).toBe('tests-body');
  expect(result.output).toContain('summary');
}, SLOW);

test('default checks: a candidate that type-checks and passes its tests but never becomes ready fails last, at smoke', async () => {
  const result = await candidate({ 'body/main.ts': 'for (;;) { /* alive and useless */ }\n' }, { smokeSilenceMs: 1500, killGraceMs: 200 });
  expect(result.ok).toBe(false);
  expect(result.gate).toBe('smoke');
}, SLOW);

// --- checks can be interrupted, and keep their temp files to themselves ---

const gone = async (pid: number): Promise<boolean> => {
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch { return true; }
    await Bun.sleep(20);
  }
  return false;
};

test('an interrupted gate run stops at once, kills its check and the check\'s children, and leaves no checkout', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'a\n' });
  writeFiles(dir, { 'body/a.ts': 'b\n' });
  const next = commitAll(dir, 'change');
  const pidFile = join(dir, '.teneral', 'child-of-the-check.pid');
  const stop = new AbortController();
  const running = runGates(dir, seed, next, [
    { gate: 'slow', cmd: ['bash', '-c', `sleep 300 & echo $! > ${JSON.stringify(pidFile)}; wait`] },
    { gate: 'never', cmd: ['bash', '-c', 'exit 0'] },
  ], { signal: stop.signal, killGraceMs: 200 });
  // Checkout preparation can take longer than a fixed abort delay. Time shutdown only.
  let child = 0;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const line = readFileSync(pidFile, 'utf8');
      if (/^[1-9]\d*\n$/.test(line)) {
        process.kill(Number(line), 0);
        child = Number(line);
        break;
      }
    } catch { /* not ready */ }
    await Bun.sleep(10);
  }
  const t = Date.now();
  stop.abort();
  const result = await running;
  expect(child).toBeGreaterThan(0);
  expect(Date.now() - t).toBeLessThan(2000);
  expect(result.ok).toBe(false);
  expect(result.gate).toBe('interrupted');
  expect(await gone(child)).toBe(true);
  expect(leftovers(dir)).toEqual({ trees: [], worktrees: 1 });
}, 10_000);

test('a check that ignores SIGTERM is killed after the grace period', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'a\n' });
  writeFiles(dir, { 'body/a.ts': 'b\n' });
  const next = commitAll(dir, 'change');
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 300);
  const t = Date.now();
  const result = await runGates(dir, seed, next, [
    { gate: 'deaf', cmd: ['bash', '-c', 'trap "" TERM; while true; do sleep 0.1; done'] },
  ], { signal: stop.signal, killGraceMs: 200 });
  expect(result.gate).toBe('interrupted');
  expect(Date.now() - t).toBeLessThan(3000);
});

test('what a check writes to its temp directory stays inside the gate checkout and goes with it', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'a\n' });
  writeFiles(dir, { 'body/a.ts': 'b\n' });
  const next = commitAll(dir, 'change');
  const marker = `teneral-leak-${randomUUID()}`;
  // Fails on purpose, so the path it made comes back in the output.
  const result = await runGates(dir, seed, next, [{
    gate: 'tmp',
    cmd: ['bash', '-c', `test "$TMP" = "$TMPDIR" && test "$TEMP" = "$TMPDIR" && mktemp -t ${marker}.XXXXXX && mktemp -d -t ${marker}.XXXXXX; exit 1`],
  }]);
  expect(result.gate).toBe('tmp');
  const made = result.output.trim().split('\n');
  expect(made).toHaveLength(2);
  for (const path of made) {
    expect(path).toContain(join('.teneral', 'gate-'));
    expect(path).toContain(marker);
    expect(existsSync(path)).toBe(false);
  }
  expect(readdirSync(tmpdir()).filter((name) => name.includes(marker))).toEqual([]);
});

test('git run from a check\'s temp directory does not find the repository around it', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'a\n' });
  writeFiles(dir, { 'body/a.ts': 'b\n' });
  const next = commitAll(dir, 'change');
  expect(await runGates(dir, seed, next, [
    { gate: 'in-the-tree', cmd: ['bash', '-c', 'git rev-parse --show-toplevel'] },
    { gate: 'in-its-tmp', cmd: ['bash', '-c', 'cd "$(mktemp -d)" && ! git rev-parse --show-toplevel 2>/dev/null'] },
  ])).toEqual(OK);
});

// --- the smoke gate ---

/** Runs only the smoke gate on a candidate whose body/main.ts is `main`. */
async function smoke(main: string, opts: GateOptions = {}) {
  const { dir, seed } = makeRepo({ 'body/main.ts': MINI_BODY });
  writeFiles(dir, { 'body/main.ts': main });
  const next = commitAll(dir, 'candidate');
  const t = Date.now();
  const result = await runGates(dir, seed, next, [], { smoke: true, smokeSilenceMs: 20_000, killGraceMs: 200, ...opts });
  return { result, dir, ms: Date.now() - t };
}

/** A line for a test body that leaves its pid where the test can read it. */
function pidNote(): { file: string; line: string } {
  const file = join(tmpdir(), `teneral-smoke-pid-${randomUUID()}`);
  return { file, line: `require('node:fs').writeFileSync(${JSON.stringify(file)}, String(process.pid));\n` };
}

test('smoke: a body that becomes ready and answers what is waiting passes, and is stopped afterwards', async () => {
  const note = pidNote();
  const r = await smoke(note.line + MINI_BODY);
  expect(r.result).toEqual(OK);
  expect(await gone(Number(readFileSync(note.file, 'utf8')))).toBe(true);
  expect(leftovers(r.dir)).toEqual({ trees: [], worktrees: 1 });
  rmSync(note.file);
}, SLOW);

test('smoke: a body that spins before it is ready is rejected for not becoming ready', async () => {
  const r = await smoke('for (;;) { /* alive and useless */ }\n', { smokeSilenceMs: 1500 });
  expect(r.result.ok).toBe(false);
  expect(r.result.gate).toBe('smoke');
  expect(r.result.output).toContain('did not journal generation.ready');
  expect(leftovers(r.dir)).toEqual({ trees: [], worktrees: 1 });
}, SLOW);

test('smoke: a body that becomes ready and then never replies is rejected for not replying', async () => {
  const ready = MINI_BODY.slice(0, MINI_BODY.indexOf('if (readFileSync'));
  for (const rest of ['for (;;) { /* spins */ }\n', 'await new Promise(() => {});\n']) {
    const r = await smoke(ready + rest, { smokeSilenceMs: 1500 });
    expect(r.result.ok).toBe(false);
    expect(r.result.gate).toBe('smoke');
    expect(r.result.output).toContain('became ready but did not reply');
    expect(r.result.output).not.toContain('did not journal generation.ready');
  }
}, SLOW);

test('smoke: a body that dies says so at once, with the end of its stderr', async () => {
  const r = await smoke("console.error('SMOKE-STDERR-MARK');\nprocess.exit(3);\n");
  expect(r.result.ok).toBe(false);
  expect(r.result.gate).toBe('smoke');
  expect(r.result.output).toContain('exited with 3');
  expect(r.result.output).toContain('did not journal generation.ready');
  expect(r.result.output).toContain('SMOKE-STDERR-MARK');
  // It did not wait out the 20 s it was given.
  expect(r.ms).toBeLessThan(10_000);
}, SLOW);

test('smoke: a healthy body that ignores SIGTERM still passes and is still killed', async () => {
  const note = pidNote();
  const r = await smoke(`${note.line}process.on('SIGTERM', () => {});\n${MINI_BODY}`);
  expect(r.result).toEqual(OK);
  expect(await gone(Number(readFileSync(note.file, 'utf8')))).toBe(true);
  rmSync(note.file);
}, SLOW);

test('smoke: the body sees a throwaway install and a stub endpoint, not the real ones, and the stub is gone afterwards', async () => {
  const r = await smoke("console.error('ENV=' + JSON.stringify(process.env));\nprocess.exit(1);\n");
  const line = r.result.output.split('\n').find((l) => l.startsWith('ENV='));
  expect(line).toBeDefined();
  const env = JSON.parse(line!.slice(4)) as Record<string, string>;
  const passed = ['PATH', 'HOME', 'LANG', 'BUN_INSTALL', 'TMPDIR', 'TMP', 'TEMP', 'GIT_CEILING_DIRECTORIES', 'RAYFORCE_NO_FSYNC'];
  const set = [
    'TENERAL_GEN', 'TENERAL_JOURNAL', 'TENERAL_WORKSPACE', 'TENERAL_ID', 'TENERAL_INBOX', 'TENERAL_PEERS', 'TENERAL_SOUL',
    'TENERAL_OWNER', 'TENERAL_BASE_URL', 'TENERAL_API_KEY', 'TENERAL_MODEL', 'TENERAL_HEARTBEAT_MINUTES', 'TENERAL_CONTEXT_CHARS',
  ];
  expect(Object.keys(env).filter((name) => !passed.includes(name) && !set.includes(name))).toEqual([]);
  expect(Object.keys(env)).toEqual(expect.arrayContaining(set));
  expect(env.TENERAL_HEARTBEAT_MINUTES).toBe('0');
  expect(env.TENERAL_CONTEXT_CHARS).toBe('100000');
  expect(env.TENERAL_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  expect(env.TENERAL_API_KEY).toBe('smoke');
  // Everything the body is pointed at lies inside the gate checkout, which no longer exists.
  for (const name of ['TENERAL_JOURNAL', 'TENERAL_WORKSPACE', 'TENERAL_INBOX', 'TENERAL_PEERS', 'TENERAL_SOUL', 'TENERAL_OWNER']) {
    expect(env[name]).toContain(join('.teneral', 'gate-'));
    expect(existsSync(env[name]!)).toBe(false);
  }
  await expect(fetch(`${env.TENERAL_BASE_URL}/chat/completions`, { method: 'POST', body: '{}' })).rejects.toThrow();
}, SLOW);

test('smoke: an interrupted smoke run stops the body and reports the interruption', async () => {
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 500);
  const r = await smoke('for (;;) { /* spins */ }\n', { signal: stop.signal });
  expect(r.result.gate).toBe('interrupted');
  expect(r.ms).toBeLessThan(3000);
  expect(leftovers(r.dir)).toEqual({ trees: [], worktrees: 1 });
}, SLOW);

test('the stub endpoint answers a chat-completions request, plain or streamed, and nothing once stopped', async () => {
  const stub = startStubProvider();
  try {
    const ask = (body: unknown) => fetch(`${stub.url}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const plain = await (await ask({ model: 'm', messages: [] })).json() as { choices: { message: { role: string; content: string; tool_calls?: unknown } }[] };
    expect(plain.choices[0]!.message.role).toBe('assistant');
    expect(plain.choices[0]!.message.content.length).toBeGreaterThan(0);
    expect(plain.choices[0]!.message.tool_calls).toBeUndefined();

    const streamed = await ask({ model: 'm', messages: [], stream: true });
    expect(streamed.headers.get('content-type')).toContain('text/event-stream');
    const text = await streamed.text();
    expect(text).toContain('"delta"');
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
  } finally {
    stub.stop();
  }
  await expect(fetch(`${stub.url}/chat/completions`, { method: 'POST', body: '{}' })).rejects.toThrow();
});

test('the stub endpoint takes a request that carries image parts, over either protocol', async () => {
  const stub = startStubProvider();
  const url = `data:image/png;base64,${Buffer.from('\x89PNG\r\n\x1a\n', 'latin1').toString('base64')}`;
  try {
    const post = (path: string, body: unknown) => fetch(`${stub.url}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const chat = await post('/chat/completions', {
      model: 'smoke', messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url } }] }],
    });
    expect(chat.status).toBe(200);
    expect((await chat.json() as { choices: { message: { content: string } }[] }).choices[0]!.message.content.length).toBeGreaterThan(0);
    const responses = await post('/responses', {
      model: 'smoke', store: false, stream: true, reasoning: { summary: 'auto' },
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'what is this?' }, { type: 'input_image', image_url: url }] },
        { type: 'function_call', call_id: 'c1', name: 'look', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'a.png' }, { type: 'input_image', image_url: url }] },
      ],
    });
    expect(responses.status).toBe(200);
    const reply = readResponsesStream(await responses.text());
    expect(reply.text.length).toBeGreaterThan(0);
    // The stub reports a usage, as a provider does, so a candidate's reading of it is tried too.
    expect(reply.usage).toEqual({ input: 0, output: 0 });
  } finally {
    stub.stop();
  }
});

test("the stub endpoint answers an Anthropic Messages request with a text block a Messages body can read", async () => {
  const stub = startStubProvider();
  try {
    const { messagesProvider } = await import("../../brain/provider");
    const ask = messagesProvider({ baseUrl: stub.url, apiKey: "none", model: "smoke" });
    const reply = await ask([{ role: "system", content: "s" }, { role: "user", content: "hello" }], []);
    expect(reply.text.length).toBeGreaterThan(0);
    expect(reply.toolCalls).toEqual([]);
  } finally {
    stub.stop();
  }
});

// --- the smoke gate and the Responses protocol ---

test('the stub endpoint answers a Responses request as an event stream that ends completed', async () => {
  const stub = startStubProvider();
  try {
    const res = await fetch(`${stub.url}/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'smoke', input: [{ role: 'user', content: 'hello' }], store: false, stream: true }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    const events = text.trim().split('\n\n').map((block) => {
      const [event, data] = block.split('\n');
      expect(event).toStartWith('event: ');
      expect(data).toStartWith('data: ');
      const parsed = JSON.parse(data!.slice(6)) as { type: string; response?: { status: string; output: { type: string; content: { type: string; text: string }[] }[] } };
      // Each event is named twice, on its `event:` line and in its data, and the two agree.
      expect(parsed.type).toBe(event!.slice(7));
      return parsed;
    });
    expect(events[0]!.type).toBe('response.created');
    expect(events.map((e) => e.type)).toContain('response.output_item.done');
    const last = events.at(-1)!;
    expect(last.type).toBe('response.completed');
    expect(last.response!.status).toBe('completed');
    expect(last.response!.output[0]!.content[0]!.type).toBe('output_text');
    expect(last.response!.output[0]!.content[0]!.text.length).toBeGreaterThan(0);
    // And the body's own reader takes it: text, and no tool calls, so a turn ends with it.
    const reply = readResponsesStream(text);
    expect(reply.text.length).toBeGreaterThan(0);
    expect(reply.toolCalls).toEqual([]);
  } finally {
    stub.stop();
  }
});

test('smoke: run for a sign-in provider, the body is told the provider, handed a dummy token, and not told where sign-ins are kept', async () => {
  const r = await smoke("console.error('ENV=' + JSON.stringify(process.env));\nprocess.exit(1);\n", { provider: 'chatgpt' });
  const env = JSON.parse(r.result.output.split('\n').find((l) => l.startsWith('ENV='))!.slice(4)) as Record<string, string>;
  expect(env.TENERAL_PROVIDER).toBe('chatgpt');
  expect(env.TENERAL_API_KEY).toBe('smoke');
  expect(env.TENERAL_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  expect('TENERAL_AUTH' in env).toBe(false);
  expect(JSON.stringify(env)).not.toContain(join('.teneral', 'auth'));
}, SLOW);

// --- the memory's exam ---

/**
 * A journal with thirty questions, each answered by one event, and the result the running
 * generation last scored; and a candidate's `brain/exam.ts` that answers the first `right` of
 * them rightly. The candidate only answers; the gate counts.
 */
function examined(right: number, heldPassed: number): { journal: string; examiner: string } {
  const dir = join(tmpdir(), `teneral-exam-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  const journal = join(dir, 'journal.jsonl');
  const line = (body: object, i: number): string => `${JSON.stringify({ v: 1, id: `x${i}`, ts: '2026-11-14T10:00:00.000Z', gen: 'g', ...body })}\n`;
  const lines = Array.from({ length: 30 }, (_, i) => line({ type: 'note', kind: 'memory.exam.v1', data: { question: `question ${i}`, events: [`answer-${i}`] } }, i));
  const score = { questions: 30, passed: heldPassed, nearness: 1 };
  lines.push(line({ type: 'note', kind: 'memory.exam.result.v1', data: { recall: score, plain: score, told: score, written: true } }, 99));
  writeFileSync(journal, lines.join(''));
  const examiner = `const [journal, asked, answers] = process.argv.slice(3);
const questions = (await Bun.file(asked).text()).split('\\n').filter((l) => l !== '').map((l) => JSON.parse(l).question);
await Bun.write(answers, JSON.stringify(questions.map((q, i) => (i < ${right} ? ['answer-' + q.split(' ')[1]] : ['somewhere-else']))));
`;
  return { journal, examiner };
}

test('a mutation that changes the memory and remembers worse than the running generation is refused, with the two scores of the same exam', async () => {
  // The generation running finds 29 of 30, asked now; the gate asks it in a checkout of its own commit.
  const running = examined(29, 29);
  const { dir, seed } = makeRepo({ 'brain/exam.ts': running.examiner, 'brain/recall.ts': 'export const a = 1;\n' });
  writeFiles(dir, { 'brain/exam.ts': examined(20, 29).examiner, 'brain/recall.ts': 'export const a = 2;\n' });
  const result = await runGates(dir, seed, commitAll(dir, 'a cleverer recall'), NO_CHECKS, { journal: running.journal });
  expect(result).toMatchObject({ ok: false, gate: 'memory' });
  expect(result.output).toContain('of 30 questions the candidate finds the answer to 20 (67%), and the generation running finds the answer to 29 of the same questions (97%), asked now of the same journal');
  // Nothing of the checkout the gate made for the generation running is left.
  expect(readdirSync(join(dir, '.teneral')).filter((name) => name.startsWith('gate-'))).toEqual([]);
});

test('what the running generation scored on another day is no measure: a candidate that finds what it finds today passes, and one that finds less does not', async () => {
  // The running generation scored 29 of 30 when it last sat the exam; asked today, on today's journal, it finds 20.
  const running = examined(20, 29);
  const { dir, seed } = makeRepo({ 'brain/exam.ts': running.examiner, 'brain/recall.ts': 'export const a = 1;\n' });
  // A candidate that finds the same 20 is no worse, though 20 is far below the 29 of that other day.
  writeFiles(dir, { 'brain/recall.ts': 'export const a = 2;\n' });
  expect(await runGates(dir, seed, commitAll(dir, 'the same memory, moved'), NO_CHECKS, { journal: running.journal })).toEqual({ ok: true, gate: 'all', output: '' });
  // One that finds 10 of them is worse, and is told so against today's score, not the old one.
  writeFiles(dir, { 'brain/exam.ts': examined(10, 29).examiner, 'brain/recall.ts': 'export const a = 3;\n' });
  const result = await runGates(dir, seed, commitAll(dir, 'a worse recall'), NO_CHECKS, { journal: running.journal });
  expect(result).toMatchObject({ ok: false, gate: 'memory' });
  expect(result.output).toContain('of 30 questions the candidate finds the answer to 10 (33%), and the generation running finds the answer to 20 of the same questions (67%), asked now of the same journal');
});

test('where the generation running gives no answers of its own there is nothing to hold a candidate against, and its memory is taken', async () => {
  const { journal } = examined(20, 29);
  // The generation running has an exam that fails; the candidate mends it.
  const { dir, seed } = makeRepo({ 'brain/exam.ts': 'process.exit(1);\n', 'brain/recall.ts': 'export const a = 1;\n' });
  writeFiles(dir, { 'brain/exam.ts': examined(5, 29).examiner, 'brain/recall.ts': 'export const a = 2;\n' });
  expect(await runGates(dir, seed, commitAll(dir, 'an exam that answers'), NO_CHECKS, { journal })).toEqual({ ok: true, gate: 'all', output: '' });
});

test('a candidate is asked again with its questions left out of the journal: finding worse unaided is refused though the keys hide it', async () => {
  const dir0 = join(tmpdir(), `teneral-exam-${randomUUID()}`);
  mkdirSync(dir0, { recursive: true });
  const journal = join(dir0, 'journal.jsonl');
  const ids = Array.from({ length: 120 }, (_, i) => `h${i}`);
  const line = (id: string, body: object): string => `${JSON.stringify({ v: 1, id, ts: '2026-11-14T10:00:00.000Z', gen: 'g', ...body })}\n`;
  const all = { questions: 120, passed: 120, nearness: 1 };
  writeFileSync(journal, [
    ...ids.map((id) => line(id, { type: 'note', kind: 'memory.exam.v1', data: { question: `question ${id}`, events: [`answer-${id}`] } })),
    line('result', { type: 'note', kind: 'memory.exam.result.v1', data: { recall: all, plain: all, told: all, written: true} }),
  ].join(''));
  // The candidate finds every question that is written in the journal, and misses four once none is.
  const examiner = (missed: string[]): string => `const [journal, asked, answers] = process.argv.slice(3);
const questions = (await Bun.file(asked).text()).split('\\n').filter((l) => l !== '').map((l) => JSON.parse(l).question);
const missed = (await Bun.file(journal).text()).includes('memory.exam.v1') ? [] : ${JSON.stringify(missed)};
await Bun.write(answers, JSON.stringify(questions.map((q) => (missed.includes(q.split(' ')[1]) ? ['somewhere-else'] : ['answer-' + q.split(' ')[1]]))));
`;
  // The generation running finds them all.
  const { dir, seed } = makeRepo({ 'brain/exam.ts': examiner([]), 'brain/recall.ts': 'export const a = 1;\n' });
  writeFiles(dir, { 'brain/exam.ts': examiner(ids.slice(0, 4)), 'brain/recall.ts': 'export const a = 2;\n' });
  const result = await runGates(dir, seed, commitAll(dir, 'keys only'), NO_CHECKS, { journal });
  expect(result).toMatchObject({ ok: false, gate: 'memory' });
  expect(result.output).toContain('with its 120 questions left out of the journal the candidate finds the answer to 116 (97%), and the generation running finds 120 (100%)');
  // Two of 120 is within the slack, and passes.
  writeFiles(dir, { 'brain/exam.ts': examiner(ids.slice(0, 2)), 'brain/recall.ts': 'export const a = 3;\n' });
  expect(await runGates(dir, seed, commitAll(dir, 'two missed'), NO_CHECKS, { journal })).toEqual({ ok: true, gate: 'all', output: '' });
});

test('one that remembers as well passes, and so does one a question short of it', async () => {
  for (const right of [29, 30]) {
    const { journal, examiner } = examined(right, 30);
    const { dir, seed } = makeRepo({ 'brain/exam.ts': examiner, 'brain/recall.ts': 'export const a = 1;\n' });
    writeFiles(dir, { 'brain/recall.ts': 'export const a = 2;\n' });
    expect(await runGates(dir, seed, commitAll(dir, 'change'), NO_CHECKS, { journal })).toEqual({ ok: true, gate: 'all', output: '' });
  }
  // What a candidate was given is a copy: the journal itself is as it was.
});

test('a mutation that leaves the memory as it is sits no exam, however badly it would do', async () => {
  const { journal, examiner } = examined(0, 30);
  const { dir, seed } = makeRepo({ 'brain/exam.ts': examiner, 'body/a.ts': 'export const a = 1;\n' });
  writeFiles(dir, { 'body/a.ts': 'export const a = 2;\n' });
  expect(await runGates(dir, seed, commitAll(dir, 'change'), NO_CHECKS, { journal })).toEqual({ ok: true, gate: 'all', output: '' });
});

test('a candidate that changes the memory and cannot be examined is refused; with nothing yet to hold it against, it passes', async () => {
  const { journal } = examined(0, 30);
  const { dir, seed } = makeRepo({ 'brain/recall.ts': 'export const a = 1;\n' });
  writeFiles(dir, { 'brain/recall.ts': 'export const a = 2;\n' });
  const next = commitAll(dir, 'change');
  const result = await runGates(dir, seed, next, NO_CHECKS, { journal });
  expect(result).toMatchObject({ ok: false, gate: 'memory' });
  expect(result.output).toContain('a memory that cannot be examined is not taken');
  // A journal in which no exam was ever sat, and one that does not exist.
  const fresh = join(tmpdir(), `teneral-exam-${randomUUID()}.jsonl`);
  writeFileSync(fresh, '');
  expect(await runGates(dir, seed, next, NO_CHECKS, { journal: fresh })).toMatchObject({ ok: true });
  expect(await runGates(dir, seed, next, NO_CHECKS, { journal: join(tmpdir(), 'teneral-no-such-journal') })).toMatchObject({ ok: true });
});

test('a candidate that gives no answers fails its exam', async () => {
  const { journal } = examined(0, 30);
  const { dir, seed } = makeRepo({ 'brain/exam.ts': 'process.exit(3);\n', 'brain/recall.ts': 'export const a = 1;\n' });
  writeFiles(dir, { 'brain/recall.ts': 'export const a = 2;\n' });
  const result = await runGates(dir, seed, commitAll(dir, 'change'), NO_CHECKS, { journal });
  expect(result).toMatchObject({ ok: false, gate: 'memory' });
  expect(result.output).toContain('gave no answers');
});

test('what a gate run started does not outlive the run: killed outright in the middle of a check, it leaves nothing running', async () => {
  const { dir, seed } = makeLineage({ 'body/a.ts': 'export const a = 1;\n' });
  writeFiles(dir, { 'body/a.ts': 'export const a = 2;\n' });
  const next = commitAll(dir, 'next');
  const pidFile = join(dir, '..', `left-${randomUUID()}.pid`);
  // A gate run in a process of its own, whose one check starts something in a group of its own, as `bun test --parallel` does, writes where that is and stays.
  const script = `import { runGates } from ${JSON.stringify(resolve(import.meta.dir, '../../immune/gates.ts'))};\n`
    + `await runGates(${JSON.stringify(dir)}, ${JSON.stringify(seed)}, ${JSON.stringify(next)}, [{ gate: 'stays', cmd: ['bash', '-c', 'set -m; sleep 300 & echo $! > ${pidFile}; wait'] }]);\n`;
  const runner = Bun.spawn([process.execPath, '-e', script], { stdout: 'ignore', stderr: 'ignore' });
  const until = async (what: () => boolean, ms: number) => { const end = Date.now() + ms; while (!what() && Date.now() < end) await new Promise((r) => setTimeout(r, 50)); return what(); };
  expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', 30_000)).toBe(true);
  const left = Number(readFileSync(pidFile, 'utf8').trim());
  const alive = () => { try { process.kill(left, 0); return true; } catch { return false; } };
  expect(alive()).toBe(true);
  // As a time limit does it: no signal the run could act on.
  runner.kill('SIGKILL');
  await runner.exited;
  expect(await until(() => !alive(), 10_000)).toBe(true);
  rmSync(pidFile, { force: true });
}, SLOW);

// --- what a program is made of, read from a commit ---

test('what a file loads is read from its words: imports and exports that load a module, never one that only names a type', () => {
  expect(specifiers(`
import a from './a';
import { b, type B } from "../b";
import type { C } from './c';
import type D from './d';
import * as e from './e';
import './f';
export { g } from './g';
export * from './h';
export type { I } from './i';
import {
  j,
  k,
} from './jk';
const l = await import('./l');
const m = require('./m');
import fs from 'node:fs';
import type from './named-type';
`).sort()).toEqual(['../b', './a', './e', './f', './g', './h', './jk', './l', './m', './named-type', 'node:fs']);
});

test('the closure of a file is itself and everything it loads through relative imports, by the endings a runtime tries; what is not there is no part of it', () => {
  const files: Record<string, string> = {
    'stem/main.ts': "import { p } from '../brain/providers';\nimport data from './launch.json';\nimport { x } from '../keeper/tui';\nimport { gone } from './gone';\nimport 'left-pad';\n",
    'stem/launch.json': '{ "launcher": 2 }',
    'brain/providers.ts': "import { t } from '../body/text';\nimport { p } from './providers';\n",
    'body/text.ts': "import { out } from '../../outside';\n",
    'keeper/tui/index.ts': 'export const x = 1;\n',
    'brain/unrelated.ts': 'export const u = 1;\n',
  };
  const read = (path: string): string | null => files[path] ?? null;
  expect(importClosure(['stem/main.ts'], read)).toEqual(['body/text.ts', 'brain/providers.ts', 'keeper/tui/index.ts', 'stem/launch.json', 'stem/main.ts']);
  expect(importClosure(['nowhere.ts'], read)).toEqual([]);
});

test('the files the memory is made of are whatever the exam of either commit loads, beside the list: a file the list does not know is examined all the same', async () => {
  const { journal, examiner } = examined(20, 29);
  const { dir, seed } = makeRepo({ 'brain/exam.ts': `import './vectors';\n${examiner}`, 'brain/vectors.ts': 'export const near = 1;\n', 'brain/apart.ts': 'export const a = 1;\n' });
  expect(MEMORY_FILES).not.toContain('brain/vectors.ts');
  // Not loaded by the exam and not on the list: no part of the memory, and not examined.
  writeFiles(dir, { 'brain/apart.ts': 'export const a = 2;\n' });
  const apart = commitAll(dir, 'beside the memory');
  expect(await runGates(dir, seed, apart, NO_CHECKS, { journal })).toEqual({ ok: true, gate: 'all', output: '' });
  // Loaded by the exam: the candidate sits it, and this one finds 10 of 30 where the generation running finds 20.
  writeFiles(dir, { 'brain/vectors.ts': 'export const near = 2;\n', 'brain/exam.ts': `import './vectors';\n${examined(10, 29).examiner}` });
  const next = commitAll(dir, 'the vectors');
  expect(memoryFiles(dir, apart, next)).toContain('brain/vectors.ts');
  expect(closureAt(dir, next, ['brain/exam.ts'])).toEqual(['brain/exam.ts', 'brain/vectors.ts']);
  expect(await runGates(dir, apart, next, NO_CHECKS, { journal })).toMatchObject({ ok: false, gate: 'memory' });
});

test('the seed\'s own stem loads files the agent changes on its own word, and a change to one of them is a change of stem', () => {
  const root = resolve(import.meta.dir, '..', '..');
  const made = closureAt(root, 'HEAD', ['stem/main.ts']);
  expect(made).toContain('stem/supervisor.ts');
  expect(made).toContain('immune/gates.ts');
  // Why the rule is there: these are free paths, and the stem cannot start without them.
  expect(made).toContain('brain/providers.ts');
  expect(made).toContain('brain/journal.ts');
  expect(stemDiff(root, 'HEAD', 'HEAD')).toEqual([]);
});

// --- the stem of a candidate is started as far as a start goes ---

/** A stem that can be asked to show it loads, as the seed's can: `rest` is what it does when asked. */
const CHECKED_STEM = (rest: string) => `if (process.argv[2] === '--check') {\n${rest}\n}\nthrow new Error('this test never supervises');\n`;

test('a candidate whose stem does not load is refused at its own gate, with what it said; one that loads passes', async () => {
  const run = async (main: string) => {
    const { dir, seed } = makeRepo({ 'body/a.ts': 'export const a = 1;\n', 'stem/main.ts': main });
    writeFiles(dir, { 'body/a.ts': 'export const a = 2;\n' });
    return runGates(dir, seed, commitAll(dir, 'the body alone'), NO_CHECKS, { stemCheck: true, killGraceMs: 200 });
  };
  expect(await run(CHECKED_STEM('process.exit(0);'))).toEqual({ ok: true, gate: 'all', output: '' });
  // What it is given: the provider's shape with nothing real in it, an install that is not there, and no more of the stem's environment than a check has.
  const sees = await run(CHECKED_STEM("const e = process.env; process.exit(e.TENERAL_API_KEY === 'smoke' && e.TENERAL_MODEL === 'smoke' && e.TENERAL_ROOT.includes('.smoke') && e.TENERAL_OWNER === undefined ? 0 : 5);"));
  expect(sees).toEqual({ ok: true, gate: 'all', output: '' });
  const broken = await run(CHECKED_STEM("console.error('STEM-CHECK-MARK: providerFor is not a function'); process.exit(1);"));
  expect(broken).toMatchObject({ ok: false, gate: STEM_CHECK_GATE });
  expect(broken.fault).toBeUndefined();
  expect(broken.output).toContain('STEM-CHECK-MARK');
  expect(broken.output).toContain('bun stem/main.ts --check');
  // Every stem is asked: one that does not know the question fails at it.
  expect(await run("throw new Error('started');\n")).toMatchObject({ ok: false, gate: STEM_CHECK_GATE });
}, 60_000);

test('the seed\'s own stem shows that it loads, with the owner\'s commands, and changes nothing', () => {
  const root = resolve(import.meta.dir, '..', '..');
  const home = join(tmpdir(), `teneral-stem-check-${randomUUID()}`);
  const r = run(['bun', 'stem/main.ts', '--check'], { cwd: root, timeoutMs: 120_000, env: {
    PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TENERAL_ROOT: home, TENERAL_BASE_URL: 'http://127.0.0.1:9/v1', TENERAL_API_KEY: 'smoke', TENERAL_MODEL: 'smoke',
  } });
  expect(r.stdout.toString() + r.stderr).toBe('');
  expect(r.code).toBe(0);
  expect(existsSync(home)).toBe(false);
});

// --- a gate run that could not be made ---

test('a gate run that could not be made says so apart from a verdict: git that fails is a fault, a candidate that is not what was asked for is not', async () => {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'export const a = 1;\n' });
  writeFiles(dir, { 'body/a.ts': 'export const a = 2;\n' });
  const next = commitAll(dir, 'change');
  // A commit git does not have to compare with.
  expect(await runGates(dir, 'f'.repeat(40), next, NO_CHECKS)).toMatchObject({ ok: false, gate: 'git', fault: true });
  expect((await runGates(dir, seed, 'e'.repeat(40), NO_CHECKS)).fault).toBeUndefined();
});

test('the checks get their temp directory in the checkout, and in the machine\'s own where only that keeps files apart and closed', () => {
  const root = join(tmpdir(), `teneral-gate-tmp-${randomUUID()}`);
  const tree = join(root, '.teneral', 'gate-0123456789ab');
  mkdirSync(tree, { recursive: true });
  try {
    expect(makeGateTmp(tree, () => true)).toBe(join(tree, '.tmp'));
    // Neither is any good (a Mac with no container): nothing is won by going elsewhere.
    expect(makeGateTmp(tree, () => false)).toBe(join(tree, '.tmp'));
    const outside = makeGateTmp(tree, (dir) => !dir.startsWith(root));
    expect(outside.startsWith(root)).toBe(false);
    expect(dirname(outside)).toBe(tmpdir());
    expect(statSync(outside).mode & 0o777).toBe(0o700);
    writeFileSync(join(outside, 'left'), '');
    chmodSync(outside, 0o500);
    // A gate run that was killed left both behind: the record says which checkout it was for, so the next one finds it.
    expect(dropLeftoverGateTrees(root)).toEqual(['gate-0123456789ab']);
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(tree)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('whether a disk keeps files apart and closed is found by trying, and nothing is left of the try', () => {
  const dir = join(tmpdir(), `teneral-gate-disk-${randomUUID()}`);
  mkdirSync(dir);
  try {
    writeFileSync(join(dir, 'case'), '');
    const apart = !existsSync(join(dir, 'CASE'));
    expect(keepsFiles(dir)).toBe(apart);
    expect(readdirSync(dir)).toEqual(['case']);
    expect(keepsFiles(join(dir, 'not-there'))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Keep the checkout and the child's entire machine temp directory in one disposable repo.
function gateTmpFixture() {
  const { dir, seed } = makeRepo({ 'body/a.ts': 'old\n' });
  writeFiles(dir, { 'body/a.ts': 'changed\n' });
  const next = commitAll(dir, 'change');
  const home = join(git(dir, 'rev-parse', '--show-toplevel'), '.teneral');
  const machine = join(home, 'machine');
  mkdirSync(machine, { recursive: true });
  const name = `gate-${next.slice(0, 12)}`;
  const tree = join(home, name);
  const outside = join(machine, `teneral-${name}-${createHash('sha256').update(tree).digest('hex').slice(0, 12)}`);
  function check(setup = '') {
    const script = `
      ${setup}
      const { runGates } = await import(${JSON.stringify(join(PROJECT, 'immune/gates.ts'))});
      const result = await runGates(${JSON.stringify(dir)}, ${JSON.stringify(seed)}, ${JSON.stringify(next)},
        [{ gate: 'inside', cmd: ['bash', '-c', 'test "$TMPDIR" = "$PWD/.tmp"'] }]);
      console.log(JSON.stringify(result));
    `;
    const child = run([process.execPath, '-e', script], { env: { ...process.env, TMPDIR: machine } });
    expect(child.code, child.stderr).toBe(0);
    return JSON.parse(child.stdout.toString());
  }
  return { dir, tree, outside, check };
}

test('an in-checkout gate temp leaves an unrelated preexisting external directory alone', () => {
  const { dir, outside, check } = gateTmpFixture();
  try {
    mkdirSync(outside);
    const sentinel = join(outside, 'unrelated');
    writeFileSync(sentinel, 'keep me');
    expect(check()).toEqual(OK);
    expect(existsSync(sentinel)).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe('keep me');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('external gate temp mkdir failure unwinds the checkout and its git registration', () => {
  const { dir, tree, check } = gateTmpFixture();
  try {
    // Simulate an unsuitable checkout and a failed private allocation after worktree add.
    const result = check(`
      import { mock } from 'bun:test';
      import * as fs from 'node:fs';
      const make = fs.mkdtempSync;
      mock.module('node:fs', () => ({ ...fs, mkdtempSync(prefix, ...args) {
        if (prefix === ${JSON.stringify(join(tree, '.disk-'))}) {
          throw new Error('checkout disk probe failed');
        }
        if (prefix.includes("/teneral-gate-")) throw new Error("external allocation failed");
        return make(prefix, ...args);
      } }));
    `);
    expect(result).toMatchObject({ ok: false, fault: true });
    expect(result.output).toContain('external allocation failed');
    expect(leftovers(dir)).toEqual({ trees: [], worktrees: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stale cleanup leaves a replacement without the original ownership witness alone', () => {
  const { dir, tree } = gateTmpFixture();
  mkdirSync(tree);
  const outside = makeGateTmp(tree, (path) => path !== tree);
  try {
    rmSync(outside, { recursive: true });
    mkdirSync(outside);
    const sentinel = join(outside, 'unrelated');
    writeFileSync(sentinel, 'keep me');
    dropLeftoverGateTrees(dir);
    expect(readFileSync(sentinel, 'utf8')).toBe('keep me');
  } finally {
    rmSync(outside, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const damage of ['partial', 'permissions', 'missing witness']) {
  test(`an unverifiable gate allocation (${damage}) cannot reserve the next gate slot`, () => {
    const { dir, tree } = gateTmpFixture();
    mkdirSync(tree);
    const allocate = () => makeGateTmp(tree, (path) => path !== tree);
    const outside = allocate();
    let next: string | undefined;
    try {
      const record = join(dirname(tree), readdirSync(dirname(tree)).find(name => name.endsWith('.json'))!);
      if (damage === 'partial') writeFileSync(record, '');
      else if (damage === 'permissions') chmodSync(record, 0o666);
      else rmSync(join(outside, '.teneral-gate-owner'));
      dropLeftoverGateTrees(dir);
      expect(existsSync(outside)).toBe(true);
      mkdirSync(tree);
      next = allocate();
      expect(next).not.toBe(outside);
      dropLeftoverGateTrees(dir);
      expect(existsSync(next)).toBe(false);
    } finally {
      for (const path of [dir, outside, next]) if (path) rmSync(path, { recursive: true, force: true });
    }
  });
}

test('cleanup under another temp root preserves evidence for the original root', () => {
  const { dir, tree } = gateTmpFixture();
  mkdirSync(tree);
  const outside = makeGateTmp(tree, path => path !== tree);
  try {
    const child = run([process.execPath, '-e', `
      const { dropLeftoverGateTrees } = await import(${JSON.stringify(join(PROJECT, 'immune/gates.ts'))});
      dropLeftoverGateTrees(${JSON.stringify(dir)});
    `], { env: { ...process.env, TMPDIR: join(dirname(tree), 'machine') } });
    expect(child.code, child.stderr).toBe(0);
    expect(existsSync(outside)).toBe(true);
    expect(existsSync(tree)).toBe(false);
    dropLeftoverGateTrees(dir);
    expect(existsSync(outside)).toBe(false);
  } finally {
    rmSync(outside, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the two sittings of a generation go side by side, each with its journal in a directory of its own, and the running generation sits after the candidate', async () => {
  const { journal } = examined(30, 30);
  const log = join(tmpdir(), `teneral-exam-log-${randomUUID()}.jsonl`);
  // Each waits until another has begun, a while at most: one after the other, the first would wait in vain.
  const examiner = (who: string): string => `import { appendFileSync, readFileSync } from 'node:fs';
const [journal, asked, answers] = process.argv.slice(3);
const log = ${JSON.stringify(log)}, say = (what) => appendFileSync(log, JSON.stringify({ who: '${who}', what, journal }) + '\\n');
const begun = () => readFileSync(log, 'utf8').split('\\n').filter((l) => l.includes('"who":"${who}"') && l.includes('"begun"')).length;
say('begun');
for (let i = 0; i < 400 && begun() < 2; i++) await Bun.sleep(25);
say(begun() < 2 ? 'alone' : 'beside');
const n = (await Bun.file(asked).text()).trim().split('\\n').length;
await Bun.write(answers, JSON.stringify(Array.from({ length: n }, (_, i) => ['answer-' + i])));
say('done');
process.exit(0);
`;
  const { dir, seed } = makeRepo({ 'brain/exam.ts': examiner('running'), 'brain/recall.ts': 'export const a = 1;\n' });
  writeFiles(dir, { 'brain/exam.ts': examiner('candidate'), 'brain/recall.ts': 'export const a = 2;\n' });
  expect(await runGates(dir, seed, commitAll(dir, 'another memory'), NO_CHECKS, { journal })).toEqual({ ok: true, gate: 'all', output: '' });
  const said = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { who: string; what: string; journal: string });
  expect(said.filter((s) => s.what === 'beside')).toHaveLength(4);
  expect(new Set(said.map((s) => dirname(s.journal))).size).toBe(4);
  expect(said.findLastIndex((s) => s.who === 'candidate')).toBeLessThan(said.findIndex((s) => s.who === 'running'));
});

/** Puts an engine whose one file says `version` in the cache of `root`, and gives the text of the file that pins it. */
function enginePinned(root: string, version: string, cached = true): string {
  const from = join(tmpdir(), `teneral-engine-${randomUUID()}`);
  mkdirSync(join(from, 'rf'), { recursive: true });
  writeFileSync(join(from, 'rf', 'version'), version);
  run(['tar', '-czf', join(from, 'rf.tar.gz'), '-C', from, 'rf'], { cwd: from });
  const bytes = readFileSync(join(from, 'rf.tar.gz')), sha256 = createHash('sha256').update(bytes).digest('hex');
  mkdirSync(organCache(root).archives, { recursive: true });
  if (cached) writeFileSync(archivePath(root, sha256), bytes);
  return JSON.stringify({ rayforce: { url: `https://example.org/rf-${version}.tar.gz`, sha256, dir: 'rf' } });
}

test.each([
  ['another engine than the candidate', 'pinned', ['B', 'B', 'A', 'A']],
  ['no engine at all', 'none', ['B', 'B', 'none', 'none']],
  ['an engine that is no longer to be had', 'gone', ['B', 'B', 'none', 'none']],
  ['an engine it can give no answers with', 'broken', ['B', 'B', 'A', 'A', 'none', 'none']],
])('the generation running sits its exam with what it pins itself: %s', async (_what, kind, expected) => {
  const { journal } = examined(30, 30);
  const log = join(tmpdir(), `teneral-exam-log-${randomUUID()}`);
  /** Says which engine it was given, and finds the first `right`; with engine A it fails when that one is `broken`. */
  const examiner = (right: number): string => `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const at = (process.env.TENERAL_ORGANS ?? '/nowhere') + '/rayforce/version';
const version = existsSync(at) ? readFileSync(at, 'utf8') : 'none';
appendFileSync(${JSON.stringify(log)}, version + '\\n');
if (version === 'A' && ${kind === 'broken'}) process.exit(1);
const [journal, asked, answers] = process.argv.slice(3);
const n = (await Bun.file(asked).text()).trim().split('\\n').length;
await Bun.write(answers, JSON.stringify(Array.from({ length: n }, (_, i) => [i < ${right} ? 'answer-' + i : 'elsewhere'])));
`;
  const { dir } = makeRepo({ 'brain/exam.ts': examiner(30), 'brain/recall.ts': 'export const a = 1;\n' });
  if (kind !== 'none') writeFiles(dir, { [ENGINES_FILE]: enginePinned(dir, 'A', kind !== 'gone') });
  else writeFiles(dir, { 'brain/other.ts': 'export {};\n' });
  const from = commitAll(dir, 'what runs');
  writeFiles(dir, { 'brain/exam.ts': examiner(10), 'brain/recall.ts': 'export const a = 2;\n', [ENGINES_FILE]: enginePinned(dir, 'B') });
  const result = await runGates(dir, from, commitAll(dir, 'another memory and engine'), NO_CHECKS, { journal });
  expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(expected);
  // Whatever it could be asked with, it was asked, and the worse memory is held to it.
  expect(result).toMatchObject({ ok: false, gate: 'memory' });
  expect(result.output).toContain('the generation running finds the answer to 30 of the same questions');
});

test.each([
  ['the journal as it is only', 'full', 1],
  ['the journal without the questions only', 'bare', 1],
  ['neither, and leaves its journal cut short and answers half written', 'spoils', 2],
])('with the engine it pins the generation running fails at %s: that sitting is held again with the journal alone, afresh, and the other is kept', async (_what, fails, again) => {
  const { journal } = examined(30, 30);
  // Something besides the questions, so that the journal without them is one too.
  writeFileSync(journal, readFileSync(journal, 'utf8') + Array.from({ length: 5 }, (_, i) => `${JSON.stringify({ v: 1, id: `said${i}`, ts: '2026-11-14T10:00:00.000Z', gen: 'g', type: 'stimulus', source: 'terminal', text: `line ${i}` })}\n`).join(''));
  const log = join(tmpdir(), `teneral-exam-log-${randomUUID()}`);
  /** Finds `right` in the whole journal and `unaided` in the one without the questions. */
  const examiner = (who: string, right: number, unaided: number): string => `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const [journal, asked, answers] = process.argv.slice(3);
const text = readFileSync(journal, 'utf8'), bare = !text.includes('memory.exam.v1');
const engine = existsSync((process.env.TENERAL_ORGANS ?? '/nowhere') + '/rayforce/version');
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ who: '${who}', bare, engine, whole: text.includes('said4'), stale: existsSync(answers) }) + '\\n');
if ('${who}' === 'running' && engine && '${fails}' === 'spoils') { writeFileSync(journal, ''); writeFileSync(answers, '[["answ'); process.exit(1); }
if ('${who}' === 'running' && engine && (bare ? 'bare' : 'full') === '${fails}') process.exit(1);
const n = (await Bun.file(asked).text()).trim().split('\\n').length;
await Bun.write(answers, JSON.stringify(Array.from({ length: n }, (_, i) => [i < (bare ? ${unaided} : ${right}) ? 'answer-' + i : 'elsewhere'])));
`;
  const { dir } = makeRepo({ 'brain/exam.ts': examiner('running', 30, 30), 'brain/recall.ts': 'export const a = 1;\n' });
  writeFiles(dir, { [ENGINES_FILE]: enginePinned(dir, 'A') });
  const from = commitAll(dir, 'what runs');
  const bad = fails === 'full' ? examiner('candidate', 0, 30) : examiner('candidate', 30, 0);
  writeFiles(dir, { 'brain/exam.ts': bad, 'brain/recall.ts': 'export const a = 2;\n' });
  const result = await runGates(dir, from, commitAll(dir, 'another memory'), NO_CHECKS, { journal });
  // What it finds none of is what the running generation could not answer at first: held to it all the same.
  expect(result).toMatchObject({ ok: false, gate: 'memory' });
  expect(result.output).toContain(fails === 'full' ? 'remembers worse' : 'finds worse what it was not told the answer to');
  const sat = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { who: string; bare: boolean; engine: boolean; whole: boolean; stale: boolean });
  const second = sat.filter((s) => s.who === 'running' && !s.engine);
  expect(second).toHaveLength(again);
  if (again === 1) expect(second[0]!.bare).toBe(fails === 'bare');
  expect(sat.every((s) => s.whole && !s.stale)).toBe(true);
});

test('a generation running that answers only without the questions still holds the candidate to that', async () => {
  const { journal } = examined(30, 30);
  const examiner = (who: string, unaided: number): string => `const [journal, asked, answers] = process.argv.slice(3);
const bare = !(await Bun.file(journal).text()).includes('memory.exam.v1');
if ('${who}' === 'running' && !bare) process.exit(1);
await Bun.write(answers, JSON.stringify(Array.from({ length: 30 }, (_, i) => [!bare || i < ${unaided} ? 'answer-' + i : 'elsewhere'])));
`;
  const { dir, seed } = makeRepo({ 'brain/exam.ts': examiner('running', 30), 'brain/recall.ts': 'export const a = 1;\n' });
  writeFiles(dir, { 'brain/exam.ts': examiner('candidate', 0), 'brain/recall.ts': 'export const a = 2;\n' });
  const result = await runGates(dir, seed, commitAll(dir, 'worse unaided'), NO_CHECKS, { journal });
  expect(result).toMatchObject({ ok: false, gate: 'memory' });
});
