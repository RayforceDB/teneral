import { spawnSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SUBAGENT_KIND, subagents } from '../../body/subagents';
import { readEvents } from '../../brain/journal';
import { ownerCommand } from '../../species/offer';
import { installRoot } from '../../stem/supervisor';
import { interrupt, tell } from '../owner';
import { clean } from '../tui/text';
import { PAGE, STYLE } from './page';
import { Session } from './state';

// The agent's page: `./one web` (docs/plans/2026-12-01-web-page-design.md).
//
// It is a window, as `./one talk` is: it does not start the agent and closing it stops nothing.
// What the owner sends from it goes where a line typed at the terminal goes (keeper/owner.ts), and
// what it shows is read from the journal. It has no store of its own.
//
// It is a plain program that is told where to listen and under what address its owner sees it. It
// knows nothing of a container: `one` runs it in the agent's, with a port of this machine's
// loopback address led to it, and without one it listens there by itself.
//
// A port on the loopback address is open to every page the owner's browser has open, so whoever
// asks has to show the secret of this run (in the address once, in a cookie after), has to name
// the host this server was told is its own, and, to change anything, has to be the page itself.

const COOKIE = 'teneral_web';
/** The most of a change that is sent to a browser: the rest is read with git. */
const CHANGE_LINES = 3000;
const STEPS = 40;

export interface WebOptions {
  root: string;
  /** Where to listen. */
  host: string;
  port: number;
  /** The address the owner opens, when it is not where this listens (a container's port led to another). */
  url?: string;
  /** The secret of this run. Made when not given. */
  secret?: string;
  env?: Record<string, string | undefined>;
  pollMs?: number;
}

export interface Web {
  /** The address to open, the secret in it. */
  address: string;
  /** Answers one request: what `Bun.serve` is given, and what a test asks without a socket. */
  fetch: (request: Request) => Promise<Response>;
  stop: () => void;
}

const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const refused = (status: number, why: string): Response => new Response(`${why}\n`, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The page's script, made ready for a browser once: Bun does it, and nothing else is needed for it. */
async function script(): Promise<string> {
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, 'app.ts')], target: 'browser', minify: false });
  if (!built.success || built.outputs.length === 0) throw new Error(`the page's script could not be made ready: ${built.logs.map(String).join('; ').slice(0, 400)}`);
  return built.outputs[0]!.text();
}

/** A change as the owner reads it before approving: by file, each line with what it is. */
function changeOf(root: string, from: string, commit: string): { files: { path: string; lines: { kind: '+' | '-' | ' ' | '@'; text: string }[] }[]; cut: boolean } | { why: string } {
  if (!/^[0-9a-f]{40}$/.test(commit) || !/^[0-9a-f]{40}$/.test(from)) return { why: 'a change is named by two whole commits' };
  const r = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '-U3', from, commit], { cwd: root, encoding: 'utf8', timeout: 20_000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return { why: clean(r.stderr ?? '').slice(0, 300) || 'git could not show the change' };
  const files: { path: string; lines: { kind: '+' | '-' | ' ' | '@'; text: string }[] }[] = [];
  let count = 0;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('diff --git ')) { files.push({ path: clean(line.replace(/^diff --git a\/.* b\//, '')), lines: [] }); continue; }
    const file = files.at(-1);
    if (file === undefined || /^(index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode)/.test(line)) continue;
    if (count >= CHANGE_LINES) return { files, cut: true };
    const kind = line[0] === '+' ? '+' : line[0] === '-' ? '-' : line[0] === '@' ? '@' : ' ';
    file.lines.push({ kind, text: clean(kind === '@' ? line : line.slice(1)) });
    count += 1;
  }
  return { files, cut: false };
}

/** A worker's own last steps, from its own journal: as `peek` shows them to the agent. */
function stepsOf(root: string, journal: string, name: string): { lines: { kind: 'told' | 'said' | 'tool' | 'result'; text: string }[] } | { why: string } {
  let record;
  try { record = subagents(readEvents(journal).filter((e) => e.type === 'note' && e.kind === SUBAGENT_KIND)).get(name); } catch { record = undefined; }
  if (record === undefined) return { why: `no worker named ${clean(name).slice(0, 40)}` };
  // Its journal lies under the install, wherever the note says the agent sees it.
  const file = join(root, '.teneral', 'subagents', record.dir.split('/').at(-1) ?? '', 'journal.jsonl');
  if (!existsSync(file)) return { why: 'its journal is not there any more' };
  const flat = (text: string, most: number): string => clean(text).replace(/\s+/g, ' ').slice(0, most);
  const lines = readEvents(file).flatMap((e): { kind: 'told' | 'said' | 'tool' | 'result'; text: string }[] => (
    e.type === 'stimulus' ? [{ kind: 'told', text: flat(e.text, 600) }]
    : e.type === 'assistant' && e.text.trim() !== '' ? [{ kind: 'said', text: flat(e.text, 1200) }]
    : e.type === 'tool.intent' ? [{ kind: 'tool', text: `${clean(e.name)}  ${flat(JSON.stringify(e.args), 300)}` }]
    : e.type === 'tool.result' && e.ok === false ? [{ kind: 'result', text: flat(String(e.output), 300) }] : []));
  return { lines: lines.slice(-STEPS) };
}

export async function web(o: WebOptions): Promise<Web> {
  const secret = o.secret ?? randomBytes(24).toString('base64url');
  const base = new URL(o.url ?? `http://${o.host === '0.0.0.0' || o.host === '::' ? '127.0.0.1' : o.host}:${o.port}`);
  const session = new Session(o.root, o.env ?? process.env);
  const js = await script();
  const encoder = new TextEncoder();
  const streams = new Set<{ send: () => void }>();
  const timer = setInterval(() => { if (session.poll()) for (const s of streams) s.send(); }, o.pollMs ?? 250);
  // Where the agent stands can change with no line added: its supervisor went away, a mutation was approved elsewhere.
  const slow = setInterval(() => { session.version += 1; for (const s of streams) s.send(); }, 2000);

  const cookieOf = (request: Request): string => (new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(request.headers.get('cookie') ?? '')?.[1] ?? '');

  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    // The host a browser was told to ask: a name somebody pointed at this address is not it.
    if ((request.headers.get('host') ?? url.host) !== base.host) return refused(421, 'this is not the address of this page');
    const shown = url.searchParams.get('k') ?? '';
    if (request.method === 'GET' && url.pathname === '/' && shown !== '') {
      if (!same(shown, secret)) return refused(403, 'this address is of another run of ./one web: run it again for the one that holds');
      return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': `${COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/` } });
    }
    if (!same(cookieOf(request), secret)) return refused(403, 'open the address ./one web printed: it carries what this page asks for');
    if (request.method !== 'GET') {
      // Only the page itself changes anything: a request another site had the browser make names that site.
      if ((request.headers.get('origin') ?? '') !== base.origin) return refused(403, 'only this page sends this');
      let body: Record<string, unknown> = {};
      try { const parsed: unknown = await request.json(); if (typeof parsed === 'object' && parsed !== null) body = parsed as Record<string, unknown>; } catch { return refused(400, 'not JSON'); }
      if (request.method !== 'POST') return refused(405, 'POST');
      if (url.pathname === '/say') {
        const text = typeof body.text === 'string' ? body.text : '';
        if (text.trim() === '' || text.length > 200_000) return json({ why: 'a line is 1 to 200,000 characters' }, 400);
        session.said(text);
        tell(session.p.owner, text);
        for (const s of streams) s.send();
        return json({ ok: true });
      }
      if (url.pathname === '/interrupt') {
        if (!session.interruptible()) return json({ ok: false, why: 'the agent is in no turn to stop' });
        interrupt(session.p.owner);
        return json({ ok: true });
      }
      if (url.pathname === '/command') {
        const line = typeof body.line === 'string' ? body.line.trim() : '';
        const lines = /^\/[a-z]+( .*)?$/.test(line) && line.length <= 300 ? ownerCommand(o.root, line) : null;
        if (lines === null) return json({ why: 'that is no command this page runs' }, 400);
        session.version += 1;
        for (const s of streams) s.send();
        return json({ lines: clean(lines.join('\n')).split('\n') });
      }
      return refused(404, 'nothing is here');
    }
    if (url.pathname === '/') return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' } });
    if (url.pathname === '/app.js') return new Response(js, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' } });
    if (url.pathname === '/app.css') return new Response(STYLE, { headers: { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' } });
    if (url.pathname === '/change') {
      const waits = session.waiting();
      const commit = url.searchParams.get('commit') ?? '';
      // Only the change that waits is shown: this is no way to read the repository.
      if (waits === null || waits.commit !== commit) return json({ why: 'no mutation of that commit waits for you' }, 404);
      let from = '';
      try { from = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: session.p.live, encoding: 'utf8' }).stdout.trim(); } catch { /* said below */ }
      return json({ ...changeOf(o.root, from, commit), subject: clean(waits.subject), outside: waits.changes.map(clean) });
    }
    if (url.pathname === '/steps') return json(stepsOf(o.root, session.p.journal, url.searchParams.get('name') ?? ''));
    if (url.pathname === '/events') {
      const cols = Math.max(20, Math.min(400, Math.floor(Number(url.searchParams.get('cols')) || 100)));
      const sent = new Map<number, number>();
      let last = -1;
      let self: { send: () => void } | null = null;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          self = { send: () => {
            if (session.version === last) return;
            last = session.version;
            try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(session.frame(cols, sent))}\n\n`)); } catch { if (self !== null) streams.delete(self); }
          } };
          streams.add(self);
          self.send();
        },
        cancel() { if (self !== null) streams.delete(self); },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
    }
    return refused(404, 'nothing is here');
  };

  return {
    address: `${base.origin}/?k=${secret}`,
    fetch,
    stop: () => { clearInterval(timer); clearInterval(slow); streams.clear(); },
  };
}

if (import.meta.main) {
  // Where to listen, as `host:port`, and the address the owner opens when it is another: `one` says both in a container.
  const listen = /^(.+):(\d+)$/.exec(process.env.TENERAL_WEB_LISTEN ?? '127.0.0.1:0');
  if (listen === null) { console.error('TENERAL_WEB_LISTEN is host:port'); process.exit(2); }
  const [host, wanted] = [listen[1]!, Number(listen[2])];
  const root = installRoot(join(import.meta.dir, '..', '..', 'stem'));
  // The port is known once something listens on it; with 0, the system chooses a free one.
  const server = Bun.serve({ hostname: host, port: wanted, idleTimeout: 0, fetch: (request) => page.fetch(request) });
  const page = await web({ root, host, port: server.port ?? wanted, ...(process.env.TENERAL_WEB_URL ? { url: process.env.TENERAL_WEB_URL } : {}) });
  console.log(`The agent's page: ${page.address}`);
  console.log('It is for this machine alone. Ctrl-C ends the page; the agent goes on.');
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => { page.stop(); void server.stop(true); process.exit(0); });
}
