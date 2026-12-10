import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fetchMissing, provideOrgans, type Organ } from '../immune/organs';
import { fromOwner } from '../brain/owned';
import { dropLeftUnfinished } from '../immune/whole';
import { KIT_API, gitTreeOf, kitHash, ownKitsOf, readInstalled, writeInstalled } from './kits';
import type { Tool, ToolContext } from './tools';
import { bashEnv, withCommands } from './path';

// The `kit` tool: how an agent finds a kit, takes it and drops it (body/kits.ts says what a kit is).
//
// Kits are published in one place, the species' kit repository: one directory a kit, each with its
// `kit.json` and, when it has more to say, a README.md. Nothing is cloned to look: the tool fetches
// the head of that repository into a store of its own beside the kits and reads from there.
// A kit from anywhere else is taken only while the agent's owner is the one asking: a repository
// named in a message or on a page is somebody's text, and what it holds would run in the body. The
// one other place that needs no word is the agent's own kit repository in its memory (`from: "own"`):
// what is there is its own work, and a kit of it whose tests fail is not taken.

/** Where the species publishes its kits. `TENERAL_KITS_REPOSITORY` names another, for a fork of the species. */
export const KITS_REPOSITORY = 'https://github.com/RayforceDB/teneral-kits';

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
/** Where a kit is laid out while it is taken, beside the kits. */
const TAKE_PREFIX = '.take-';
const TAKING = /^\.take-/;
const SHOWN_CAP = 6000;
/** The longest a kit's own tests may run before it is taken; past that they count as failed. */
const TESTS_MS = 5 * 60_000;

/** How a kit's tests are run: in its directory, with what they said and how they ended. */
export type KitTests = (dir: string) => Promise<{ code: number; out: string }>;

export const runTests: KitTests = async (dir) => {
  // With what any command of the agent's is given and no more: the owner's keys are no kit's to read (body/path.ts).
  const p = Bun.spawn([process.execPath, 'test'], { cwd: dir, env: withCommands(bashEnv(process.env)), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => p.kill('SIGKILL'), TESTS_MS);
  try {
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out: `${out}\n${err}` };
  } finally { clearTimeout(timer); }
};

/** Whether a directory holds a test file anywhere in it, past what was installed for it. */
function hasTests(dir: string): boolean {
  return readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isDirectory()
    ? entry.name !== 'node_modules' && !entry.name.startsWith('.') && hasTests(join(dir, entry.name))
    : entry.name.endsWith('.test.ts'));
}

/** What a kit of the agent's own starts from: its first tool, and how it is shown to work. */
export interface Scaffold { name: string; description: string; script?: string; example?: { args: Record<string, unknown>; returns: string } }

/**
 * The files of a kit made by `kit scaffold`: its manifest, its one tool and that tool's test. They hold the name, the
 * description, the script and the example given, and nothing else: the agent reads and edits them as its own code.
 */
export function scaffoldFiles(s: Scaffold): Record<string, string> {
  const tool = s.name.replace(/-/g, '_');
  const body = s.script?.trim() || `return ${JSON.stringify(`${tool} is not written yet.`)};`;
  const properties = Object.fromEntries(Object.entries(s.example?.args ?? {}).map(([key, value]) => [key, { type: typeof value === 'number' || typeof value === 'boolean' ? typeof value : 'string' }]));
  const index = [
    `// ${s.name}: ${s.description.replace(/\s+/g, ' ')}`,
    '//',
    '// The script below runs as the body of an async function given `args` and `tools`. `await tools.NAME(args)` calls',
    '// one of the agent\'s other tools; what the script returns is the answer, as text (anything else as JSON).',
    '',
    'interface Env { core: { call: (tool: string, args: unknown) => Promise<string> } }',
    '',
    'async function main(args: any, tools: any): Promise<unknown> {',
    ...body.split('\n').map((line) => (line === '' ? '' : `  ${line}`)),
    '}',
    '',
    'export default function (env: Env) {',
    '  const tools = new Proxy({}, { get: (_, name) => (name === \'then\' ? undefined : (a: unknown) => env.core.call(String(name), a)) });',
    '  return {',
    '    tools: [{',
    `      spec: { name: ${JSON.stringify(tool)}, description: ${JSON.stringify(s.description)}, parameters: { type: 'object', properties: ${JSON.stringify(properties)} } },`,
    '      async run(args: unknown): Promise<string> {',
    '        const out = await main(args ?? {}, tools);',
    '        return typeof out === \'string\' ? out : out === undefined ? \'\' : JSON.stringify(out);',
    '      },',
    '    }],',
    '  };',
    '}',
    '',
  ].join('\n');
  const asked = s.example?.args ?? {};
  const expected = s.example?.returns ?? (s.script?.trim() ? undefined : `${tool} is not written yet.`);
  const test = [
    "import { expect, test } from 'bun:test';",
    "import kit from './index';",
    '',
    '// No agent runs in a test: a call to another of its tools fails here, and a test that needs one gives its own core.',
    "const core = { call: async (): Promise<string> => { throw new Error('no agent in a test'); } };",
    '',
    `test(${JSON.stringify(expected === undefined ? `${tool} is there` : `${tool} answers its example`)}, async () => {`,
    '  const [tool] = kit({ core }).tools;',
    ...(expected === undefined
      ? [`  expect(tool.spec.name).toBe(${JSON.stringify(tool)});`]
      : [`  expect(await tool.run(${JSON.stringify(asked)})).toBe(${JSON.stringify(expected)});`]),
    '});',
    '',
  ].join('\n');
  const manifest = { name: s.name, version: '0.1.0', api: KIT_API, entry: 'index.ts', private: true, description: s.description };
  return { 'kit.json': `${JSON.stringify(manifest, null, 2)}\n`, 'index.ts': index, 'index.test.ts': test };
}

/** Makes a kit to start from in the agent's own kit repository, beginning the repository when there is none, and commits it. */
async function scaffold(own: string, s: Scaffold): Promise<string> {
  if (!NAME.test(s.name)) throw new Error(`${s.name || '(none given)'} is no name for a kit: lowercase letters, digits and hyphens, beginning with a letter, at most 40`);
  if (s.description.trim() === '') throw new Error('say in `description` what the kit\'s tool does: it is what you read when you choose it');
  if (existsSync(join(own, s.name))) throw new Error(`${s.name} is in your kit repository already (${own}): edit it there, or choose another name`);
  if (!existsSync(join(own, '.git'))) {
    mkdirSync(own, { recursive: true });
    const made = await git(own, ['init', '-q']);
    if (!made.ok) throw new Error(`your kit repository could not be begun at ${own}: ${made.err}`);
    // What a kit installs for itself is not the kit: left out, it never makes the kit look changed or goes out with an offer.
    writeFileSync(join(own, '.gitignore'), 'node_modules/\n');
    // A body that has no one to sign commits as still commits its own work.
    if (!(await git(own, ['config', 'user.email'])).ok) {
      await git(own, ['config', 'user.name', 'teneral']);
      await git(own, ['config', 'user.email', 'teneral@localhost']);
    }
  }
  const at = join(own, s.name);
  mkdirSync(at);
  for (const [file, text] of Object.entries(scaffoldFiles(s))) writeFileSync(join(at, file), text);
  const paths = existsSync(join(own, '.gitignore')) ? [s.name, '.gitignore'] : [s.name];
  const added = await git(own, ['add', '--', ...paths]);
  const done = added.ok ? await git(own, ['commit', '-q', '-m', `scaffold ${s.name}`, '--', ...paths]) : added;
  if (!done.ok) throw new Error(`${s.name} was made in ${at} but not committed: ${done.err.slice(0, 300)}`);
  const tool = s.name.replace(/-/g, '_');
  return `made ${s.name} 0.1.0 in ${at} and committed it: kit.json, index.ts with the tool ${tool}, index.test.ts${s.example === undefined ? '' : ' with your example'}. Next: edit the files, run \`bun test\` in ${at}, commit there, then \`kit take ${s.name} from: "own"\`.`;
}

interface Listed { name: string; version: string; api: unknown; description: string; keywords: string[]; manifest: Record<string, unknown> }

async function git(dir: string, args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  const p = Bun.spawn(['git', ...args], { cwd: dir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { ok: code === 0, out, err: err.trim() };
}

/** The store of one repository, fetched to its head; the commit read from, and whether that is fresh. */
async function fetched(kitsDir: string, source: string, at?: string): Promise<{ store: string; commit: string; stale: string }> {
  const store = join(kitsDir, '.source', createHash('sha256').update(source).digest('hex').slice(0, 16));
  if (!existsSync(join(store, 'HEAD'))) {
    mkdirSync(store, { recursive: true });
    const made = await git(store, ['init', '-q', '--bare']);
    if (!made.ok) throw new Error(`no store could be made for ${source}: ${made.err}`);
  }
  if (at !== undefined) {
    // A pinned commit: what the species named, and nothing newer. One already in the store is read with no request.
    const has = async (): Promise<boolean> => (await git(store, ['cat-file', '-e', `${at}^{commit}`])).ok;
    if (!(await has())) {
      const got = await git(store, ['fetch', '-q', '--depth', '1', source, at]);
      if (!got.ok || !(await has())) throw new Error(`${source} could not be fetched at ${at.slice(0, 12)}, where your species pins it: ${got.err.slice(0, 300)}`);
    }
    return { store, commit: at, stale: '' };
  }
  const got = await git(store, ['fetch', '-q', '--depth', '1', source, 'HEAD']);
  if (got.ok) await git(store, ['update-ref', 'refs/kits/head', 'FETCH_HEAD']);
  const head = await git(store, ['rev-parse', '--verify', '-q', 'refs/kits/head^{commit}']);
  if (!head.ok) throw new Error(`${source} could not be fetched, and nothing of it was fetched before: ${got.err.slice(0, 300)}`);
  return { store, commit: head.out.trim(), stale: got.ok ? '' : `It could not be fetched now (${got.err.slice(0, 200)}); this is what was there at the last fetch.` };
}

async function listed(store: string, commit: string): Promise<Listed[]> {
  const tree = await git(store, ['ls-tree', '-d', '--name-only', commit]);
  const kits: Listed[] = [];
  for (const name of tree.out.split('\n').filter((line) => NAME.test(line)).sort()) {
    const file = await git(store, ['show', `${commit}:${name}/kit.json`]);
    if (!file.ok) continue;
    try {
      const m = JSON.parse(file.out) as Record<string, unknown>;
      if (m.name !== name) continue;
      kits.push({ name, version: String(m.version ?? ''), api: m.api, description: typeof m.description === 'string' ? m.description : '', keywords: Array.isArray(m.keywords) ? m.keywords.map(String) : [], manifest: m });
    } catch { /* a kit whose manifest does not parse is not on the list */ }
  }
  return kits;
}

const SHA256 = /^[0-9a-f]{64}$/;
const fitsApi = (api: unknown): boolean => api === KIT_API;

/** The machines a kit's archive may be made for, as `process.arch` names them. */
const ARCHES = ['x64', 'arm64'];

/**
 * The archives a kit's manifest asks for, for a machine of `arch`, as the organs' cache takes them.
 * An archive is given once, when it serves every machine (`{ url, sha256, dir }`), or once for each
 * kind of machine it was built for (`{ "x64": { ... }, "arm64": { ... } }`). Throws on a manifest it
 * will not take, and on a kit that has nothing for this machine: that is found out here and said,
 * not by a program that will not start.
 */
function archives(kit: string, manifest: Record<string, unknown>, arch: string): { part: string; organ: Organ; path?: string }[] {
  const fetch = manifest.fetch;
  if (fetch === undefined) return [];
  if (fetch === null || typeof fetch !== 'object' || Array.isArray(fetch)) throw new Error(`${kit}: its \`fetch\` must name archives`);
  return Object.entries(fetch as Record<string, unknown>).map(([part, given]) => {
    const where = `${kit}: its archive \`${part}\``;
    if (!NAME.test(part)) throw new Error(`${where} is not named in lowercase letters, digits and hyphens`);
    if (given === null || typeof given !== 'object' || Array.isArray(given)) throw new Error(`${where} is not an archive`);
    let value = given as Record<string, unknown>;
    if (!('url' in value)) {
      const made = Object.keys(value);
      const stray = made.filter((name) => !ARCHES.includes(name));
      if (made.length === 0 || stray.length > 0) throw new Error(`${where} must give \`url\` and \`sha256\`, or one such pair for each of ${ARCHES.join(', ')}${stray.length > 0 ? `; it names ${stray.join(', ')}` : ''}`);
      const mine = value[arch];
      if (mine === undefined) throw new Error(`${where} is made for ${made.join(', ')} and this machine is ${arch}: the kit has nothing for it`);
      if (mine === null || typeof mine !== 'object' || Array.isArray(mine)) throw new Error(`${where} for ${arch} is not an archive`);
      value = mine as Record<string, unknown>;
    }
    const { url, sha256, dir = '', path } = value;
    if (path !== undefined && (typeof path !== 'string' || path.startsWith('/') || path.split('/').includes('..'))) throw new Error(`${where} names a \`path\` outside itself`);
    if (typeof url !== 'string' || !/^https:\/\/[^\s]+\.(tar\.gz|tgz|zip)$/.test(url.split(/[?#]/)[0]!)) throw new Error(`${where} must come from an https address of a .tar.gz or .zip`);
    if (typeof sha256 !== 'string' || !SHA256.test(sha256)) throw new Error(`${where} has no sha256 of 64 lowercase hex digits: an archive is kept only when it is the one that was pinned`);
    if (typeof dir !== 'string' || dir.startsWith('/') || dir.split('/').includes('..')) throw new Error(`${where} names a \`dir\` outside itself`);
    return { part, organ: { name: `${kit}-${part}`.slice(0, 40), url, sha256, dir }, ...(path === undefined ? {} : { path }) };
  });
}

/** `trees`: for each kit, the id git gives its directory at that commit. What is laid out here is held to it. */
export interface Primal { commit: string; kits: string[]; trees: Record<string, string> }
/**
 * The kits the agent has that are not what the repository each came from publishes now. Told by what the kit holds,
 * not by its version: a kit mended under the same version is behind all the same. A primal kit is left out, since
 * the species says which one the agent has; so is one the body could not load, which comes with the species. A
 * repository that cannot be asked now is read as it was last fetched; one never fetched says nothing.
 */
export async function kitsBehind(kitsDir: string, o: { primal?: Primal | null } = {}): Promise<{ name: string; yours: string; published: string; source: string }[]> {
  const behind: { name: string; yours: string; published: string; source: string }[] = [];
  const heads = new Map<string, { store: string; commit: string; kits: Listed[] } | null>();
  for (const [name, have] of Object.entries(readInstalled(kitsDir)).sort(([a], [b]) => a.localeCompare(b))) {
    if (o.primal?.kits.includes(name)) continue;
    if (!heads.has(have.source)) {
      try { const { store, commit } = await fetched(kitsDir, have.source); heads.set(have.source, { store, commit, kits: await listed(store, commit) }); }
      catch { heads.set(have.source, null); }
    }
    const head = heads.get(have.source);
    const kit = head?.kits.find((k) => k.name === name);
    if (head === null || head === undefined || kit === undefined || !fitsApi(kit.api)) continue;
    const tree = await git(head.store, ['rev-parse', '--verify', '-q', `${head.commit}:${name}`]);
    let mine: string;
    try { mine = gitTreeOf(join(kitsDir, name)); } catch { continue; }
    if (tree.ok && tree.out.trim() !== mine) behind.push({ name, yours: have.version, published: kit.version, source: have.source });
  }
  return behind;
}

/**
 * The kits every agent of the species has, as the species pins them (species/primal.json): their names, and the commit
 * of the kits' repository they are taken at. null for a text that is not of that form, or names none.
 */
export function primalOf(text: string | undefined | null): Primal | null {
  try {
    const v = JSON.parse(text ?? '') as { commit?: unknown; kits?: unknown; trees?: unknown };
    if (typeof v.commit !== 'string' || !/^[0-9a-f]{40}$/.test(v.commit) || !Array.isArray(v.kits)) return null;
    const kits = v.kits.filter((k): k is string => typeof k === 'string' && NAME.test(k));
    const given = typeof v.trees === 'object' && v.trees !== null && !Array.isArray(v.trees) ? v.trees as Record<string, unknown> : {};
    // A kit pinned without its tree is not pinned: the commit says where to fetch, the tree says what it must be.
    const trees = Object.fromEntries(kits.flatMap((kit) => { const tree = given[kit]; return typeof tree === 'string' && /^[0-9a-f]{40}$/.test(tree) ? [[kit, tree]] : []; }));
    return kits.length === 0 || kits.some((kit) => trees[kit] === undefined) ? null : { commit: v.commit, kits, trees };
  } catch { return null; }
}

export function kitTool(kitsDir: string, o: { repository?: string; changed?: () => Promise<string>; get?: typeof fetch; arch?: string; primal?: Primal | null; tests?: KitTests } = {}): Tool {
  const primal = o.primal ?? null;
  const arch = o.arch ?? process.arch;
  const home = o.repository ?? KITS_REPOSITORY;
  const own = ownKitsOf(kitsDir);
  const tests = o.tests ?? runTests;
  const changed = o.changed ?? (async () => '');
  return {
    spec: {
      name: 'kit',
      description: [
        'Equipment you take when the work needs it: tools, sensors and programs that are no part of your body. Taking one is no mutation and runs no gate; it is yours from your next request.',
        `Kits are published in one place, ${home}, one directory a kit.`,
        '`list` shows every kit there with what it is for, and which you have; `query` narrows it to the kits whose name, description or keywords hold all its words.',
        '`show` gives one kit\'s own description. `take` installs it, or the newer version of one you have; one that brings a large program downloads it then, which may take minutes. `drop` removes it.',
        '`from` names another repository of the same shape: only while your owner is the one asking you for it.',
        'Kits of your own are in your memory\'s kit repository; `from: "own"` takes one, and no word from your owner is needed.',
        '`scaffold` makes a kit there to start from, from a `script` that becomes its tool and an `example` that becomes its test.',
        ...(primal === null ? [] : [`Some are primal: every agent of your species has them, at the commit the species pins, and they are not dropped: ${primal.kits.join(', ')}.`]),
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'show', 'take', 'drop', 'scaffold'] },
          name: { type: 'string', description: 'The kit, for show, take, drop and scaffold.' },
          query: { type: 'string', description: 'Words to look for, for list.' },
          from: { type: 'string', description: '"own" for your own kit repository; or another repository than the species\' own, and then your owner must be asking now.' },
          description: { type: 'string', description: 'For scaffold: what the kit\'s tool does.' },
          script: { type: 'string', description: 'For scaffold: JavaScript, as for the `script` tool, run as the body of an async function given `args` and `tools`; what it returns is the answer. Without it the tool says it is not written yet.' },
          example: { type: 'object', description: 'For scaffold: `{ args, returns }`, a call and the text it answers; it becomes the kit\'s test and types its parameters.', properties: { args: { type: 'object' }, returns: { type: 'string' } } },
        },
        required: ['action'],
      },
    },
    async run(args: unknown, ctx: ToolContext): Promise<string> {
      const a = (args ?? {}) as { action?: unknown; name?: unknown; query?: unknown; from?: unknown; description?: unknown; script?: unknown; example?: unknown };
      if (a.action === 'scaffold') {
        const ex = a.example as { args?: unknown; returns?: unknown } | undefined;
        const example = ex !== null && typeof ex === 'object' && ex.args !== null && typeof ex.args === 'object' && !Array.isArray(ex.args)
          ? { args: ex.args as Record<string, unknown>, returns: typeof ex.returns === 'string' ? ex.returns : JSON.stringify(ex.returns) ?? '' }
          : undefined;
        return await scaffold(own, {
          name: typeof a.name === 'string' ? a.name.trim() : '',
          description: typeof a.description === 'string' ? a.description.trim() : '',
          ...(typeof a.script === 'string' && a.script.trim() !== '' ? { script: a.script } : {}),
          ...(example === undefined ? {} : { example }),
        });
      }
      const named = typeof a.from === 'string' && a.from.trim() !== '' ? a.from.trim() : home;
      const source = named === 'own' ? own : named;
      if (source === own && !existsSync(join(own, '.git'))) throw new Error(`you have no kit repository of your own yet: it is ${own}, a git repository of one directory a kit. \`kit scaffold <name>\` begins one, with a kit to start from`);
      if (source !== home && source !== own) {
        const now = ctx.past.latest('stimulus');
        if (!(now?.type === 'stimulus' && fromOwner(now.source))) throw new Error(`${source} is not where your species publishes its kits, and what a kit holds runs in your body. A kit from another place is taken only while your owner is the one asking for it: ask them for it, or build what you need as a kit of your own with \`scaffold\``);
      }
      mkdirSync(kitsDir, { recursive: true });
      const installed = readInstalled(kitsDir);
      const name = typeof a.name === 'string' ? a.name.trim() : '';

      const pinned = primal !== null && source === home && primal.kits.includes(name);
      if (a.action === 'drop') {
        if (pinned) throw new Error(`${name} is primal: every agent of your species has it, and it is not dropped. What you would have otherwise is a change to the species (species/primal.json)`);
        if (installed[name] === undefined) throw new Error(`you have no kit named ${name || '(none given)'}. Yours: ${Object.keys(installed).join(', ') || 'none'}`);
        delete installed[name];
        writeInstalled(kitsDir, installed);
        rmSync(join(kitsDir, name), { recursive: true, force: true });
        return `dropped ${name}. ${await changed()}`.trim();
      }

      // A primal kit is shown and taken as the species pins it, whatever was published since.
      const { store, commit, stale } = await fetched(kitsDir, source, pinned && (a.action === 'take' || a.action === 'show') ? primal!.commit : undefined);
      const kits = await listed(store, commit);
      const mark = (kit: Listed): string => {
        const have = installed[kit.name];
        let fits = fitsApi(kit.api) ? '' : ` [written for kit api ${String(kit.api)}; yours is ${KIT_API}, so it would not load]`;
        // Said in the list, before anything is taken: a kit that has nothing for this machine, or whose archives are misnamed.
        if (fits === '') { try { archives(kit.name, kit.manifest, arch); } catch (err) { fits = ` [not for you to take: ${(err instanceof Error ? err.message : String(err)).replace(`${kit.name}: `, '')}]`; } }
        return `${have === undefined ? '' : have.version === kit.version ? ' [yours]' : ` [yours at ${have.version}; \`take\` brings ${kit.version}]`}${fits}`;
      };

      // What only the owner can give, said before the kit is taken: a kit that has a setup is set up by them.
      const needs = (kit: Listed): string => (typeof kit.manifest.setup === 'object' && kit.manifest.setup !== null ? ` Your owner sets it up: ./one setup ${kit.name}.` : '');
      if (a.action === 'list') {
        const words = typeof a.query === 'string' ? a.query.toLowerCase().split(/\s+/).filter((word) => word !== '') : [];
        const found = kits.filter((kit) => { const text = `${kit.name} ${kit.description} ${kit.keywords.join(' ')}`.toLowerCase(); return words.every((word) => text.includes(word)); });
        const elsewhere = Object.entries(installed).filter(([n, rec]) => rec.source !== source || !kits.some((kit) => kit.name === n)).map(([n, rec]) => `- ${n} ${rec.version} [yours, from ${rec.source}]`);
        return [
          `${source} at ${commit.slice(0, 12)}: ${kits.length} ${kits.length === 1 ? 'kit' : 'kits'}${words.length > 0 ? `, ${found.length} with "${words.join(' ')}"` : ''}.`,
          ...found.map((kit) => `- ${kit.name} ${kit.version}${mark(kit)}: ${kit.description || '(it does not say what it is for)'}${needs(kit)}`),
          ...(elsewhere.length > 0 ? ['Yours and not on this list:', ...elsewhere] : []),
          ...(stale === '' ? [] : [stale]),
        ].join('\n');
      }

      const kit = kits.find((k) => k.name === name);
      if (kit === undefined) throw new Error(`${source} has no kit named ${name || '(none given)'}. It has: ${kits.map((k) => k.name).join(', ') || 'none'}`);

      if (a.action === 'show') {
        const manifest = await git(store, ['show', `${commit}:${name}/kit.json`]);
        const readme = await git(store, ['show', `${commit}:${name}/README.md`]);
        const files = await git(store, ['ls-tree', '-r', '--name-only', commit, `${name}/`]);
        return [`${name} ${kit.version}${mark(kit)}, in ${source} at ${commit.slice(0, 12)}`, '', manifest.out.trim(), '', readme.ok ? readme.out.trim().slice(0, SHOWN_CAP) : '(it has no README.md)', '', `Files: ${files.out.trim().split('\n').join(', ').slice(0, 1500)}`, ...(stale === '' ? [] : ['', stale])].join('\n');
      }

      if (a.action === 'take') {
        if (!fitsApi(kit.api)) throw new Error(`${name} ${kit.version} was written for kit api ${String(kit.api)}, and your body gives ${KIT_API}: it would not load`);
        // Laid out beside its place and moved there whole, so a body that reads the kits never finds half of one.
        // What a take that was killed left laid out is removed first: nothing else ever would.
        dropLeftUnfinished([kitsDir], Date.now(), TAKING);
        const stage = mkdtempSync(join(kitsDir, TAKE_PREFIX));
        try {
          const out = await git(store, ['--work-tree', stage, 'checkout', '-q', commit, '--', name]);
          if (!out.ok || !existsSync(join(stage, name, 'kit.json'))) throw new Error(`${name} could not be laid out: ${out.err.slice(0, 300)}`);
          // What is too large for a repository: downloaded, kept only with its pinned hash, unpacked in the organs' cache.
          const wanted = archives(name, JSON.parse(readFileSync(join(stage, name, 'kit.json'), 'utf8')) as Record<string, unknown>, arch);
          const fetchedNow: Record<string, { sha256: string; dir: string; path?: string }> = {};
          if (wanted.length > 0) {
            const root = dirname(dirname(kitsDir));
            const organs = wanted.map((w) => w.organ);
            const missing = await fetchMissing(root, organs, { ...(o.get ? { get: o.get } : {}) });
            if (missing.length > 0) throw new Error(`${name} was not taken: ${missing.join('; ')}`);
            const ready = await provideOrgans(root, organs, { verify: false });
            if (ready.problem !== undefined) throw new Error(`${name} was not taken: ${ready.problem}`);
            for (const w of wanted) fetchedNow[w.part] = { sha256: w.organ.sha256, dir: w.organ.dir, ...(w.path === undefined ? {} : { path: w.path }) };
          }
          // The agent's own work is taken only with its tests passing, before it is put where the body reads it.
          if (source === own && hasTests(join(stage, name))) {
            const ran = await tests(join(stage, name));
            if (ran.code !== 0) {
              const lines = ran.out.split('\n').map((line) => line.trimEnd()).filter((line) => line !== '');
              const failed = lines.find((line) => line.includes('(fail)')) ?? lines.slice(-5).join('\n');
              throw new Error(`${name} was not taken: its tests fail. ${failed.slice(0, 1000)}`);
            }
          }
          // A primal kit is the one the species pinned or it is not taken: whatever the store or the repository gave.
          // The agent's own in its place is its own to run.
          const pinnedTree = source !== own && primal?.kits.includes(name) ? primal.trees[name] : undefined;
          if (pinnedTree !== undefined && gitTreeOf(join(stage, name)) !== pinnedTree) throw new Error(`${name} was not taken: what ${source} gave at ${commit.slice(0, 12)} is not the kit your species pins`);
          const was = installed[name];
          rmSync(join(kitsDir, name), { recursive: true, force: true });
          renameSync(join(stage, name), join(kitsDir, name));
          installed[name] = { version: kit.version, source, commit, sha256: kitHash(join(kitsDir, name)), ...(wanted.length > 0 ? { fetched: fetchedNow } : {}) };
          writeInstalled(kitsDir, installed);
          const said = await changed();
          return `${was === undefined ? 'took' : `took, in place of ${was.version},`} ${name} ${kit.version} from ${source} at ${commit.slice(0, 12)}.${needs(kit)} ${said}`.trim();
        } finally { rmSync(stage, { recursive: true, force: true }); }
      }
      throw new Error('action must be list, show, take, drop or scaffold');
    },
  };
}
