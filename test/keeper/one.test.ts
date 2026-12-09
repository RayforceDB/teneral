import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const bash = Bun.which('bash');
const one = join(import.meta.dir, '..', '..', 'one');

/**
 * Run the real install script with only its host probes and Docker replaced. `snap`: the docker on the
 * PATH is a link to a program named snap, as a snap's command is. `state`: what the stand-in says the
 * agent's container is doing; with none there is no container. `files`: files the directory holds besides,
 * as a generation's checkout would.
 */
async function run(docker: string, o: { tty?: boolean; snap?: boolean; args?: string[]; env?: Record<string, string>; state?: string; files?: string[] } = {}): Promise<{ code: number; out: string; calls: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-one-'));
  const script = join(dir, 'one');
  await Bun.write(script, await Bun.file(one).text());
  await Bun.$`chmod +x ${script}`.quiet();
  const bin = join(dir, 'bin');
  const calls = join(dir, 'calls');
  await Bun.$`mkdir -p ${bin}`.quiet();
  writeFileSync(join(dir, '.env'), 'TENERAL_MODEL=test\n');
  for (const file of o.files ?? []) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), '');
  }
  const inspect = o.state === undefined ? 'exit 1' : `case "$*" in *Status*) echo ${o.state} ;; *) echo 0 ;; esac; exit 0`;
  const stand = `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>'${calls}'\ncase "$1 $2" in "container inspect") ${inspect} ;; esac\n${docker}\n`;
  if (o.snap) {
    // What a snap really puts on the PATH: a link, to the one program all snaps are started by.
    await Bun.$`mkdir -p ${join(dir, 'usr', 'bin')}`.quiet();
    writeFileSync(join(dir, 'usr', 'bin', 'snap'), stand, { mode: 0o755 });
    symlinkSync(join(dir, 'usr', 'bin', 'snap'), join(bin, 'docker'));
  } else {
    writeFileSync(join(bin, 'docker'), stand, { mode: 0o755 });
  }
  writeFileSync(join(bin, 'uname'), `#!/usr/bin/env bash\nprintf '%s\\n' '${o.snap ? 'Linux' : 'Darwin'}'\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'mktemp'), `#!/usr/bin/env bash\nprintf '%s\\n' '${dir}/build-output'\n`, { mode: 0o755 });
  // Linux util-linux script supplies a terminal to exercise interactive setup.
  const command = o.tty ? ['script', '-qec', ['./one setup', ...(o.args ?? [])].join(' '), '/dev/null'] : [bash!, script, ...(o.args ?? ['run', 'true'])];
  const child = Bun.spawn(command, {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: dir, ...o.env },
    stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out: stdout + stderr, calls: await Bun.file(calls).text().catch(() => '') };
}

test.skipIf(bash === null)('one warns before running a snap Docker, known by the link a snap puts on the PATH, without weakening the container flags', async () => {
  const r = await run('exit 0', { snap: true });
  expect(r.code).toBe(0);
  expect(r.out.match(/Snap Docker/g)).toHaveLength(1);
  expect(r.out).toContain('AppArmor');
  expect(r.out).toContain('https://github.com/RayforceDB/teneral/issues/11');
  expect(r.calls).toContain('--security-opt no-new-privileges');
});

test.skipIf(bash === null)('one does not claim that a non-snap Docker is affected by the snap issue', async () => {
  const r = await run('exit 0');
  expect(r.code).toBe(0);
  expect(r.out).not.toContain('Snap Docker');
  expect(r.calls).toContain('--security-opt no-new-privileges');
});

test.skipIf(bash === null)('asking what one back would do leaves a running agent running', async () => {
  for (const looking of [['--dry-run'], ['--dry-run', 'abc1234'], ['--list']]) {
    const r = await run('exit 0', { args: ['back', ...looking], state: 'running' });
    expect(r.code).toBe(0);
    const calls = r.calls.split('\n');
    expect(calls.some((c) => c.includes('back.ts') && c.includes(looking[0]!))).toBe(true);
    expect(calls.filter((c) => /^(stop|rm) /.test(c))).toEqual([]);
    expect(calls.filter((c) => c.startsWith('run --detach'))).toEqual([]);
  }
  // Going back for real does stop it, and starts it again.
  const r = await run('exit 0', { args: ['back'], state: 'running' });
  const calls = r.calls.split('\n');
  expect(calls.some((c) => c.startsWith('stop '))).toBe(true);
  expect(calls.some((c) => c.startsWith('run --detach'))).toBe(true);
});

test.skipIf(bash === null)('one offer runs in the image this checkout was told to use, not in another install\'s', async () => {
  const named = await run('exit 0', { args: ['offer', 'list'], env: { ONE_IMAGE: 'dev' } });
  expect(named.code).toBe(0);
  const offer = named.calls.split('\n').find((c) => c.includes('species/offer.ts'))!;
  expect(offer).toContain(' dev bun species/offer.ts list');
  expect(offer).not.toContain(' teneral bun ');
  const plain = await run('exit 0', { args: ['offer', 'list'] });
  expect(plain.calls.split('\n').find((c) => c.includes('species/offer.ts'))).toContain(' teneral bun species/offer.ts list');
});

test('what one prints after a talk client that was cut off turns off every mode that client turns on', async () => {
  const script = await Bun.file(one).text();
  const restore = /^restore_talk\(\) \{ printf '([^']*)'; \}$/m.exec(script)?.[1];
  expect(restore).toBeDefined();
  const screen = await Bun.file(join(import.meta.dir, '..', '..', 'keeper', 'tui', 'screen.ts')).text();
  // The client that draws below the conversation: everything it writes anywhere in its file.
  const inline = screen.slice(screen.indexOf('export class Inline'));
  expect(inline.length).toBeGreaterThan(1000);
  const on = new Set([...inline.matchAll(/\\x1b\[\?(\d+)h/g)].map((m) => m[1]!).filter((mode) => mode !== '25'));
  expect([...on].sort()).toEqual(['1002', '1006', '2004', '2026']);
  for (const mode of on) expect(restore).toContain(`\\033[?${mode}l`);
  // And the cursor, which the client hides, is shown again.
  expect(inline).toContain('\\x1b[?25l');
  expect(restore).toContain('\\033[?25h');
});

// --- ./one reset ---

const sh = (cwd: string, ...cmd: string[]): string => {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@localhost', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@localhost' } });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
};

/** An install as a life leaves it: cloned from a species that has since moved on, with a journal, a soul, a lineage and the credentials it was given. */
async function lived(): Promise<{ dir: string; bin: string; old: string; newest: string }> {
  const base = mkdtempSync(join(tmpdir(), 'teneral-reset-'));
  const species = join(base, 'species');
  await Bun.$`mkdir -p ${species}`.quiet();
  sh(species, 'git', 'init', '-q', '-b', 'main');
  await Bun.write(join(species, 'one'), await Bun.file(one).text());
  await Bun.$`chmod +x ${join(species, 'one')}`.quiet();
  writeFileSync(join(species, '.gitignore'), 'node_modules\nsoul\nmemory\ninbox\n.teneral\n.env\n');
  writeFileSync(join(species, 'code.txt'), 'old\n');
  sh(species, 'git', 'add', '-A');
  sh(species, 'git', 'commit', '-q', '-m', 'seed');
  const dir = join(base, 'morrow');
  sh(base, 'git', 'clone', '-q', species, dir);
  const old = sh(dir, 'git', 'rev-parse', 'HEAD');
  // The species moves on after the clone.
  writeFileSync(join(species, 'code.txt'), 'new\n');
  sh(species, 'git', 'commit', '-q', '-am', 'species: newer code');
  const newest = sh(species, 'git', 'rev-parse', 'HEAD');
  // The life: its own commits on the lineage, in a workspace; what it remembers; what it was given.
  writeFileSync(join(dir, '.env'), 'TENERAL_MODEL=test\nSECRET_KEY=provider-key\n');
  sh(dir, 'git', 'worktree', 'add', '-q', '-b', 'lineage/local', join(dir, '.teneral', 'candidate'), 'HEAD');
  sh(dir, 'git', 'worktree', 'add', '-q', '--detach', join(dir, '.teneral', 'live'), 'HEAD');
  writeFileSync(join(dir, '.teneral', 'candidate', 'mine.txt'), 'a mutation\n');
  sh(join(dir, '.teneral', 'candidate'), 'git', 'add', '-A');
  sh(join(dir, '.teneral', 'candidate'), 'git', 'commit', '-q', '-m', 'lineage: my own change');
  for (const d of ['memory', 'soul', 'inbox', '.teneral/auth', '.teneral/offers', '.teneral/owner', '.teneral/organs', '.teneral/candidate/.teneral']) await Bun.$`mkdir -p ${join(dir, d)}`.quiet();
  writeFileSync(join(dir, 'memory', 'journal.jsonl'), '{"type":"stimulus"}\n');
  writeFileSync(join(dir, 'soul', 'SOUL.md'), '# Morrow\n');
  writeFileSync(join(dir, '.teneral', 'id'), 'the-install-id\n');
  writeFileSync(join(dir, '.teneral', 'state.json'), `{"current":"${old}","previous":null}\n`);
  writeFileSync(join(dir, '.teneral', 'auth', 'github-token'), 'ghp_token\n', { mode: 0o600 });
  writeFileSync(join(dir, '.teneral', 'auth', 'offer-key'), 'signing key\n', { mode: 0o600 });
  writeFileSync(join(dir, '.teneral', 'organs', 'cached'), 'a library\n');
  writeFileSync(join(dir, '.teneral', 'candidate', '.teneral', 'notes.md'), 'not a credential\n', { mode: 0o644 });
  const bin = join(base, 'bin');
  await Bun.$`mkdir -p ${bin}`.quiet();
  // No container exists: every question about one is answered with nothing.
  writeFileSync(join(bin, 'docker'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>'${join(base, 'calls')}'\ncase "$1 $2" in "container inspect") exit 1 ;; esac\nexit 0\n`, { mode: 0o755 });
  return { dir, bin, old, newest };
}

async function reset(l: { dir: string; bin: string }, ...args: string[]): Promise<{ code: number; out: string }> {
  const child = Bun.spawn([bash!, join(l.dir, 'one'), 'reset', ...args], { cwd: l.dir, env: { PATH: `${l.bin}:${process.env.PATH ?? ''}`, HOME: l.dir }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out: stdout + stderr };
}

test.skipIf(bash === null)('one reset moves a life aside and keeps what it was given: the newest code, no journal, no soul, the tokens where they were', async () => {
  const l = await lived();
  const { existsSync, readFileSync, readdirSync } = await import('node:fs');
  // Not at a terminal and not told to: nothing is touched.
  const asked = await reset(l);
  expect(asked.code).toBe(1);
  expect(asked.out).toContain('./one reset --yes does it without asking. Nothing was changed.');
  expect(existsSync(join(l.dir, 'memory', 'journal.jsonl'))).toBe(true);

  const r = await reset(l, '--yes');
  expect(r.out).toContain('./one up begins the new life.');
  expect(r.code).toBe(0);
  // The code is the species' newest.
  expect(sh(l.dir, 'git', 'rev-parse', 'HEAD')).toBe(l.newest);
  expect(readFileSync(join(l.dir, 'code.txt'), 'utf8')).toBe('new\n');
  // What a life made is gone from where a life is lived.
  for (const gone of ['memory', 'soul', 'inbox', '.teneral/state.json', '.teneral/candidate', '.teneral/live', '.teneral/offers', '.teneral/owner']) expect(`${gone}:${existsSync(join(l.dir, gone))}`).toBe(`${gone}:false`);
  expect(sh(l.dir, 'git', 'worktree', 'list').split('\n')).toHaveLength(1);
  expect(sh(l.dir, 'git', 'branch', '--list', 'lineage/local')).toBe('');
  // And is all in the past, the lineage's commits with it.
  const [stamp] = readdirSync(join(l.dir, '.teneral', 'past'));
  const past = join(l.dir, '.teneral', 'past', stamp!);
  expect(readFileSync(join(past, 'memory', 'journal.jsonl'), 'utf8')).toBe('{"type":"stimulus"}\n');
  expect(readFileSync(join(past, 'soul', 'SOUL.md'), 'utf8')).toBe('# Morrow\n');
  expect(existsSync(join(past, 'teneral', 'candidate', 'mine.txt'))).toBe(true);
  expect(existsSync(join(past, 'teneral', 'state.json'))).toBe(true);
  expect(sh(l.dir, 'git', 'log', '-1', '--format=%s', `past/${stamp}`)).toBe('lineage: my own change');
  // What it was given stays: the provider, the sign-ins, the id and the cache.
  expect(readFileSync(join(l.dir, '.env'), 'utf8')).toContain('SECRET_KEY=provider-key');
  expect(readFileSync(join(l.dir, '.teneral', 'auth', 'github-token'), 'utf8')).toBe('ghp_token\n');
  expect(readFileSync(join(l.dir, '.teneral', 'auth', 'offer-key'), 'utf8')).toBe('signing key\n');
  expect(readFileSync(join(l.dir, '.teneral', 'id'), 'utf8')).toBe('the-install-id\n');
  expect(existsSync(join(l.dir, '.teneral', 'organs', 'cached'))).toBe(true);
});

test.skipIf(bash === null)('one reset refuses before it moves anything when the code cannot become the newest, and --keep-code leaves the code alone', async () => {
  const l = await lived();
  const { existsSync } = await import('node:fs');
  writeFileSync(join(l.dir, 'code.txt'), 'edited by hand\n');
  const dirty = await reset(l, '--yes');
  expect(dirty.code).toBe(1);
  expect(dirty.out).toContain('changes that are not committed');
  expect(dirty.out).toContain('Nothing was changed.');
  expect(existsSync(join(l.dir, 'memory', 'journal.jsonl'))).toBe(true);
  expect(existsSync(join(l.dir, '.teneral', 'past'))).toBe(false);

  const kept = await reset(l, '--yes', '--keep-code');
  expect(kept.code).toBe(0);
  expect(kept.out).toContain('the code stays as it is');
  expect(sh(l.dir, 'git', 'rev-parse', 'HEAD')).toBe(l.old);
  expect(existsSync(join(l.dir, 'memory'))).toBe(false);
  expect((await reset(l, '--now')).code).toBe(2);
});

test.skipIf(bash === null)('one reset refuses before it moves anything when a file git does not know stands where the species\' newest code has one', async () => {
  const l = await lived();
  const { existsSync, readFileSync } = await import('node:fs');
  // The species gains a file; here a file of that name lies about, never committed.
  const species = join(l.dir, '..', 'species');
  writeFileSync(join(species, 'notes.txt'), 'the species\' own\n');
  sh(species, 'git', 'add', '-A');
  sh(species, 'git', 'commit', '-q', '-m', 'species: notes');
  writeFileSync(join(l.dir, 'notes.txt'), 'mine, and not committed\n');
  const r = await reset(l, '--yes');
  expect(r.code).toBe(1);
  expect(r.out).toContain('cannot move up to origin/main');
  expect(r.out).toContain('notes.txt');
  expect(r.out).toContain('Nothing was changed.');
  // The life is where it was, whole: nothing was moved aside for a reset that could not be finished.
  expect(existsSync(join(l.dir, 'memory', 'journal.jsonl'))).toBe(true);
  expect(existsSync(join(l.dir, 'soul', 'SOUL.md'))).toBe(true);
  expect(existsSync(join(l.dir, '.teneral', 'past'))).toBe(false);
  expect(existsSync(join(l.dir, '.teneral', 'candidate', 'mine.txt'))).toBe(true);
  expect(sh(l.dir, 'git', 'rev-parse', 'HEAD')).toBe(l.old);
  expect(readFileSync(join(l.dir, 'notes.txt'), 'utf8')).toBe('mine, and not committed\n');
  // With the file out of the way it goes through, to the newest code.
  await Bun.$`rm ${join(l.dir, 'notes.txt')}`.quiet();
  const again = await reset(l, '--yes');
  expect(again.code).toBe(0);
  expect(readFileSync(join(l.dir, 'notes.txt'), 'utf8')).toBe('the species\' own\n');
});

test.skipIf(bash === null)('the agent\'s container is given one port, on the loopback address alone and at a number Docker chooses', async () => {
  const r = await run('exit 0', { args: ['up'], state: 'running' });
  // It is up already here, so nothing is started; the flag is read from the script as a run would give it.
  const text = await Bun.file(one).text();
  expect(text).toContain('page=(--publish "127.0.0.1::$web_port")');
  expect(text.match(/"\$\{cage\[@\]\}" "\$\{page\[@\]\}"/g)).toHaveLength(2);
  // No address but the loopback one is ever published by this script.
  expect([...text.matchAll(/--publish "?([^" ]+)/g)].map((m) => m[1]!.split(':')[0])).toEqual(['127.0.0.1', '127.0.0.1']);
  expect(r.code).toBe(0);
});

test.skipIf(bash === null)('./one web runs the generation\'s own page at the port Docker chose, and says what to do for an agent that has none', async () => {
  const stand = (port: string): string => `case "$1" in
    port) ${port === '' ? 'exit 0' : `echo '127.0.0.1:${port}'; echo '[::1]:${port}'`} ;;
    exec) case "$*" in *"launcher.ts home"*) echo . ;; esac ;;
  esac
  exit 0`;
  const r = await run(stand('49207'), { args: ['web'], state: 'running' });
  expect(r.code).toBe(0);
  expect(r.calls).toContain('port teneral-');
  // First it asks whether the generation has a page at all; then it runs it.
  expect(r.calls).toContain('test -f ./keeper/web/server.ts');
  const exec = r.calls.split('\n').find((line) => line.includes('bun ./keeper/web/server.ts'))!;
  // Told where to listen in the container, and under what address its owner sees it.
  expect(exec).toContain('--env TENERAL_WEB_LISTEN=0.0.0.0:7474 --env TENERAL_WEB_URL=http://127.0.0.1:49207');
  // A page an earlier run left behind holds the port and a secret nobody has: it is ended first.
  expect(r.calls.indexOf("pkill -f bun .*keeper/web/server\\.ts")).toBeGreaterThan(-1);
  expect(r.calls.indexOf('pkill')).toBeLessThan(r.calls.indexOf('bun ./keeper/web/server.ts'));
  // It shows where the agent lives on this machine, not where that is in the container.
  expect(exec).toContain('--env TENERAL_HOST_DIR=');
  expect(exec).toContain('bun ./keeper/web/server.ts');

  const none = await run(stand(''), { args: ['web'], state: 'running' });
  expect(none.code).toBe(1);
  expect(none.out).toContain('This agent was started before its page had a port. ./one down, then ./one up, gives it one');
  // It asked whether there is a page, and ran none.
  expect(none.calls).not.toContain('bun ./keeper/web/server.ts');

  const down = await run('exit 0', { args: ['web'] });
  expect(down.code).toBe(1);
});

test.skipIf(process.platform !== 'linux' || !Bun.which('script') || !bash)('interactive setup warns before a failing first Snap Docker build', async () => {
  const r = await run('echo BUILD_FAILED >&2; exit 1', { snap: true, tty: true });
  expect(r.code).not.toBe(0);
  expect(r.calls).toContain('build --quiet');
  expect(r.out).toMatch(/Snap Docker[\s\S]*BUILD_FAILED/);
});

// What the launcher answers when the current generation has a stem of its own.
const LIVE = 'case "$*" in *"stem/launcher.ts home"*) echo .teneral/live ;; esac; exit 0';
const canAsk = process.platform === 'linux' && Bun.which('script') !== null && bash !== null;

test.skipIf(!canAsk)('a step of the setup is the current generation\'s, so one the species gained since this checkout was taken is there', async () => {
  const r = await run(LIVE, { tty: true, args: ['telegram'], files: ['.teneral/live/keeper/setup.ts'] });
  expect(r.code).toBe(0);
  const setup = r.calls.split('\n').find((c) => c.includes('keeper/setup.ts'))!;
  expect(setup).toContain(' bun .teneral/live/keeper/setup.ts --no-callback');
  expect(setup).toContain(' telegram');
  // The setup writes the configuration and is not given it: asking the launcher is another container's.
  expect(setup).not.toContain('--env-file');
});

test.skipIf(!canAsk)('before a first generation the setup is this checkout\'s, and the launcher is not asked', async () => {
  const r = await run(LIVE, { tty: true });
  expect(r.code).toBe(0);
  expect(r.calls.split('\n').find((c) => c.includes('keeper/setup.ts'))).toContain(' bun keeper/setup.ts --no-callback');
  expect(r.calls).not.toContain('stem/launcher.ts home');
});

test.skipIf(!canAsk)('a generation from before the setup was its own leaves the setup to this checkout', async () => {
  const r = await run(LIVE, { tty: true, files: ['.teneral/live/stem/launcher.ts'] });
  expect(r.calls.split('\n').find((c) => c.includes('keeper/setup.ts'))).toContain(' bun keeper/setup.ts --no-callback');
});

test.skipIf(bash === null)('the offers are the current generation\'s too', async () => {
  const r = await run(LIVE, { args: ['offer', 'list'], files: ['.teneral/live/species/offer.ts'] });
  expect(r.code).toBe(0);
  expect(r.calls.split('\n').find((c) => c.includes('species/offer.ts'))).toContain(' bun .teneral/live/species/offer.ts list');
});

test('the numbers `one` shares with the code are the code\'s: a shell script cannot import them, so they are held to it here', async () => {
  const { NEEDS_CALLBACK } = await import('../../keeper/setup');
  const { CALLBACK_PORT } = await import('../../brain/signin');
  const { LINEAGE_BRANCH } = await import('../../immune/run');
  const text = await Bun.file(one).text();
  expect(text).toContain(`if [ "$status" -eq ${NEEDS_CALLBACK} ]; then`);
  expect(text).toContain(`local port="\${TENERAL_CALLBACK_PORT:-${CALLBACK_PORT}}"`);
  expect(text).toContain(`refs/heads/${LINEAGE_BRANCH};`);
});
