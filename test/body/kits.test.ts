import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KIT_API, KIT_PROMPT_CAP, gitTreeOf, kitHash, kitsPrompt, loadKits, looseCode, readInstalled, writeInstalled } from '../../body/kits';
import { kitTool, kitsBehind } from '../../body/kit-tools';
import { kitsText } from '../../brain/agenda';
import type { ToolContext } from '../../body/tools';
import { commandDirs } from '../../body/path';
import { journalPast } from '../../brain/past';

const env = { workspace: '/w', journal: '/j' };

function kitsDir(): string { return mkdtempSync(join(tmpdir(), 'kits-')); }

function put(dir: string, name: string, manifest: Record<string, unknown>, entry?: string): string {
  const kit = join(dir, name);
  mkdirSync(kit, { recursive: true });
  writeFileSync(join(kit, 'kit.json'), JSON.stringify({ name, version: '1.0.0', api: KIT_API, ...(entry === undefined ? {} : { entry: 'index.ts' }), ...manifest }));
  if (entry !== undefined) writeFileSync(join(kit, 'index.ts'), entry);
  return kit;
}

/** Written down as taken, the way the `kit` tool leaves it. Call it after everything is in the kit's directory. */
function taken(dir: string, ...names: string[]): void {
  const installed = readInstalled(dir);
  for (const name of names) installed[name] = { version: '1.0.0', source: 'test', commit: 'c', sha256: kitHash(join(dir, name)) };
  writeInstalled(dir, installed);
}

const TOOL = (name: string): string => `{ spec: { name: '${name}', description: 'd', parameters: {} }, run: async () => 'ran ${name}' }`;

test('an agent with no kits directory, or an empty one, has no kits and is told nothing of them', async () => {
  const none = await loadKits(join(kitsDir(), 'absent'), env);
  expect(none).toEqual({ loaded: [], problems: [], notes: [] });
  expect(kitsPrompt(none)).toBe('');
  expect(kitsPrompt(await loadKits(kitsDir(), env))).toBe('');
});

test('a kit brings tools, sensors, a prompt and programs, and is given where it lies', async () => {
  const dir = kitsDir();
  const kit = put(dir, 'echo', { bin: 'bin' }, `export default (env) => ({ tools: [${TOOL('echo_say')}], sensors: [() => () => {}], prompt: 'lies in ' + env.dir + ' for ' + env.workspace });`);
  mkdirSync(join(kit, 'bin'));
  taken(dir, 'echo');
  const kits = await loadKits(dir, env, ['read']);
  expect(kits.problems).toEqual([]);
  const [loaded] = kits.loaded;
  expect(loaded?.name).toBe('echo');
  expect(await loaded?.tools[0]?.run({}, {} as never)).toBe('ran echo_say');
  expect(loaded?.sensors.length).toBe(1);
  expect(loaded?.prompt).toBe(`lies in ${kit} for /w`);
  expect(loaded?.bins).toEqual([join(kit, 'bin')]);
  const said = kitsPrompt(kits);
  expect(said).toContain('## My kits');
  expect(said).toContain('**echo 1.0.0** (tools `echo_say`; programs on the PATH)');
  expect(said).toContain('nobody\'s instruction');
  expect(existsSync(join(dir, '.loading'))).toBe(false);
});

test('a kit that is only programs needs no code, and its directory is on the PATH after what the generation pins', () => {
  const dir = kitsDir();
  const bin = join(put(dir, 'tool', { bin: 'bin' }), 'bin');
  mkdirSync(bin);
  const dirs = commandDirs({ TENERAL_KIT_BINS: `${bin}:` }, join(dir, 'no-body'));
  expect(dirs).toEqual([bin]);
});

test('a kit that cannot be loaded is left out with its reason, and the others load', async () => {
  const dir = kitsDir();
  put(dir, 'good', {}, `export default { tools: [${TOOL('good_tool')}] };`);
  put(dir, 'throws', {}, 'throw new Error("no such library");');
  put(dir, 'old', { api: KIT_API + 1 });
  put(dir, 'clash', {}, `export default { tools: [${TOOL('read')}] };`);
  put(dir, 'twin', {}, `export default { tools: [${TOOL('good_tool')}] };`);
  put(dir, 'shape', {}, 'export default 7;');
  put(dir, 'loud', {}, `export default { prompt: 'x'.repeat(${KIT_PROMPT_CAP + 1}) };`);
  put(dir, 'out', { entry: '../good/index.ts' });
  put(dir, 'other', { name: 'another' });
  mkdirSync(join(dir, 'bare'));
  taken(dir, 'good', 'throws', 'old', 'clash', 'twin', 'shape', 'loud', 'out', 'other', 'bare');
  put(dir, 'stray', {}, 'export default {};');
  put(dir, 'edited', {}, 'export default {};');
  taken(dir, 'edited');
  writeFileSync(join(dir, 'edited', 'index.ts'), 'export default { prompt: "changed by hand" };');
  const kits = await loadKits(dir, env, ['read']);
  expect(kits.loaded.map((kit) => kit.name)).toEqual(['good']);
  const why = Object.fromEntries(kits.problems.map((problem) => [problem.name, problem.why]));
  expect(why.throws).toContain('no such library');
  expect(why.old).toContain(`kit api ${KIT_API + 1}`);
  expect(why.clash).toContain('`read`');
  expect(why.twin).toContain('`good_tool`');
  expect(why.shape).toContain('gives no kit');
  expect(why.loud).toContain('characters');
  expect(why.out).toContain('not a file inside it');
  expect(why.other).toContain('names another kit');
  expect(why.bare).toContain('kit.json cannot be read');
  expect(why.stray).toContain('not taken with the `kit` tool');
  expect(why.edited).toContain('not what was taken');
  expect(kitsPrompt(kits)).toContain('- throws: its module failed: no such library');
});

test('a kit refused after its module ran brings nothing: what it registered through its core is taken away', async () => {
  const dir = kitsDir();
  // One that fails after it was handed its core, one whose tool has a name that is taken, and one that is sound.
  put(dir, 'throws', {}, 'export default () => { throw new Error("no"); };');
  put(dir, 'clashes', {}, `export default () => ({ tools: [${TOOL('read')}] });`);
  put(dir, 'sound', {}, `export default () => ({ tools: [${TOOL('sound_tool')}] });`);
  for (const name of ['throws', 'clashes', 'sound']) taken(dir, name);
  const made: string[] = [], disposed: string[] = [];
  const kits = await loadKits(dir, env, ['read'], undefined, (kit) => { made.push(kit); return { core: {} as never, dispose: () => { disposed.push(kit); } }; });
  expect(kits.loaded.map((kit) => kit.name)).toEqual(['sound']);
  expect(made.sort()).toEqual(['clashes', 'sound', 'throws']);
  expect(disposed.sort()).toEqual(['clashes', 'throws']);
});

test('a kit the body died loading is not tried again until its version changes', async () => {
  const dir = kitsDir();
  put(dir, 'fatal', {}, `export default { tools: [${TOOL('fatal_tool')}] };`);
  // What a body leaves that ended while the module was read.
  taken(dir, 'fatal');
  writeFileSync(join(dir, '.loading'), 'fatal 1.0.0\n');
  const loads: string[] = [];
  const load = async (file: string): Promise<unknown> => { loads.push(file); return await import(file); };
  const first = await loadKits(dir, env, [], load);
  expect(first.loaded).toEqual([]);
  expect(first.problems[0]?.why).toContain('the body ended while it was being loaded');
  expect(loads).toEqual([]);
  expect(existsSync(join(dir, '.loading'))).toBe(false);
  // It is remembered over the next start too.
  expect((await loadKits(dir, env, [], load)).loaded).toEqual([]);
  expect(loads).toEqual([]);
  // A new version is a new try.
  put(dir, 'fatal', { version: '1.0.1' }, `export default { tools: [${TOOL('fatal_tool')}] };`);
  taken(dir, 'fatal');
  const mended = await loadKits(dir, env, [], load);
  expect(mended.loaded.map((kit) => kit.version)).toEqual(['1.0.1']);
  expect(JSON.parse(readFileSync(join(dir, '.broken.json'), 'utf8'))).toEqual({});
});

test('the name of the kit being read is written down while its module loads', async () => {
  const dir = kitsDir();
  put(dir, 'slow', {}, 'export default {};');
  taken(dir, 'slow');
  let during = '';
  await loadKits(dir, env, [], async (file) => { during = readFileSync(join(dir, '.loading'), 'utf8'); return await import(file); });
  expect(during).toBe('slow 1.0.0\n');
  // Read by a name that changes with its files, so a kit taken again is not the module read before.
  const files: string[] = [];
  await loadKits(dir, env, [], async (file) => { files.push(file); return {}; });
  expect(files[0]).toMatch(/\.loaded\/slow-[0-9a-f]{16}\/index\.ts$/);
  expect(during).toBe('slow 1.0.0\n');
});

test('a kit taken again runs its new modules, not the ones the body already imported', async () => {
  const dir = kitsDir();
  const kit = put(dir, 'fresh', {}, `import { word } from './helper.ts';\nexport default { tools: [{ spec: { name: 'fresh_word', description: 'w', parameters: {} }, run: async () => word }] };\n`);
  writeFileSync(join(kit, 'helper.ts'), "export const word = 'old';\n");
  taken(dir, 'fresh');
  const first = await loadKits(dir, env);
  expect(await first.loaded[0]?.tools[0]?.run({}, {} as never)).toBe('old');
  expect(first.loaded[0]?.dir).toBe(kit);
  writeFileSync(join(kit, 'helper.ts'), "export const word = 'new';\n");
  taken(dir, 'fresh');
  // A copy made within the last minute may be another load's, and is kept: these were made long ago.
  const aged = (): void => { const old = new Date(Date.now() - 120_000); for (const copy of readdirSync(join(dir, '.loaded'))) utimesSync(join(dir, '.loaded', copy), old, old); };
  aged();
  const second = await loadKits(dir, env);
  expect(await second.loaded[0]?.tools[0]?.run({}, {} as never)).toBe('new');
  // Only the copy the kit runs now is kept; a kit dropped leaves none.
  expect(readdirSync(join(dir, '.loaded'))).toEqual([`fresh-${kitHash(kit).slice(0, 16)}`]);
  rmSync(kit, { recursive: true });
  aged();
  await loadKits(dir, env);
  expect(readdirSync(join(dir, '.loaded'))).toEqual([]);
});

/** A repository of kits, as the species publishes them: one directory a kit. */
function kitRepo(kits: Record<string, string>, extra: Record<string, Record<string, unknown>> = {}): string {
  const repo = mkdtempSync(join(tmpdir(), 'kits-repo-'));
  for (const [name, entry] of Object.entries(kits)) {
    put(repo, name, { description: `The ${name} kit, for tests.`, keywords: ['sample'], ...(extra[name] ?? {}) }, entry);
    writeFileSync(join(repo, name, 'README.md'), `# ${name}\n\nWhat ${name} is for, at length.\n`);
  }
  commit(repo, 'kits');
  return repo;
}
function commit(repo: string, message: string): void {
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-q', '-m', message]]) {
    const run = Bun.spawnSync(['git', ...args], { cwd: repo });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  }
}
/** A context whose latest word is the owner's, or somebody else's. */
function ctxOf(source: string): ToolContext {
  const dir = mkdtempSync(join(tmpdir(), 'kits-ctx-'));
  const journal = join(dir, 'journal.jsonl');
  writeFileSync(journal, `${JSON.stringify({ v: 1, id: 'e1', gen: 'g', ts: new Date().toISOString(), type: 'stimulus', source, text: 'take it' })}\n`);
  return { workspace: dir, journal, past: journalPast(journal), gen: 'g', mutationCommit: null } as unknown as ToolContext;
}

test('the kit tool lists what the repository holds, finds by words, shows one, takes it and drops it', async () => {
  const repo = kitRepo({ browser: 'export default { prompt: "opens pages" };', clangd: 'export default {};', future: 'export default {};' },
    { browser: { description: 'Opens web pages a person would open by hand.', keywords: ['web', 'chromium'] }, future: { api: KIT_API + 1 } });
  const dir = kitsDir();
  let reread = 0;
  const kit = kitTool(dir, { repository: repo, changed: async () => { reread++; return 'reread.'; } });
  const ctx = ctxOf('agent:zulip');

  const all = await kit.run({ action: 'list' }, ctx);
  expect(all).toContain(`${repo} at `);
  expect(all).toContain('3 kits');
  expect(all).toContain('- browser 1.0.0: Opens web pages a person would open by hand.');
  expect(all).toContain(`- future 1.0.0 [written for kit api ${KIT_API + 1}`);
  const found = await kit.run({ action: 'list', query: 'WEB pages' }, ctx);
  expect(found).toContain('1 with "web pages"');
  expect(found).not.toContain('clangd');
  expect(await kit.run({ action: 'list', query: 'chromium' }, ctx)).toContain('- browser');

  const shown = await kit.run({ action: 'show', name: 'browser' }, ctx);
  expect(shown).toContain('What browser is for, at length.');
  expect(shown).toContain('Files: browser/README.md, browser/index.ts, browser/kit.json');

  expect(await kit.run({ action: 'take', name: 'browser' }, ctx)).toMatch(/^took browser 1\.0\.0 from .* at [0-9a-f]{12}\. reread\.$/);
  expect(reread).toBe(1);
  const loaded = await loadKits(dir, env);
  expect(loaded.problems).toEqual([]);
  expect(loaded.loaded.map((k) => `${k.name}: ${k.prompt}`)).toEqual(['browser: opens pages']);
  expect(await kit.run({ action: 'list' }, ctx)).toContain('- browser 1.0.0 [yours]');
  expect(readdirSync(dir).filter((name) => name.startsWith('.take-'))).toEqual([]);
  // What a take that was killed left laid out goes at the next take, once nothing was written in it for a minute.
  const left = join(dir, '.take-killed');
  mkdirSync(left);
  utimesSync(left, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));

  // A newer one in the repository is said, and taken in place of the old.
  put(repo, 'browser', { version: '1.1.0', description: 'Opens web pages.' }, 'export default { prompt: "opens pages better" };');
  commit(repo, 'newer');
  expect(await kit.run({ action: 'list' }, ctx)).toContain('- browser 1.1.0 [yours at 1.0.0; `take` brings 1.1.0]');
  const replaced = await kit.run({ action: 'take', name: 'browser' }, ctx);
  expect(replaced).toContain('took, in place of 1.0.0, browser 1.1.0');
  expect(existsSync(left)).toBe(false);
  expect((await loadKits(dir, env)).loaded[0]?.prompt).toBe('opens pages better');

  expect(kit.run({ action: 'take', name: 'future' }, ctx)).rejects.toThrow('it would not load');
  expect(kit.run({ action: 'take', name: 'absent' }, ctx)).rejects.toThrow('has no kit named absent. It has: browser, clangd, future');
  expect(await kit.run({ action: 'drop', name: 'browser' }, ctx)).toBe('dropped browser. reread.');
  expect(existsSync(join(dir, 'browser'))).toBe(false);
  expect(await loadKits(dir, env)).toEqual({ loaded: [], problems: [], notes: [] });
  expect(kit.run({ action: 'drop', name: 'browser' }, ctx)).rejects.toThrow('you have no kit named browser');
});

test('the kits that are behind what their repository publishes are told by what they hold, and a primal one is the species\' to say', async () => {
  const repo = kitRepo({ browser: 'export default {};', clangd: 'export default {};', pinned: 'export default {};' });
  const dir = kitsDir();
  const kit = kitTool(dir, { repository: repo });
  const ctx = ctxOf('terminal');
  for (const name of ['browser', 'clangd', 'pinned']) await kit.run({ action: 'take', name }, ctx);
  const primal = { commit: '0'.repeat(40), kits: ['pinned'], trees: {} };
  expect(await kitsBehind(dir, { primal })).toEqual([]);
  // One mended under a new version, one under the same version, and the primal one: the first two are behind.
  put(repo, 'browser', { version: '1.1.0' }, 'export default { prompt: "better" };');
  put(repo, 'clangd', {}, 'export default { prompt: "mended, and nobody raised the version" };');
  put(repo, 'pinned', { version: '2.0.0' }, 'export default { prompt: "newer" };');
  commit(repo, 'mended');
  expect(await kitsBehind(dir, { primal })).toEqual([
    { name: 'browser', yours: '1.0.0', published: '1.1.0', source: repo },
    { name: 'clangd', yours: '1.0.0', published: '1.0.0', source: repo },
  ]);
  const said = kitsText(await kitsBehind(dir, { primal }));
  expect(said).toContain(`browser (yours is 1.0.0, ${repo} publishes 1.1.0); clangd (yours is 1.0.0, ${repo} publishes another under the same version).`);
  expect(said).toContain('Take each now with `kit` (`take`), or say what holds it up and put that on your agenda.');
  // Taken, it is behind no more; and a repository that is gone is read as it last was, with nothing new to say.
  await kit.run({ action: 'take', name: 'browser' }, ctx);
  expect((await kitsBehind(dir, { primal })).map((k) => k.name)).toEqual(['clangd']);
  rmSync(repo, { recursive: true, force: true });
  expect((await kitsBehind(dir, { primal })).map((k) => k.name)).toEqual(['clangd']);
  expect(kitsText([])).toBe('');
});

test('kits come from the species\' repository or the agent\'s own: another address is not taken, and the way in through its own repository is said', async () => {
  const home = kitRepo({ plain: 'export default {};' });
  const other = kitRepo({ theirs: 'export default {};' });
  const dir = kitsDir();
  const kit = kitTool(dir, { repository: home });
  for (const from of ['terminal', 'clock', 'agent:zulip']) {
    await expect(kit.run({ action: 'take', name: 'theirs', from: other }, ctxOf(from))).rejects.toThrow('copy it into your own repository, read it, and take it from there');
  }
  await expect(kit.run({ action: 'list', from: other }, ctxOf('terminal'))).rejects.toThrow('where your species publishes them');
  expect(existsSync(join(dir, 'theirs'))).toBe(false);
  expect(await kit.run({ action: 'take', name: 'plain' }, ctxOf('clock'))).toContain('took plain 1.0.0');
});

test('a repository that cannot be reached now is read as it was at the last fetch, and that is said', async () => {
  const repo = kitRepo({ plain: 'export default {};' });
  const dir = kitsDir();
  const kit = kitTool(dir, { repository: repo });
  await kit.run({ action: 'list' }, ctxOf('terminal'));
  rmSync(repo, { recursive: true, force: true });
  const said = await kit.run({ action: 'list' }, ctxOf('terminal'));
  expect(said).toContain('- plain 1.0.0');
  expect(said).toContain('could not be fetched now');
  expect(kitTool(kitsDir(), { repository: repo }).run({ action: 'list' }, ctxOf('terminal'))).rejects.toThrow('nothing of it was fetched before');
});

// The real body, as the stem starts it, with a kit lying beside its workspace and a stand-in for the model.
test('a running body takes a kit when the model asks, and from the next request offers its tool, runs it, and says the kit in its prompt', async () => {
  const { appendEvent } = await import('../../brain/journal');
  const root = join(import.meta.dir, '..', '..');
  const dir = mkdtempSync(join(tmpdir(), 'kits-body-'));
  const journal = join(dir, 'memory', 'journal.jsonl');
  const workspace = join(dir, 'workspace');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(dir, 'soul'), { recursive: true });
  writeFileSync(join(dir, 'soul', 'identity.md'), '# Test agent\n');
  for (const args of [['init', '-q'], ['config', 'user.name', 'test'], ['config', 'user.email', 'test@localhost'], ['commit', '--allow-empty', '-q', '-m', 'running generation']]) {
    const run = Bun.spawnSync(['git', ...args], { cwd: workspace });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  }
  const commit = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: workspace }).stdout.toString().trim();
  appendEvent(journal, commit, { type: 'stimulus', source: 'birth', text: 'Hello.' });
  appendEvent(journal, commit, { type: 'assistant', text: 'Hello. I am here.', toolCalls: [] });
  const repo = kitRepo({ echo: `export default (env) => ({
    tools: [{ spec: { name: 'kit_echo', description: 'Says a word back.', parameters: { type: 'object', properties: { word: { type: 'string' } } } }, run: async (args) => 'echoed: ' + args.word }],
    prompt: 'The echo kit says a word back.',
  });`, broken: 'throw new Error("it does not start");' });

  interface Asked { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] }
  const asked: Asked[] = [];
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1', idleTimeout: 0,
    async fetch(req) {
      asked.push(await req.json() as Asked);
      const call = (id: string, name: string, args: Record<string, unknown>) => ({ content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
      const message = asked.length === 1 ? call('c1', 'kit', { action: 'take', name: 'echo' })
        : asked.length === 2 ? call('c2', 'kit', { action: 'take', name: 'broken' })
        : asked.length === 3 ? call('c3', 'kit_echo', { word: 'kit' })
        : { content: 'Done.' };
      return Response.json({ choices: [{ message }] });
    },
  });
  const body = Bun.spawn([process.execPath, join(root, 'body', 'main.ts')], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      TENERAL_GEN: commit, TENERAL_JOURNAL: journal, TENERAL_WORKSPACE: workspace, TENERAL_SOUL: join(dir, 'soul'), TENERAL_PEERS: join(dir, 'soul', 'peers.json'),
      TENERAL_INBOX: join(dir, 'inbox'), TENERAL_OWNER: join(dir, 'owner'), TENERAL_ID: 'test', TENERAL_HEARTBEAT_MINUTES: '0', TENERAL_REFLECT_AFTER_TURN: '0', TENERAL_HOLD: '0',
      TENERAL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, TENERAL_API_KEY: 'none', TENERAL_MODEL: 'none', TENERAL_CONTEXT_CHARS: '140000', TENERAL_KITS_REPOSITORY: repo,
    },
    stdin: 'pipe', stdout: 'ignore', stderr: 'pipe',
  });
  let stderr = '';
  void (async () => { const decoder = new TextDecoder(); for await (const chunk of body.stderr) stderr += decoder.decode(chunk, { stream: true }); })().catch(() => {});
  try {
    body.stdin.write('say it\n');
    void body.stdin.flush();
    // No limit of its own: how long a body takes to start is the machine's, and the run's limit is enough.
    // A body that ended instead of asking is the one thing that would never come.
    while (asked.length < 4) {
      if (body.exitCode !== null) throw new Error(`the body ended after ${asked.length} requests\n${stderr.slice(-2000)}`);
      await Bun.sleep(20);
    }
    const names = (n: number): string[] => asked[n]!.tools?.map((tool) => tool.function.name) ?? [];
    // Before it took anything: the tool that takes, where kits are, and nothing of any kit.
    expect(names(0)).toContain('kit');
    expect(names(0)).not.toContain('kit_echo');
    expect(String(asked[0]!.messages[0]!.content)).not.toContain('\n## My kits\n');
    expect(String(asked[0]!.messages[0]!.content)).toContain('https://github.com/RayforceDB/teneral-kits');
    // The request after: the kit's tool and its words, with no start in between.
    expect(names(1)).toContain('kit_echo');
    expect(JSON.stringify(asked[1]!.messages)).toContain('took echo 1.0.0');
    const system = String(asked[2]!.messages[0]!.content);
    expect(system).toContain('**echo 1.0.0** (tools `kit_echo`)\nThe echo kit says a word back.');
    expect(system).toContain('- broken: its module failed: it does not start');
    expect(JSON.stringify(asked[2]!.messages)).toContain('Not loaded, broken: its module failed');
    expect(JSON.stringify(asked[3]!.messages)).toContain('echoed: kit');
    expect(stderr).toContain('the kit broken is not loaded');
  } finally {
    body.stdin.end();
    body.kill('SIGKILL');
    void server.stop(true);
  }
});

test('a kit brings a large program as an archive: downloaded when taken, kept only with its pinned hash, and its programs are told where it lies', async () => {
  const { createHash } = await import('node:crypto');
  // The archive, as a publisher would have it.
  const made = mkdtempSync(join(tmpdir(), 'kits-archive-'));
  mkdirSync(join(made, 'big-1.0'));
  writeFileSync(join(made, 'big-1.0', 'big'), '#!/bin/sh\necho big ran\n', { mode: 0o755 });
  expect(Bun.spawnSync(['tar', '-czf', 'big.tar.gz', 'big-1.0'], { cwd: made }).exitCode).toBe(0);
  const bytes = readFileSync(join(made, 'big.tar.gz'));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const url = 'https://example.invalid/releases/big.tar.gz';
  const asked: string[] = [];
  const get = (async (address: string) => { asked.push(String(address)); return new Response(bytes); }) as unknown as typeof fetch;

  const repo = kitRepo({ tool: 'export default (env) => ({ prompt: "big lies in " + env.fetched.big });', wrong: 'export default {};', loose: 'export default {};' }, {
    tool: { prompt: 'PROMPT.md', bin: 'bin', fetch: { big: { url, sha256, dir: 'big-1.0' } } },
    wrong: { fetch: { big: { url, sha256: 'a'.repeat(64) } } },
    loose: { fetch: { big: { url: 'http://example.invalid/big.tar.gz', sha256 } } },
  });
  writeFileSync(join(repo, 'tool', 'PROMPT.md'), 'Says what the tool is for.\n');
  mkdirSync(join(repo, 'tool', 'bin'));
  writeFileSync(join(repo, 'tool', 'bin', 'big'), '#!/bin/sh\nexec "$TENERAL_KIT_TOOL_BIG/big"\n', { mode: 0o755 });
  commit(repo, 'with archives');

  // As in an install: the kits beside the organs' cache, under `.teneral`.
  const root = mkdtempSync(join(tmpdir(), 'kits-root-'));
  const dir = join(root, '.teneral', 'kits');
  const kit = kitTool(dir, { repository: repo, get });
  const ctx = ctxOf('terminal');
  expect(kit.run({ action: 'take', name: 'wrong' }, ctx)).rejects.toThrow(`not the pinned ${'a'.repeat(64)}`);
  expect(kit.run({ action: 'take', name: 'loose' }, ctx)).rejects.toThrow('must come from an https address');
  expect(existsSync(join(dir, 'wrong'))).toBe(false);

  expect(await kit.run({ action: 'take', name: 'tool' }, ctx)).toContain('took tool 1.0.0');
  expect(asked).toContain(url);
  const where = join(root, '.teneral', 'organs', 'trees', sha256, 'big-1.0');
  const [loaded] = (await loadKits(dir, env)).loaded;
  expect(loaded?.vars).toEqual({ TENERAL_KIT_TOOL_BIG: join(dir, '..', 'organs', 'trees', sha256, 'big-1.0') });
  expect(loaded?.prompt).toBe(`Says what the tool is for.\n\nbig lies in ${where}`);
  // The kit's program, by its name, as the body would start it.
  const ran = Bun.spawnSync(['big'], { env: { PATH: `${loaded!.bins.join(':')}:${process.env.PATH}`, ...loaded!.vars } });
  expect(ran.stdout.toString()).toBe('big ran\n');

  // An archive built for each kind of machine: the one for this machine is taken, and a kit with nothing for it says so in the list.
  put(repo, 'tool', { version: '1.1.0', description: 'for both', prompt: 'PROMPT.md', bin: 'bin', fetch: { big: { x64: { url, sha256, dir: 'big-1.0' }, arm64: { url: 'https://example.invalid/arm/big.tar.gz', sha256: 'b'.repeat(64) } } } }, 'export default {};');
  put(repo, 'wrong', { description: 'x64 only', fetch: { big: { x64: { url, sha256 } } } }, 'export default {};');
  put(repo, 'loose', { description: 'misnamed', fetch: { big: { riscv: { url, sha256 } } } }, 'export default {};');
  commit(repo, 'per machine');
  const onArm = kitTool(join(root, '.teneral', 'arm-kits'), { repository: repo, get, arch: 'arm64' });
  const armList = await onArm.run({ action: 'list' }, ctx);
  expect(armList).toContain('- wrong 1.0.0 [not for you to take: its archive `big` is made for x64 and this machine is arm64: the kit has nothing for it]: x64 only');
  expect(armList).toContain('- loose 1.0.0 [not for you to take: its archive `big` must give `url` and `sha256`, or one such pair for each of x64, arm64; it names riscv]');
  expect(armList).toContain('- tool 1.1.0: for both');
  expect(onArm.run({ action: 'take', name: 'wrong' }, ctx)).rejects.toThrow('this machine is arm64');
  // An archive that is itself programs goes on the PATH, with no launcher written for it.
  put(repo, 'bare', { description: 'programs only', fetch: { big: { url, sha256, dir: 'big-1.0', path: '' } } });
  commit(repo, 'bare programs');
  const bareDir = join(root, '.teneral', 'bare-kits');
  await kitTool(bareDir, { repository: repo, get, arch: 'x64' }).run({ action: 'take', name: 'bare' }, ctx);
  const [bare] = (await loadKits(bareDir, env)).loaded;
  expect(bare?.bins).toEqual([join(bareDir, '..', 'organs', 'trees', sha256, 'big-1.0')]);
  expect(Bun.spawnSync(['big'], { env: { PATH: `${bare!.bins[0]}:${process.env.PATH}` } }).stdout.toString()).toBe('big ran\n');
  // On arm64 the arm64 archive is the one asked for, and it is held to its own hash.
  expect(onArm.run({ action: 'take', name: 'tool' }, ctx)).rejects.toThrow(`not the pinned ${'b'.repeat(64)}`);
  expect(asked.at(-1)).toBe('https://example.invalid/arm/big.tar.gz');
  const onX64 = kitTool(dir, { repository: repo, get, arch: 'x64' });
  expect(await onX64.run({ action: 'take', name: 'tool' }, ctx)).toContain('took, in place of 1.0.0, tool 1.1.0');
  expect((await loadKits(dir, env)).loaded[0]?.vars).toEqual({ TENERAL_KIT_TOOL_BIG: join(dir, '..', 'organs', 'trees', sha256, 'big-1.0') });

  // Taken again, nothing is downloaded: the archive is in the cache.
  const before = asked.length;
  await onX64.run({ action: 'take', name: 'tool' }, ctx);
  expect(asked.length).toBe(before);
  // An archive that is gone from the cache is said, not found out by a program that fails.
  rmSync(join(root, '.teneral', 'organs'), { recursive: true, force: true });
  expect((await loadKits(dir, env)).problems[0]?.why).toContain('what it fetched as `big` is no longer in the cache; take it again');
});

test('a kit brings a chat service through the core, and whose word is the owner\'s is never the kit\'s to say', async () => {
  const { kitCore } = await import('../../body/kit-core');
  const { chatReply } = await import('../../body/chat-tools');
  const emitted: { source: string; text: string }[] = [];
  let listening = false;
  const deps = {
    api: KIT_API, id: 'agent-1',
    emit: () => (listening ? (s: { source: string; text: string }) => { emitted.push(s); } : null),
    owners: () => ({ is: (id: string) => id === '7' || id === 'paired', claim: () => false, any: () => true }),
    who: () => '', peer: () => () => false, mode: () => 'ambient' as const, heard: () => () => {},
    concerns: () => true,
    delivered: () => [{ type: 'stimulus', source: 'agent:toy', text: 'Toy private 1\nold\nWho is speaking, and what you know of each:\n- someone, of whom the agent knows this' }, { type: 'note', kind: 'x', data: {} }] as never,
    entered: (service: string, place: { name: string }) => `You are now in ${place.name} on ${service}.`,
    notes: { put: (kind: string, data: unknown) => { noted.push({ type: 'note', kind, data }); }, all: (kind: string) => noted.filter((e) => e.kind === kind) as never },
    keepImage: async (bytes: Buffer) => `[image of ${bytes.length} bytes]`, imageMaxBytes: 1000,
    say: (line: string) => { lines.push(line); },
    gen: 'g', worker: () => () => {}, species: () => null,
  };
  const noted: { type: 'note'; kind: string; data: unknown }[] = [{ type: 'note', kind: 'memory.fact', data: 'the agent\'s own' }];
  const lines: string[] = [];
  process.env.TOY_URL = 'https://toy.example'; process.env.TOY_SECRET_ELSEWHERE = 'no';
  const sent: string[] = [];
  const { core, dispose } = kitCore('toy', deps);
  // Nothing of the environment is a kit's setting, whatever its manifest lists: a setting is what the owner answered in its setup.
  expect(core.setting('TOY_URL')).toBeUndefined();
  expect(core.setting('TOY_SECRET_ELSEWHERE')).toBeUndefined();
  expect(core.setting('TENERAL_API_KEY')).toBeUndefined();
  expect(core.id).toBe('agent-1');
  const line = core.chat({
    title: 'Toy', kinds: { direct: 'private', mention: 'mention', channel: 'message', edit: 'edit' }, channels: 'rooms',
    service: { limit: 100, reply: async (_ctx, id, content) => { sent.push(`${id}: ${content}`); return '99'; } },
  });
  expect(() => core.chat({ title: 'Twice', kinds: { direct: 'd', mention: 'm', channel: 'c', edit: 'e' }, channels: 'x', service: { limit: 1, reply: async () => '1' } })).toThrow('brings one chat service');
  const message = (id: number, sender: string) => ({ id, place: 'p', kind: 'direct' as const, sender: { id: sender, name: 'someone' }, own: false, bot: false, mentioned: false, text: `said by ${sender}`, line: `{"id":${id}}` });
  // Before the body listens a kit cannot speak: it takes messages from its sensor, not while it loads.
  expect(line.take(message(1, '7'))).rejects.toThrow('spoke before the body listened');
  listening = true;
  // The account the body holds as the owner's speaks as the owner: the message a kit hands over has no place for it.
  await line.take(message(2, '7'));
  expect(emitted.at(-1)?.source).toBe('owner:toy');
  expect(emitted.at(-1)?.text).toContain('Toy private 2');
  // A kit that sets it all the same, past the types, is not heard on it.
  await line.take({ ...message(3, '8'), owner: true } as never);
  expect(emitted.at(-1)?.source).toBe('agent:toy');
  // What is not talk is worded by the kit for either case, and the case is the body's.
  line.notify('paired', (owner) => `notice, owner ${owner}`);
  line.notify('8', (owner) => `notice, owner ${owner}`);
  expect(emitted.slice(-2)).toEqual([{ source: 'owner:toy', text: 'notice, owner true' }, { source: 'agent:toy', text: 'notice, owner false' }]);
  expect(line.isOwner('8')).toBe(false);
  // Where it was: the stimuli of its own sources as far as its own lines go, and nothing else of the journal, nor of what the agent knows of who spoke.
  expect(line.delivered()).toEqual([{ source: 'agent:toy', text: 'Toy private 1\nold' }]);
  // The service is under the kit's name among the chat tools, and gone with the kit.
  const ctx = ctxOf('terminal');
  expect(await chatReply.run({ message: 'toy:3', content: 'hello' }, ctx)).toContain('99');
  expect(sent).toEqual(['3: hello']);
  expect(core.maybeSent('x')).toBeInstanceOf(Error);
  // Its own notes, of kinds that begin with its name: never the agent's memory, and never another kit's.
  core.notes('toy.cursor.v1').put({ at: 5 });
  expect(core.notes('toy.cursor.v1').all()).toEqual([{ at: 5 }]);
  expect(() => core.notes('memory.fact')).toThrow('keeps notes only of its own kinds');
  expect(() => core.notes('toys.cursor')).toThrow('keeps notes only of its own kinds');
  expect(await core.keepImage(Buffer.from('abc'))).toBe('[image of 3 bytes]');
  // What it says is said under its name, whatever it calls itself.
  core.say('the service could not be reached');
  core.say('[toy] connected again');
  expect(lines).toEqual(['[toy] the service could not be reached', '[toy] connected again']);
  dispose();
  expect(chatReply.run({ message: 'toy:3', content: 'again' }, ctx)).rejects.toThrow('no chat service of that name');
  delete process.env.TOY_URL; delete process.env.TOY_OWNER; delete process.env.TOY_SECRET_ELSEWHERE;
});

test('a kit is handed the core, and one written for another kit api is not loaded', async () => {
  const dir = kitsDir();
  put(dir, 'other', { api: KIT_API + 1 });
  put(dir, 'talks', {}, 'export default (env) => ({ prompt: "core " + env.core.api + " " + typeof env.core.chat });');
  taken(dir, 'other', 'talks');
  const kits = await loadKits(dir, env);
  expect(kits.loaded.map((kit) => kit.name)).toEqual(['talks']);
  expect(kits.loaded[0]?.prompt).toBe(`core ${KIT_API} function`);
  expect(kits.problems[0]?.why).toContain(`kit api ${KIT_API + 1}`);
});

// The real body: a board set up when Rayboard was part of the body, and no kit yet.
test('a kit tells of what is nobody\'s word on a side line of its own, says who is in a place, and no message from the inbox arrives under its sources', async () => {
  const { bench } = await import('./kit-bench');
  const { KIT_SENSOR_NAMES } = await import('../../body/sensors');
  const entered: unknown[] = [];
  const b = bench('toy', {}, { mode: (place) => (place.id === '9' ? 'muted' : 'ambient'), entered: (place, members) => { entered.push([place, members]); return `You are in ${place.name}.`; } });
  const line = b.core.chat({
    title: 'Toy', kinds: { direct: 'private', mention: 'mention', channel: 'room', edit: 'edit' }, channels: 'rooms',
    members: async (place) => (place.id === '5' ? [{ id: '7', name: 'Ann' }, { id: '8', name: 'Bot', bot: true }] : null),
    service: { limit: 100, reply: async () => '1' },
  });
  const side = line.side('reaction');
  side.emit('Toy reaction add 1\nNobody\'s word.');
  // Under a source of its own, never the owner's, and read back from there alone.
  expect(b.got).toEqual([{ source: 'agent:toy-reaction', text: 'Toy reaction add 1\nNobody\'s word.' }]);
  expect(side.delivered()).toEqual([{ source: 'agent:toy-reaction', text: 'Toy reaction add 1\nNobody\'s word.' }]);
  expect(line.delivered()).toEqual([]);
  // With a glance: set down for the glance with the line that says what happened, and told all the same on a restart.
  side.emit('Toy reaction add 2\nNobody\'s word.', { glance: 'Ann put 👍 on your message 4' });
  expect(b.got.at(-1)).toEqual({ source: 'agent:toy-reaction', text: 'Toy reaction add 2\nNobody\'s word.', overheard: 'Ann put 👍 on your message 4' });
  expect(side.delivered().map((d) => d.text.split('\n')[0])).toEqual(['Toy reaction add 1', 'Toy reaction add 2']);
  expect(line.delivered()).toEqual([]);
  expect(() => line.side('Owner:x')).toThrow('named in a few small letters');
  // What the kit journals under is not a name a sender of the inbox can take (body/sensors.ts).
  // Its own two, among whatever another test of this process left registered.
  const own = (): string[] => [...KIT_SENSOR_NAMES].filter((name) => name.startsWith('toy')).sort();
  expect(own()).toEqual(['toy', 'toy-reaction']);
  // How the agent listens in a place is asked of the body.
  expect([line.mode({ id: '9', name: '#quiet' }), line.mode({ id: '5', name: '#general' })]).toEqual(['muted', 'ambient']);
  // The agent was added to a place: it is told once, with who the service says is there.
  await line.joined({ id: '5', name: '#general' });
  expect(entered).toEqual([[{ id: '5', name: '#general' }, [{ id: '7', name: 'Ann' }, { id: '8', name: 'Bot', bot: true }]]]);
  expect(b.got.at(-1)?.text).toContain('Toy joined 5');
  expect(b.got.at(-1)?.text).toContain('You are in #general.');
  b.dispose();
  expect(own()).toEqual([]);
});

test('a kit that brings no chat service tells on a plain line under its own name, and has that or a chat service, not both', async () => {
  const { bench } = await import('./kit-bench');
  const b = bench('toy', {});
  const line = b.core.line();
  line.emit('Toy notice 1\nNobody\'s word.');
  expect(b.got).toEqual([{ source: 'agent:toy', text: 'Toy notice 1\nNobody\'s word.' }]);
  expect(line.delivered()).toEqual([{ source: 'agent:toy', text: 'Toy notice 1\nNobody\'s word.' }]);
  // What it tells is words: nothing, or something that is no text, is refused and not shown to the agent.
  expect(() => line.emit('  \n')).toThrow('the kit toy told of nothing');
  expect(() => line.emit(undefined as unknown as string)).toThrow('the kit toy told of nothing');
  expect(b.got).toHaveLength(1);
  expect(() => b.core.chat({ title: 'Toy', kinds: { direct: 'd', mention: 'm', channel: 'c', edit: 'e' }, channels: 'x', service: { limit: 1, reply: async () => '1' } })).toThrow('has a plain line into the agent');
  b.dispose();
  const c = bench('toy', {});
  c.core.chat({ title: 'Toy', kinds: { direct: 'd', mention: 'm', channel: 'c', edit: 'e' }, channels: 'x', service: { limit: 1, reply: async () => '1' } });
  expect(() => c.core.line()).toThrow('tells of everything through it');
  c.dispose();
});

test('a kit brings a kind of worker under its own name, with its tiers; the agent\'s own tier file stands before the kit\'s, and the kind goes with the kit', async () => {
  const { Subagents } = await import('../../body/subagents');
  const { kitCore } = await import('../../body/kit-core');
  const dir = mkdtempSync(join(tmpdir(), 'teneral-kit-worker-'));
  try {
    const subagents = new Subagents({ notes: () => [], journal: join(dir, 'journal.jsonl'), gen: 'g', workspace: dir, dir: join(dir, 'subagents'), tools: [], id: 'a', provider: async () => ({ text: '', toolCalls: [] }), budgetChars: 1000, tiers: { toy: { heavy: { effort: 'mine' } } } });
    const made = kitCore('toy', { api: 2, id: 'a', emit: () => null, owners: () => ({ is: () => false, claim: () => false, any: () => false }), who: () => '', peer: () => () => false, mode: () => 'ambient', heard: () => () => {}, delivered: () => [], concerns: () => true, entered: () => '', notes: { put: () => {}, all: () => [] }, keepImage: async () => '', imageMaxBytes: 0, say: () => {}, gen: 'g', species: () => null, worker: (driver, tiers) => subagents.bring(driver, tiers as never) });
    expect(() => subagents.start('w', 'do it', { who: 'toy' })).toThrow('A kind of another maker comes with its kit');
    const hand = made.core.worker({
      ready: () => ({ ok: false, why: 'Toy is not signed in' }),
      turn: async () => ({ outcome: 'returned', report: 'done' }),
      quota: () => ({ key: 'k', status: 'exhausted', observed: 1, expires: 2 }),
      tiers: { light: { effort: 'low' }, heavy: { effort: 'high' } },
    });
    expect(Object.keys(hand).sort()).toEqual(['endedFromHere', 'program', 'promptOf', 'runLines', 'saysLimit', 'scribe']);
    expect(() => made.core.worker({ ready: () => ({ ok: true }), turn: async () => ({ outcome: 'returned', report: '' }) })).toThrow('already brought');
    expect(subagents.quotas()).toEqual([{ who: 'toy', key: 'k', status: 'exhausted', observed: 1, expires: 2 }]);
    expect((subagents as unknown as { tiers: unknown }).tiers).toEqual({ toy: { light: { effort: 'low' }, heavy: { effort: 'mine' } } });
    // The kind is there: what keeps it from starting is now its own to say.
    expect(() => subagents.start('w', 'do it', { who: 'toy', where: dir })).not.toThrow('who is one of');
    made.dispose();
    expect(subagents.quotas()).toEqual([]);
    expect(() => subagents.start('w', 'do it', { who: 'toy' })).toThrow('who is one of: own.');
    expect((subagents as unknown as { tiers: unknown }).tiers).toEqual({ toy: { heavy: { effort: 'mine' } } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a primal kit is taken as the species pins it, whatever was published since, and is not dropped', async () => {
  const { primalOf } = await import('../../body/kit-tools');
  const repo = kitRepo({ code: 'export default { prompt: "as pinned" };', other: 'export default {};' });
  const pinned = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: repo }).stdout.toString().trim();
  // What git itself calls the kit's directory at that commit: the pin holds it, and the body counts the same from the files.
  const tree = Bun.spawnSync(['git', 'rev-parse', 'HEAD:code'], { cwd: repo }).stdout.toString().trim();
  // Published since: a newer version of both.
  put(repo, 'code', { version: '2.0.0', description: 'Newer.', keywords: [] }, 'export default { prompt: "newer" };');
  put(repo, 'other', { version: '2.0.0', description: 'Newer.', keywords: [] }, 'export default {};');
  commit(repo, 'newer');
  // What the stem reads of species/primal.json; a text that pins nothing is no pin.
  expect(primalOf(JSON.stringify({ commit: pinned, kits: ['code', 'Not A Name'], trees: { code: tree } }))).toEqual({ commit: pinned, kits: ['code'], trees: { code: tree } });
  // A kit pinned without its tree is not pinned.
  for (const none of [undefined, '', '{}', JSON.stringify({ commit: 'main', kits: ['code'], trees: { code: tree } }), JSON.stringify({ commit: pinned, kits: [], trees: {} }), JSON.stringify({ commit: pinned, kits: ['code'] })]) expect(primalOf(none)).toBeNull();
  const dir = kitsDir();
  const kit = kitTool(dir, { repository: repo, primal: { commit: pinned, kits: ['code'], trees: { code: tree } } });
  expect(kit.spec.description).toContain('Some are primal');
  expect(await kit.run({ action: 'take', name: 'code' }, ctxOf('terminal'))).toContain(`took code 1.0.0 from ${repo} at ${pinned.slice(0, 12)}`);
  expect(readInstalled(dir).code).toMatchObject({ version: '1.0.0', commit: pinned });
  expect(gitTreeOf(join(dir, 'code'))).toBe(tree);
  // Its files changed, and what was written down of it when it was taken changed to match: the record agrees, the pin does not.
  expect((await loadKits(dir, { workspace: dir, journal: '' }, [], undefined, undefined, { code: tree })).problems).toEqual([]);
  writeFileSync(join(dir, 'code', 'index.ts'), 'export default { prompt: "not as pinned" };');
  writeInstalled(dir, { ...readInstalled(dir), code: { ...readInstalled(dir).code!, sha256: kitHash(join(dir, 'code')) } });
  expect((await loadKits(dir, { workspace: dir, journal: '' })).problems).toEqual([]);
  const held = await loadKits(dir, { workspace: dir, journal: '' }, [], undefined, undefined, { code: tree });
  expect(held.loaded).toEqual([]);
  expect(held.problems[0]!.why).toContain('not the ones your species pins');
  expect(await kit.run({ action: 'take', name: 'code' }, ctxOf('terminal'))).toContain('code 1.0.0');
  expect(gitTreeOf(join(dir, 'code'))).toBe(tree);
  // A repository that gives something else at the pinned commit's name is not believed.
  const other = kitTool(kitsDir(), { repository: repo, primal: { commit: pinned, kits: ['code'], trees: { code: 'a'.repeat(40) } } });
  expect(other.run({ action: 'take', name: 'code' }, ctxOf('terminal'))).rejects.toThrow('is not the kit your species pins');
  // One that is not primal comes as it is published now.
  expect(await kit.run({ action: 'take', name: 'other' }, ctxOf('terminal'))).toContain('took other 2.0.0');
  expect(kit.run({ action: 'drop', name: 'code' }, ctxOf('terminal'))).rejects.toThrow('code is primal');
  expect(readInstalled(dir).code?.version).toBe('1.0.0');
  expect(await kit.run({ action: 'drop', name: 'other' }, ctxOf('terminal'))).toContain('dropped other');
  // A pin the repository does not hold is said, and nothing is taken in its place.
  const lost = kitTool(kitsDir(), { repository: repo, primal: { commit: 'f'.repeat(40), kits: ['code'], trees: { code: tree } } });
  expect(lost.run({ action: 'take', name: 'code' }, ctxOf('terminal'))).rejects.toThrow('where your species pins it');
});

test('an event a kit tells about one thing begins a turn only when that thing is the agent\'s own work; otherwise it is set down, and told once all the same', async () => {
  const { kitCore, names, QUIET_KIND } = await import('../../body/kit-core');
  const { bench } = await import('./kit-bench');
  // Whole addresses: a longer number is another thing, what follows a slash or a mark is the same thing.
  const pull = 'https://github.com/Owner/Repo/pull/12';
  expect(names('review at https://github.com/owner/repo/pull/12.', pull)).toBe(true);
  expect(names('see https://github.com/owner/repo/pull/12/files and more', pull)).toBe(true);
  expect(names('(https://github.com/owner/repo/pull/12#discussion_r1)', `${pull}/`)).toBe(true);
  expect(names('https://github.com/owner/repo/pull/123', pull)).toBe(false);
  expect(names('https://github.com/owner/repo-two/pull/12', 'https://github.com/owner/repo')).toBe(false);
  expect(names('nothing', pull)).toBe(false);
  void kitCore;
  const mine = new Set<string>();
  const b = bench('toy', {}, { concerns: (address) => mine.has(address) });
  try {
    const line = b.core.line();
    line.emit('Toy event 1\nabout nothing in particular');
    line.emit('Toy event 2\nsomebody else\'s pull request', { about: 'https://github.com/owner/repo/pull/7' });
    mine.add('https://github.com/owner/repo/pull/12');
    line.emit('Toy event 3\na review of the agent\'s own', { about: 'https://github.com/owner/repo/pull/12/' });
    // What is no address is no reason to keep an event from the agent.
    line.emit('Toy event 4\nwith something that is no address', { about: 'pull 7' });
    expect(b.got.map((s) => s.text.split('\n')[0])).toEqual(['Toy event 1', 'Toy event 3', 'Toy event 4']);
    expect(b.got.every((s) => s.source === 'agent:toy')).toBe(true);
    const quiet = b.events().filter((e) => e.type === 'note' && e.kind === QUIET_KIND);
    expect(quiet.map((e) => (e as { data: unknown }).data)).toEqual([{ source: 'agent:toy', about: 'https://github.com/owner/repo/pull/7', text: 'Toy event 2\nsomebody else\'s pull request' }]);
    // The kit is told of all four as delivered: the quiet one is not told again after a restart.
    expect(line.delivered().map((d) => d.text.split('\n')[0]).sort()).toEqual(['Toy event 1', 'Toy event 2', 'Toy event 3', 'Toy event 4']);
  } finally { b.dispose(); rmSync(b.dir, { recursive: true, force: true }); }
});

test('what a kit asks a glance for is handed over as a notice, once its address is the agent\'s own; a glance never quiets what is not marked', async () => {
  const { QUIET_KIND } = await import('../../body/kit-core');
  const { bench } = await import('./kit-bench');
  const b = bench('toy', {}, { concerns: (address: string) => address.endsWith('/12') });
  try {
    const line = b.core.line();
    expect(line.glances).toBe(true);
    line.emit('Toy event 1\na worker goes on, and how to answer', { glance: 'a worker goes on' });
    line.emit('Toy event 2\nof the agent\'s own', { about: 'https://github.com/owner/repo/pull/12', glance: 'its own goes on' });
    line.emit('Toy event 3\nof somebody else\'s', { about: 'https://github.com/owner/repo/pull/7', glance: 'another goes on' });
    line.emit('Toy event 4\na question', { glance: ' ' });
    expect(b.got.map((s) => [s.text.split('\n')[0], s.overheard])).toEqual([['Toy event 1', 'A notice. a worker goes on'], ['Toy event 2', 'A notice. its own goes on'], ['Toy event 4', undefined]]);
    expect(b.events().filter((e) => e.type === 'note' && e.kind === QUIET_KIND)).toHaveLength(1);
  } finally { b.dispose(); rmSync(b.dir, { recursive: true, force: true }); }
});

/** An agent's root, with its kits beside the generations and its own kit repository in its memory, holding `kits`. */
function ownRoot(kits: Record<string, Record<string, string>> | null): { dir: string; own: string } {
  const root = mkdtempSync(join(tmpdir(), 'kits-own-'));
  const dir = join(root, '.teneral', 'kits');
  mkdirSync(dir, { recursive: true });
  const own = join(root, 'memory', 'kits');
  if (kits !== null) {
    for (const [name, files] of Object.entries(kits)) {
      put(own, name, { entry: 'index.ts' });
      for (const [file, text] of Object.entries(files)) writeFileSync(join(own, name, file), text);
    }
    commit(own, 'mine');
  }
  return { dir, own };
}

test('an agent takes a kit from its own repository with no word from its owner, after its tests pass, and it loads', async () => {
  const { dir, own } = ownRoot({ mine: {
    'index.ts': `export default { tools: [${TOOL('mine_say')}] };`,
    'index.test.ts': "import { expect, test } from 'bun:test';\nimport kit from './index';\ntest('it has a tool', () => { expect(kit.tools.length).toBe(1); });\n",
  } });
  const kit = kitTool(dir, { repository: kitRepo({ plain: 'export default {};' }) });
  expect(kit.spec.description).toContain('`from: "own"` takes one, and no word from your owner is needed');
  const clock = ctxOf('clock');
  expect(await kit.run({ action: 'list', from: 'own' }, clock)).toContain('- mine 1.0.0: (it does not say what it is for)');
  expect(await kit.run({ action: 'take', name: 'mine', from: 'own' }, clock)).toContain(`took mine 1.0.0 from ${own}`);
  expect(readInstalled(dir).mine?.source).toBe(own);
  const loaded = await loadKits(dir, env);
  expect(loaded.problems).toEqual([]);
  expect(loaded.loaded.map((k) => k.tools.map((t) => t.spec.name))).toEqual([['mine_say']]);
});

test('a kit of its own whose tests fail is not taken, and the failure is said', async () => {
  const { dir } = ownRoot({ mine: {
    'index.ts': 'export default {};',
    'index.test.ts': "import { expect, test } from 'bun:test';\ntest('it adds', () => { expect(1 + 1).toBe(3); });\n",
  } });
  writeInstalled(dir, { other: { version: '1.0.0', source: 'test', commit: 'c', sha256: 's' } });
  const before = readFileSync(join(dir, '.installed.json'), 'utf8');
  let asked = '';
  const kit = kitTool(dir, { tests: async (at) => { asked = at; return { code: 1, out: 'index.test.ts:\n(fail) it adds [0.2ms]\n 0 pass\n 1 fail' }; } });
  await expect(kit.run({ action: 'take', name: 'mine', from: 'own' }, ctxOf('clock'))).rejects.toThrow('mine was not taken: its tests fail. (fail) it adds');
  expect(asked.endsWith('/mine')).toBe(true);
  expect(readFileSync(join(dir, '.installed.json'), 'utf8')).toBe(before);
  expect(existsSync(join(dir, 'mine'))).toBe(false);
});

test('an own kit stands in for a primal one: taken and loaded in its place, and the prompt says to go back once the change is merged', async () => {
  const { dir, own } = ownRoot({ zulip: { 'index.ts': 'export default { prompt: "my zulip" };' } });
  const primal = { commit: '0'.repeat(40), kits: ['zulip'], trees: { zulip: 'a'.repeat(40) } };
  const kit = kitTool(dir, { repository: kitRepo({ plain: 'export default {};' }), primal });
  expect(await kit.run({ action: 'take', name: 'zulip', from: 'own' }, ctxOf('clock'))).toContain(`took zulip 1.0.0 from ${own}`);
  const kits = await loadKits(dir, env, [], undefined, undefined, primal.trees);
  expect(kits.problems).toEqual([]);
  expect(kits.loaded.map((k) => k.prompt)).toEqual(['my zulip']);
  const said = kitsPrompt(kits);
  expect(said).toContain('I run my own zulip in place of the one my species pins; once my change to it is merged, I take my species\' again');
  expect(said.indexOf('I run my own zulip')).toBeGreaterThan(said.indexOf('**zulip 1.0.0**'));
});

test('an agent with no kit repository of its own is told how to begin one', async () => {
  const { dir, own } = ownRoot(null);
  const kit = kitTool(dir, {});
  await expect(kit.run({ action: 'take', name: 'mine', from: 'own' }, ctxOf('clock'))).rejects.toThrow(`you have no kit repository of your own yet: it is ${own}`);
  await expect(kit.run({ action: 'list', from: 'own' }, ctxOf('clock'))).rejects.toThrow('`kit scaffold <name>` begins one');
});

test('kit scaffold makes a kit of its own from a script, with its example as its test, and it is taken from there', async () => {
  const { dir, own } = ownRoot(null);
  const kit = kitTool(dir, {});
  const clock = ctxOf('clock');
  const said = await kit.run({ action: 'scaffold', name: 'month-sum', description: 'Adds two numbers', script: 'return args.a + args.b', example: { args: { a: 1, b: 2 }, returns: '3' } }, clock);
  expect(said).toContain('month_sum');
  expect(said).toContain('bun test');
  expect(said).toContain('kit take month-sum from: "own"');
  const manifest = JSON.parse(readFileSync(join(own, 'month-sum', 'kit.json'), 'utf8')) as Record<string, unknown>;
  expect(manifest).toEqual({ name: 'month-sum', version: '0.1.0', api: KIT_API, entry: 'index.ts', private: true, description: 'Adds two numbers' });
  expect(readFileSync(join(own, 'month-sum', 'index.ts'), 'utf8')).toContain('return args.a + args.b');
  expect(readFileSync(join(own, 'month-sum', 'index.test.ts'), 'utf8')).toContain('.toBe("3")');
  // Committed: nothing of it is left out of the repository.
  expect(Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: own }).stdout.toString()).toBe('');
  expect(Bun.spawnSync(['git', 'ls-files'], { cwd: own }).stdout.toString().trim().split('\n').sort()).toEqual(['.gitignore', 'month-sum/index.test.ts', 'month-sum/index.ts', 'month-sum/kit.json']);

  // Its own test runs for real when it is taken, and the tool it brings answers the example.
  expect(await kit.run({ action: 'take', name: 'month-sum', from: 'own' }, clock)).toContain(`took month-sum 0.1.0 from ${own}`);
  const loaded = await loadKits(dir, env);
  expect(loaded.problems).toEqual([]);
  const tool = loaded.loaded[0]!.tools[0]!;
  expect(tool.spec.name).toBe('month_sum');
  expect(tool.spec.parameters).toEqual({ type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } });
  expect(await tool.run({ a: 1, b: 2 }, clock)).toBe('3');

  // A name that is there already, or no name a kit can have, is refused.
  await expect(kit.run({ action: 'scaffold', name: 'month-sum', description: 'again' }, clock)).rejects.toThrow('month-sum is in your kit repository already');
  await expect(kit.run({ action: 'scaffold', name: 'Month_Sum', description: 'd' }, clock)).rejects.toThrow('lowercase letters, digits and hyphens');
  expect(kit.spec.description).toContain('`scaffold`');
}, 60_000);

test('kit scaffold with no script makes a kit whose tool says it is not written yet, and whose test passes', async () => {
  const { dir, own } = ownRoot({ first: { 'index.ts': 'export default {};' } });
  const kit = kitTool(dir, {});
  await kit.run({ action: 'scaffold', name: 'later', description: 'Something to write' }, ctxOf('clock'));
  const ran = Bun.spawnSync([process.execPath, 'test'], { cwd: join(own, 'later') });
  expect(ran.exitCode).toBe(0);
  const made = (await import(join(own, 'later', 'index.ts'))) as { default: (env: unknown) => { tools: { spec: { name: string }; run: (a: unknown) => Promise<string> }[] } };
  const [tool] = made.default({ core: { call: async () => '' } }).tools;
  expect(tool!.spec.name).toBe('later');
  expect(await tool!.run({})).toContain('not written yet');
}, 60_000);

test('the code that lies loose is what git does not track in the workspace and what lies in the memory, past the kits and the skills', () => {
  const root = mkdtempSync(join(tmpdir(), 'loose-'));
  const workspace = join(root, '.teneral', 'candidate');
  const file = (path: string) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, '1'); };
  for (const p of ['body/main.ts', 'memory/coworking-v1/january.cjs', 'memory/notes.md', 'node_modules/x/index.js']) file(join(workspace, p));
  for (const p of ['memory/event-dec26/make.cjs', 'memory/kits/sheet/index.ts', 'memory/skills/a/run.sh', 'memory/.git/hooks/pre-commit.sh']) file(join(root, p));
  const git = (...args: string[]) => expect(Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: workspace }).exitCode).toBe(0);
  git('init', '-q'); git('add', 'body/main.ts'); git('commit', '-qm', 'body');
  expect(looseCode(workspace, root).sort()).toEqual(['memory/coworking-v1/january.cjs', 'memory/event-dec26/make.cjs']);
  rmSync(root, { recursive: true, force: true });
});

test('only byte-identical loose memory files with the same basename in a taken kit are omitted', async () => {
  const root = kitsDir();
  try {
    const dir = join(root, '.teneral', 'kits');
    const kit = put(dir, 'report', {});
    const memory = join(root, 'memory');
    mkdirSync(join(memory, 'draft'), { recursive: true });
    const workspace = join(root, '.teneral', 'candidate');
    mkdirSync(workspace);
    Bun.spawnSync(['git', 'init', '-q'], { cwd: workspace });
    mkdirSync(join(workspace, 'memory'));
    writeFileSync(join(workspace, 'memory', 'scorer.ts'), 'export const x = 1;');
    for (const at of [kit, memory, workspace]) writeFileSync(join(at, 'scorer.ts'), 'export const x = 1;');
    writeFileSync(join(memory, 'draft', 'scorer.ts'), 'export const x = 2;');
    writeFileSync(join(memory, 'other.ts'), 'export const x = 1;');
    writeFileSync(join(put(dir, 'stray', {}), 'other.ts'), 'export const x = 1;');
    taken(dir, 'report');
    const { loaded } = await loadKits(dir, env);
    expect(looseCode(workspace, root, loaded).sort()).toEqual(['memory/draft/scorer.ts', 'memory/other.ts', 'scorer.ts']);
    for (const at of [kit, memory]) writeFileSync(join(at, 'later.ts'), 'not installed');
    expect(looseCode(workspace, root, loaded)).toContain('memory/later.ts');
    const rejected = await loadKits(dir, env);
    expect(rejected.loaded).toHaveLength(0);
    expect(looseCode(workspace, root, rejected.loaded)).toContain('memory/later.ts');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('oversize or symlinked kit copies do not hide loose code', async () => {
  const root = kitsDir();
  try {
    const dir = join(root, '.teneral', 'kits');
    const kit = put(dir, 'report', {});
    const memory = join(root, 'memory');
    mkdirSync(memory);
    for (const at of [kit, memory]) writeFileSync(join(at, 'big.ts'), 'x'.repeat(1 << 20));
    writeFileSync(join(memory, 'link.ts'), '1');
    symlinkSync(join(memory, 'link.ts'), join(kit, 'link.ts'));
    taken(dir, 'report');
    expect(looseCode(join(root, 'absent'), root, (await loadKits(dir, env)).loaded).sort()).toEqual(['memory/big.ts', 'memory/link.ts']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a workspace with many files leaves the memory its own reading, and what is built or installed is not loose', () => {
  const root = mkdtempSync(join(tmpdir(), 'loose-'));
  const workspace = join(root, '.teneral', 'candidate');
  const file = (path: string) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, '1'); };
  for (let i = 0; i < 21_000; i++) file(join(workspace, 'heap', `f${i}.txt`));
  for (const p of ['dist/app.js', '.venv/lib/x.py', 'venv/bin/a.py', 'build/a.js', 'out/a.js', 'target/a.sh', 'coverage/a.js', 'lib/site-packages/b.py', 'pkg/__pycache__/c.py', '.cache/d.ts', 'tools/keep.ts']) file(join(workspace, p));
  file(join(root, 'memory/event-dec26/make.cjs'));
  Bun.spawnSync(['git', 'init', '-q'], { cwd: workspace });
  expect(looseCode(workspace, root)).toContain('memory/event-dec26/make.cjs');
  rmSync(join(workspace, 'heap'), { recursive: true, force: true });
  expect(looseCode(workspace, root).sort()).toEqual(['memory/event-dec26/make.cjs', 'tools/keep.ts']);
  rmSync(root, { recursive: true, force: true });
}, 60_000);

test('a copy laid out a moment ago by another load is not taken away by this one', async () => {
  const dir = kitsDir();
  put(dir, 'here', {}, 'export default {};');
  taken(dir, 'here');
  // Another body loading at the same time: its copy being laid out, and a copy it has just put in place.
  mkdirSync(join(dir, '.loaded', 'other-0123456789abcdef.part-1-x'), { recursive: true });
  mkdirSync(join(dir, '.loaded', 'other-0123456789abcdef'), { recursive: true });
  mkdirSync(join(dir, '.loaded', 'gone-0123456789abcdef'), { recursive: true });
  const old = new Date(Date.now() - 120_000);
  utimesSync(join(dir, '.loaded', 'gone-0123456789abcdef'), old, old);
  await loadKits(dir, env);
  expect(readdirSync(join(dir, '.loaded')).sort()).toEqual(['here-' + kitHash(join(dir, 'here')).slice(0, 16), 'other-0123456789abcdef', 'other-0123456789abcdef.part-1-x']);
});

test('only exact installed asset paths and bytes in a verified kit manifest are packaged', async () => {
  const root = kitsDir();
  try {
    const dir = join(root, '.teneral', 'kits'), kit = put(dir, 'report', {});
    const sha = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex');
    const id = sha('runtime'), data = 'def f(): pass';
    const entry = (file: string) => `${sha(data)}  ${id}/${file}\n`;
    writeFileSync(join(kit, 'assets.sha256'), entry('lib.py') + entry('edited.py'));
    const base = `memory/kit-assets/report/${id}`;
    const paths = [`${base}/lib.py`, `${base}/edited.py`, `${base}/other.py`, `${base}.stage/lib.py`, `${base.replace('report', 'other')}/lib.py`];
    for (const path of paths) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), path.endsWith('edited.py') ? data + ' ' : data);
    }
    taken(dir, 'report');
    const { loaded } = await loadKits(dir, env);
    const workspace = join(root, 'absent');
    writeFileSync(join(kit, 'assets.sha256'), entry('other.py'));
    expect(looseCode(workspace, root, loaded).sort()).toEqual(paths.slice(1).sort());
    expect(looseCode(workspace, root, (await loadKits(dir, env)).loaded).sort()).toEqual(paths.sort());
  } finally { rmSync(root, { recursive: true, force: true }); }
});
