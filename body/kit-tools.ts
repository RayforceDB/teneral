import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fromOwner } from '../brain/owned';
import { pastOf } from './asked';
import { KIT_API, kitHash, readInstalled, writeInstalled } from './kits';
import type { Tool, ToolContext } from './tools';

// The `kit` tool: how an agent finds a kit, takes it and drops it (body/kits.ts says what a kit is).
//
// Kits are published in one place, the species' kit repository: one directory a kit, each with its
// `kit.json` and, when it has more to say, a README.md. Nothing is cloned to look: the tool fetches
// the head of that repository into a store of its own beside the kits and reads from there.
// A kit from anywhere else is taken only while the agent's owner is the one asking: a repository
// named in a message or on a page is somebody's text, and what it holds would run in the body.

/** Where the species publishes its kits. `TENERAL_KITS_REPOSITORY` names another, for a fork of the species. */
export const KITS_REPOSITORY = 'https://github.com/RayforceDB/teneral-kits';

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const SHOWN_CAP = 6000;

interface Listed { name: string; version: string; api: unknown; description: string; keywords: string[] }

async function git(dir: string, args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  const p = Bun.spawn(['git', ...args], { cwd: dir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { ok: code === 0, out, err: err.trim() };
}

/** The store of one repository, fetched to its head; the commit read from, and whether that is fresh. */
async function fetched(kitsDir: string, source: string): Promise<{ store: string; commit: string; stale: string }> {
  const store = join(kitsDir, '.source', createHash('sha256').update(source).digest('hex').slice(0, 16));
  if (!existsSync(join(store, 'HEAD'))) {
    mkdirSync(store, { recursive: true });
    const made = await git(store, ['init', '-q', '--bare']);
    if (!made.ok) throw new Error(`no store could be made for ${source}: ${made.err}`);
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
      kits.push({ name, version: String(m.version ?? ''), api: m.api, description: typeof m.description === 'string' ? m.description : '', keywords: Array.isArray(m.keywords) ? m.keywords.map(String) : [] });
    } catch { /* a kit whose manifest does not parse is not on the list */ }
  }
  return kits;
}

export function kitTool(kitsDir: string, o: { repository?: string; changed?: () => Promise<string> } = {}): Tool {
  const home = o.repository ?? KITS_REPOSITORY;
  const changed = o.changed ?? (async () => '');
  return {
    spec: {
      name: 'kit',
      description: [
        'Equipment you take when the work needs it: tools, sensors and programs that are no part of your body. Taking one is no mutation and runs no gate; it is yours from your next request.',
        `Kits are published in one place, ${home}, one directory a kit.`,
        '`list` shows every kit there with what it is for, and which you have; `query` narrows it to the kits whose name, description or keywords hold all its words.',
        '`show` gives one kit\'s own description. `take` installs it, or the newer version of one you have. `drop` removes it.',
        '`from` names another repository of the same shape: only while your owner is the one asking you for it.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'show', 'take', 'drop'] },
          name: { type: 'string', description: 'The kit, for show, take and drop.' },
          query: { type: 'string', description: 'Words to look for, for list.' },
          from: { type: 'string', description: 'Another repository than the species\' own. Your owner must be asking now.' },
        },
        required: ['action'],
      },
    },
    async run(args: unknown, ctx: ToolContext): Promise<string> {
      const a = (args ?? {}) as { action?: unknown; name?: unknown; query?: unknown; from?: unknown };
      const source = typeof a.from === 'string' && a.from.trim() !== '' ? a.from.trim() : home;
      if (source !== home) {
        const now = pastOf(ctx).latest('stimulus');
        if (!(now?.type === 'stimulus' && fromOwner(now.source))) throw new Error(`${source} is not where your species publishes its kits, and what a kit holds runs in your body. A kit from another place is taken only while your owner is the one asking for it`);
      }
      mkdirSync(kitsDir, { recursive: true });
      const installed = readInstalled(kitsDir);
      const name = typeof a.name === 'string' ? a.name.trim() : '';

      if (a.action === 'drop') {
        if (installed[name] === undefined) throw new Error(`you have no kit named ${name || '(none given)'}. Yours: ${Object.keys(installed).join(', ') || 'none'}`);
        delete installed[name];
        writeInstalled(kitsDir, installed);
        rmSync(join(kitsDir, name), { recursive: true, force: true });
        return `dropped ${name}. ${await changed()}`.trim();
      }

      const { store, commit, stale } = await fetched(kitsDir, source);
      const kits = await listed(store, commit);
      const mark = (kit: Listed): string => {
        const have = installed[kit.name];
        const fits = kit.api === KIT_API ? '' : ` [written for kit api ${String(kit.api)}; yours is ${KIT_API}, so it would not load]`;
        return `${have === undefined ? '' : have.version === kit.version ? ' [yours]' : ` [yours at ${have.version}; \`take\` brings ${kit.version}]`}${fits}`;
      };

      if (a.action === 'list') {
        const words = typeof a.query === 'string' ? a.query.toLowerCase().split(/\s+/).filter((word) => word !== '') : [];
        const found = kits.filter((kit) => { const text = `${kit.name} ${kit.description} ${kit.keywords.join(' ')}`.toLowerCase(); return words.every((word) => text.includes(word)); });
        const elsewhere = Object.entries(installed).filter(([n, rec]) => rec.source !== source || !kits.some((kit) => kit.name === n)).map(([n, rec]) => `- ${n} ${rec.version} [yours, from ${rec.source}]`);
        return [
          `${source} at ${commit.slice(0, 12)}: ${kits.length} ${kits.length === 1 ? 'kit' : 'kits'}${words.length > 0 ? `, ${found.length} with "${words.join(' ')}"` : ''}.`,
          ...found.map((kit) => `- ${kit.name} ${kit.version}${mark(kit)}: ${kit.description || '(it does not say what it is for)'}`),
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
        if (kit.api !== KIT_API) throw new Error(`${name} ${kit.version} was written for kit api ${String(kit.api)}, and your body gives ${KIT_API}: it would not load`);
        // Laid out beside its place and moved there whole, so a body that reads the kits never finds half of one.
        const stage = mkdtempSync(join(kitsDir, '.take-'));
        try {
          const out = await git(store, ['--work-tree', stage, 'checkout', '-q', commit, '--', name]);
          if (!out.ok || !existsSync(join(stage, name, 'kit.json'))) throw new Error(`${name} could not be laid out: ${out.err.slice(0, 300)}`);
          const was = installed[name];
          rmSync(join(kitsDir, name), { recursive: true, force: true });
          renameSync(join(stage, name), join(kitsDir, name));
          installed[name] = { version: kit.version, source, commit, sha256: kitHash(join(kitsDir, name)) };
          writeInstalled(kitsDir, installed);
          const said = await changed();
          return `${was === undefined ? 'took' : `took, in place of ${was.version},`} ${name} ${kit.version} from ${source} at ${commit.slice(0, 12)}. ${said}`.trim();
        } finally { rmSync(stage, { recursive: true, force: true }); }
      }
      throw new Error('action must be list, show, take or drop');
    },
  };
}
