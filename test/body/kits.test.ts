import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KIT_API, KIT_PROMPT_CAP, kitsPrompt, loadKits } from '../../body/kits';
import { commandDirs } from '../../body/path';

const env = { workspace: '/w', journal: '/j' };

function kitsDir(): string { return mkdtempSync(join(tmpdir(), 'kits-')); }

function put(dir: string, name: string, manifest: Record<string, unknown>, entry?: string): string {
  const kit = join(dir, name);
  mkdirSync(kit, { recursive: true });
  writeFileSync(join(kit, 'kit.json'), JSON.stringify({ name, version: '1.0.0', api: KIT_API, ...(entry === undefined ? {} : { entry: 'index.ts' }), ...manifest }));
  if (entry !== undefined) writeFileSync(join(kit, 'index.ts'), entry);
  return kit;
}

const TOOL = (name: string): string => `{ spec: { name: '${name}', description: 'd', parameters: {} }, run: async () => 'ran ${name}' }`;

test('an agent with no kits directory, or an empty one, has no kits and is told nothing of them', async () => {
  const none = await loadKits(join(kitsDir(), 'absent'), env);
  expect(none).toEqual({ loaded: [], problems: [] });
  expect(kitsPrompt(none)).toBe('');
  expect(kitsPrompt(await loadKits(kitsDir(), env))).toBe('');
});

test('a kit brings tools, sensors, a prompt and programs, and is given where it lies', async () => {
  const dir = kitsDir();
  const kit = put(dir, 'echo', { bin: 'bin' }, `export default (env) => ({ tools: [${TOOL('echo_say')}], sensors: [() => () => {}], prompt: 'lies in ' + env.dir + ' for ' + env.workspace });`);
  mkdirSync(join(kit, 'bin'));
  const kits = await loadKits(dir, env, ['read']);
  expect(kits.problems).toEqual([]);
  const [loaded] = kits.loaded;
  expect(loaded?.name).toBe('echo');
  expect(await loaded?.tools[0]?.run({}, {} as never)).toBe('ran echo_say');
  expect(loaded?.sensors.length).toBe(1);
  expect(loaded?.prompt).toBe(`lies in ${kit} for /w`);
  expect(loaded?.bin).toBe(join(kit, 'bin'));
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
  expect(kitsPrompt(kits)).toContain('- throws: its module failed: no such library');
});

test('a kit the body died loading is not tried again until its version changes', async () => {
  const dir = kitsDir();
  put(dir, 'fatal', {}, `export default { tools: [${TOOL('fatal_tool')}] };`);
  // What a body leaves that ended while the module was read.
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
  const mended = await loadKits(dir, env, [], load);
  expect(mended.loaded.map((kit) => kit.version)).toEqual(['1.0.1']);
  expect(JSON.parse(readFileSync(join(dir, '.broken.json'), 'utf8'))).toEqual({});
});

test('the name of the kit being read is written down while its module loads', async () => {
  const dir = kitsDir();
  put(dir, 'slow', {}, 'export default {};');
  let during = '';
  await loadKits(dir, env, [], async (file) => { during = readFileSync(join(dir, '.loading'), 'utf8'); return await import(file); });
  expect(during).toBe('slow 1.0.0\n');
});

// The real body, as the stem starts it, with a kit lying beside its workspace and a stand-in for the model.
test('a running body offers a kit\'s tool to the model, runs it when called, and says the kit in its prompt', async () => {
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
  put(join(dir, 'kits'), 'echo', {}, `export default (env) => ({
    tools: [{ spec: { name: 'kit_echo', description: 'Says a word back.', parameters: { type: 'object', properties: { word: { type: 'string' } } } }, run: async (args) => 'echoed: ' + args.word }],
    prompt: 'The echo kit says a word back.',
  });`);
  put(join(dir, 'kits'), 'broken', {}, 'throw new Error("it does not start");');

  interface Asked { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] }
  const asked: Asked[] = [];
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1', idleTimeout: 0,
    async fetch(req) {
      asked.push(await req.json() as Asked);
      const message = asked.length === 1
        ? { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'kit_echo', arguments: JSON.stringify({ word: 'kit' }) } }] }
        : { content: 'Done.' };
      return Response.json({ choices: [{ message }] });
    },
  });
  const body = Bun.spawn([process.execPath, join(root, 'body', 'main.ts')], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      TENERAL_GEN: commit, TENERAL_JOURNAL: journal, TENERAL_WORKSPACE: workspace, TENERAL_SOUL: join(dir, 'soul'), TENERAL_PEERS: join(dir, 'soul', 'peers.json'),
      TENERAL_INBOX: join(dir, 'inbox'), TENERAL_OWNER: join(dir, 'owner'), TENERAL_ID: 'test', TENERAL_HEARTBEAT_MINUTES: '0', TENERAL_REFLECT_AFTER_TURN: '0',
      TENERAL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, TENERAL_API_KEY: 'none', TENERAL_MODEL: 'none', TENERAL_CONTEXT_CHARS: '140000',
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
    while (asked.length < 2) {
      if (body.exitCode !== null) throw new Error(`the body ended after ${asked.length} requests\n${stderr.slice(-2000)}`);
      await Bun.sleep(20);
    }
    const system = String(asked[0]!.messages[0]!.content);
    expect(system).toContain('## My kits');
    expect(system).toContain('**echo 1.0.0** (tools `kit_echo`)\nThe echo kit says a word back.');
    expect(system).toContain('- broken: its module failed: it does not start');
    expect(asked[0]!.tools?.map((tool) => tool.function.name)).toContain('kit_echo');
    expect(JSON.stringify(asked[1]!.messages)).toContain('echoed: kit');
    expect(stderr).toContain('the kit broken is not loaded');
  } finally {
    body.stdin.end();
    body.kill('SIGKILL');
    void server.stop(true);
  }
});
