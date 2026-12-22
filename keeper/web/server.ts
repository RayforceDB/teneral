import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { onChange } from '../../brain/changes';
import { paths } from '../../stem/supervisor';
import { readEvents } from '../../brain/journal';
import { readState } from '../../stem/supervisor';
import { install, ownerCommand, publishing, reports } from '../../species/offer';
import { askBody } from '../door';

/** What the page may ask the body about its past. */
const PAST_ASKS = new Set(['episodes', 'merges', 'episode', 'around', 'known', 'lessons', 'find', 'chosen', 'tallied', 'stands']);
import { reportOf } from './report';
import { rate } from '../../brain/exam';
import { installRoot } from '../../stem/supervisor';
import { formatList, generations } from '../back';
import type { Answer as MemoryAnswer } from '../memory';
import { modelCommand } from '../model';
import { interrupt, leaveWord, tell } from '../owner';
import { IMAGES_PER_MESSAGE, IMAGE_MAX_BYTES, NotKept, describe, keepFitted, look, withMarkers } from '../tui/images';
import { clean } from '../tui/text';
import { formatUsage, type UsageAnswer } from '../usage';
import type { LivedRow } from '../../brain/lived-table';
import { MARK, PAGE, STYLE, initial } from './page';
import { Session } from './state';

// The agent's page: `./one web` (docs/plans/2026-12-01-web-page-design.md).
//
// It is a window, as `./one talk` is: it does not start the agent and closing it stops nothing.
// What the owner sends from it goes where a line typed at the terminal goes (keeper/owner.ts), and
// what it shows is the end of the journal as it grows, and what the running body answers of its
// past (body/door.ts). It has no store of its own.
//
// It is a plain program that is told where to listen and under what address its owner sees it. It
// knows nothing of a container: `one` runs it in the agent's, with a port of this machine's
// loopback address led to it, and without one it listens there by itself.
//
// A port on the loopback address is open to every page the owner's browser has open, so whoever
// asks has to show the secret of this run (in the address once, in a cookie after), has to name
// the host this server was told is its own, and, to change anything, has to be the page itself.

const COOKIE = 'teneral_web';
const STEPS = 40;
/** What a kept picture is served as, by how its name ends. No SVG: one opened by itself would be a page of this origin. */
const TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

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

/** A worker's own last steps, from its own journal: as `peek` shows them to the agent. */
async function stepsOf(root: string, journal: string, name: string): Promise<{ lines: { kind: 'told' | 'said' | 'tool' | 'result'; text: string }[] } | { why: string }> {
  // Where the worker lives is asked of the body; its own journal, which no database holds, is then read here.
  let record: { dir: string } | null;
  try { record = (await askBody<{ worker: { dir: string } | null }>(journal, 'worker', { name })).worker; } catch (err) { return { why: clean(err instanceof Error ? err.message : String(err)).slice(0, 300) }; }
  if (record === null) return { why: `no worker named ${clean(name).slice(0, 40)}` };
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

/**
 * What a tab of the page shows, as what it is: the numbers and the lists the terminal's commands are
 * made of, for the page to draw. The words of those commands stay what the terminal says; a page
 * has room for a bar and a card where a terminal has a line.
 */
async function viewOf(root: string, session: Session, what: string): Promise<unknown> {
  let current = '';
  try { current = readState(session.p).current; } catch { /* never started here */ }
  // What is of the agent's past is asked of the running body, which asks its database (body/door.ts): nothing of the journal is read here.
  const ask = <T>(name: string, args: Record<string, unknown> = {}): Promise<T> => askBody<T>(session.p.journal, name, args);
  switch (what) {
    case 'usage': {
      const r = await ask<UsageAnswer>('usage');
      return { spans: r.spans.map((x) => ({ name: clean(x.name), ...x.spent })), sources: r.sources.map((x) => ({ name: clean(x.name), ...x.spent, stimuli: x.stimuli, missingUsage: x.missingUsage, uncached: x.spent.input - x.spent.cached })) };
    }
    case 'generations':
      return { list: generations((await ask<{ list: LivedRow[] }>('lived')).list, current).map((g) => ({ commit: clean(g.commit).slice(0, 40), readyAt: g.readyAt === null ? null : Date.parse(g.readyAt), replies: g.replies, current: g.current })).reverse() };
    case 'memory': {
      const [{ health: h, facts, intentions }, page] = await Promise.all([ask<UsageAnswer>('usage'), ask<MemoryAnswer>('memory', { arg: '' })]);
      const part = (x: { questions: number } | undefined): { questions: number; share: number } | null => (x === undefined || x.questions === 0 ? null : { questions: x.questions, share: rate(x as Parameters<typeof rate>[0]) });
      return {
        state: h.state, reasons: h.reasons.map(clean), remembered: h.remembered, waiting: h.waiting, quarantined: h.quarantined, overdue: h.overdue,
        oldest: h.oldest === null ? null : Date.parse(h.oldest), facts, intentions,
        exam: h.exam === null ? null : { at: Date.parse(h.exam.at), recall: part(h.exam.recall), plain: part(h.exam.plain), told: part(h.exam.told), led: h.exam.led === undefined ? null : part(h.exam.led) },
        lines: clean(page.lines.join('\n')).split('\n'),
      };
    }
    case 'offers': {
      // How each stands is what the terminal's /publish says of it (species/offer.ts), and nothing worked out here.
      // Nobody is asked before an offer goes out: one that passed its check and is not sent yet is the agent's to send.
      let standing: ReturnType<typeof publishing> = { unsent: [], stale: [], sent: [], failed: 0 };
      try { standing = publishing(install(root)); } catch { /* an install that cannot be read: nothing is listed as unsent */ }
      const of = (rs: { commit: string }[]): Set<string> => new Set(rs.map((r) => r.commit));
      const unsent = of(standing.unsent), stale = of(standing.stale);
      const state = (r: ReturnType<typeof reports>[number]): string => (r.published !== undefined ? 'sent' : r.withdrawn !== undefined ? (r.withdrawn.why === 'stale' ? 'retired' : 'withdrawn')
        : r.what !== 'publish' ? (r.ok ? 'witnessed' : 'failed') : !r.ok ? 'failed' : unsent.has(r.commit) ? 'unsent' : stale.has(r.commit) ? 'stale' : 'replaced');
      return { unsent: standing.unsent.length, stale: standing.stale.length, list: reports(root).reverse().slice(0, 100).map((r) => ({
        state: state(r), what: r.what, ok: r.ok, commit: clean(r.commit).slice(0, 40), title: clean(r.title).slice(0, 300), at: Date.parse(r.at),
        ...(r.branch === undefined ? {} : { branch: clean(r.branch) }), ...(r.pr === undefined ? {} : { pr: r.pr }),
        files: r.files.length, outside: r.outside.length,
        ...(r.published === undefined ? {} : { url: /^https:\/\//.test(r.published.url) ? clean(r.published.url) : '' }), ...(r.withdrawn === undefined ? {} : { withdrawn: r.withdrawn.why ?? 'by you' }),
      })) };
    }
    default: return null;
  }
}

/**
 * A command of the terminal, run as the terminal runs it: the lines to show, or null for a line
 * that is none. What changes the agent goes where it goes from the terminal: a word on its memory
 * and a pulse to the owner's files, a model to `.env` after it was tried.
 */
async function command(root: string, session: Session, line: string, env: Record<string, string | undefined>): Promise<{ title: string; lines: string[] } | null> {
  const [name = '', ...rest] = line.trim().split(/\s+/);
  const arg = rest.join(' ');
  const current = (): string => { try { return readState(session.p).current; } catch { return ''; } };
  // What is of the agent's past is asked of the running body (body/door.ts); with none running that is said.
  const asked = async (title: string, lines: () => Promise<string[]>): Promise<{ title: string; lines: string[] }> => {
    try { return { title, lines: await lines() }; } catch (err) { return { title, lines: [`It could not be asked: ${err instanceof Error ? err.message : String(err)}`] }; }
  };
  switch (name) {
    case '/heart':
      if (arg !== '') return { title: 'a pulse', lines: ['/heart takes nothing after it.'] };
      tell(session.p.owner, '/heart');
      return { title: 'a pulse', lines: ['Asked for one pulse now: the agent looks at what is its own to do.'] };
    case '/memory':
      return asked("the agent's memory", async () => {
        const answer = await askBody<MemoryAnswer>(session.p.journal, 'memory', { arg });
        // The word goes to the body, which journals it between turns; this only says what was asked.
        if (answer.word !== undefined) leaveWord(session.p.owner, answer.word);
        return answer.lines;
      });
    case '/model': return { title: 'the model', lines: await modelCommand(root, arg) };
    case '/usage':
      if (arg !== '') return { title: 'what the requests cost', lines: ['/usage takes nothing after it.'] };
      return asked('what the requests cost', async () => formatUsage(await askBody<UsageAnswer>(session.p.journal, 'usage'), Date.now()));
    case '/generations':
      return asked('the generations it has lived in', async () => formatList(generations((await askBody<{ list: LivedRow[] }>(session.p.journal, 'lived')).list, current())).split('\n'));
    default: {
      const lines = ownerCommand(root, line);
      return lines === null ? null : { title: name.slice(1), lines };
    }
  }
}

export async function web(o: WebOptions): Promise<Web> {
  const secret = o.secret ?? randomBytes(24).toString('base64url');
  const base = new URL(o.url ?? `http://${o.host === '0.0.0.0' || o.host === '::' ? '127.0.0.1' : o.host}:${o.port}`);
  const session = await Session.over(o.root, o.env ?? process.env);
  const js = await script();
  const encoder = new TextEncoder();
  const streams = new Set<{ send: () => void }>();
  // The journal and the body's pulse are looked at when they are written.
  const reread = (): void => { if (session.poll()) for (const s of streams) s.send(); };
  const where = paths(o.root);
  const watched = [...new Set([dirname(where.journal), dirname(where.pulse)])].map((dir) => onChange(dir, reread, (why) => console.error(`[web] ${dir} cannot be watched (${why}): the open page will refresh on its timer`)));
  // Where the agent stands can change with nothing written: its supervisor went away, or a pulse grew old. That is told by the clock.
  const slow = setInterval(() => {
    if (!streams.size) return;
    session.poll(); // Catch up if the last write had no watch callback.
    session.version += 1;
    for (const s of streams) s.send();
  }, 2000);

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
      if (request.method !== 'POST') return refused(405, 'POST');
      if (url.pathname === '/image') {
        // An image the owner pasted or dropped: kept as the terminal keeps one, under memory/images/ by the hash of its bytes.
        if (Number(request.headers.get('content-length') ?? 0) > IMAGE_MAX_BYTES) return json({ why: `an image is at most ${IMAGE_MAX_BYTES / 1024 / 1024} MB` }, 400);
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (bytes.byteLength === 0 || bytes.byteLength > IMAGE_MAX_BYTES) return json({ why: `an image is at most ${IMAGE_MAX_BYTES / 1024 / 1024} MB` }, 400);
        try {
          const kept = await keepFitted(o.root, bytes);
          return json({ path: kept.path, label: describe(kept) });
        } catch (err) {
          return json({ why: err instanceof NotKept ? err.message : 'it could not be kept' }, 400);
        }
      }
      let body: Record<string, unknown> = {};
      try { const parsed: unknown = await request.json(); if (typeof parsed === 'object' && parsed !== null) body = parsed as Record<string, unknown>; } catch { return refused(400, 'not JSON'); }
      if (url.pathname === '/say') {
        const text = typeof body.text === 'string' ? body.text : '';
        const images = Array.isArray(body.images) ? body.images.filter((path): path is string => typeof path === 'string') : [];
        if (images.length > IMAGES_PER_MESSAGE || images.some((path) => look(o.root, path) === null)) return json({ why: `a message holds at most ${IMAGES_PER_MESSAGE} images, each one this page kept` }, 400);
        if ((text.trim() === '' && images.length === 0) || text.length > 200_000) return json({ why: 'a line is 1 to 200,000 characters' }, 400);
        const message = withMarkers(text, images);
        session.said(message);
        tell(session.p.owner, message);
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
        let answer: Awaited<ReturnType<typeof command>> = null;
        try {
          answer = /^\/[a-z]+( .*)?$/.test(line) && line.length <= 300 ? await command(o.root, session, line, o.env ?? process.env) : null;
        } catch (err) {
          answer = { title: line, lines: [`It could not be done: ${err instanceof Error ? err.message : String(err)}`] };
        }
        if (answer === null) return json({ why: 'that is no command this page runs' }, 400);
        session.version += 1;
        for (const s of streams) s.send();
        return json({ title: answer.title, lines: clean(answer.lines.join('\n')).split('\n') });
      }
      return refused(404, 'nothing is here');
    }
    if (url.pathname === '/') return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' } });
    if (url.pathname === '/app.js') return new Response(js, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' } });
    if (url.pathname === '/mark.svg') return new Response(MARK, { headers: { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store' } });
    // The tab's own picture: the agent's, where it keeps one, else its initial on the mark's ground.
    if (url.pathname === '/icon.svg') return new Response(initial(session.name()), { headers: { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store' } });
    if (url.pathname === '/avatar') {
      const file = session.avatarFile();
      if (file === null) return refused(404, 'the agent keeps no picture of itself');
      return new Response(Bun.file(file), { headers: { 'content-type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' } });
    }
    if (url.pathname === '/kept') {
      // An image of the conversation: only one the terminal would show, by the name it was kept under.
      const path = url.searchParams.get('path') ?? '';
      if (look(o.root, path) === null) return refused(404, 'no image is kept under that name');
      return new Response(Bun.file(join(o.root, path)), { headers: { 'content-type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' } });
    }
    if (url.pathname === '/app.css') return new Response(STYLE, { headers: { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' } });
    if (url.pathname === '/view' && url.searchParams.get('what') === 'report') {
      // A stretch of the journal, found where it begins: the whole is not read for a day of it.
      const now = Date.now();
      const from = Number(url.searchParams.get('from')), to = Number(url.searchParams.get('to'));
      const since = Number.isFinite(from) && from > 0 ? Math.max(from, now - 31 * 86_400_000) : now - 86_400_000;
      try { return json(reportOf(session.p.journal, o.root, since, Number.isFinite(to) && to > since ? Math.min(to, now) : now)); } catch (err) { return json({ why: `It could not be worked out: ${err instanceof Error ? clean(err.message) : 'no reason was given'}` }, 500); }
    }
    if (url.pathname === '/view') {
      let view: unknown;
      try { view = await viewOf(o.root, session, url.searchParams.get('what') ?? ''); } catch (err) { return json({ why: `It could not be worked out: ${clean(err instanceof Error ? err.message : String(err)).slice(0, 300)}` }); }
      return view === null ? refused(404, 'nothing is here') : json(view);
    }
    if (url.pathname === '/past') {
      // The agent's past, asked of the running body by the functions it asks itself with (body/door.ts): nothing of it is read here.
      const ask = url.searchParams.get('ask') ?? '';
      if (!PAST_ASKS.has(ask)) return refused(404, 'nothing is asked that way');
      let args: Record<string, unknown> = {};
      try { const given = JSON.parse(url.searchParams.get('args') ?? '{}') as unknown; if (typeof given === 'object' && given !== null && !Array.isArray(given)) args = given as Record<string, unknown>; } catch { /* asked with nothing */ }
      try { return json(await askBody(session.p.journal, ask, args)); } catch (err) { return json({ why: clean(err instanceof Error ? err.message : String(err)).slice(0, 300) }); }
    }
    if (url.pathname === '/call') {
      const call = session.call(url.searchParams.get('id') ?? '');
      return call === null ? json({ why: 'that call is no longer kept here: the journal has it' }, 404) : json(call);
    }
    if (url.pathname === '/steps') return json(await stepsOf(o.root, session.p.journal, url.searchParams.get('name') ?? ''));
    if (url.pathname === '/events') {
      const sent = new Map<number, number>();
      let last = -1;
      let self: { send: () => void } | null = null;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          self = { send: () => {
            if (session.version === last) return;
            const reset = last === -1;
            last = session.version;
            try { controller.enqueue(encoder.encode(`data: ${JSON.stringify({ ...session.frame(sent), ...(reset ? { reset } : {}) })}\n\n`)); } catch { if (self !== null) streams.delete(self); }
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
    stop: () => { for (const end of watched) end(); clearInterval(slow); streams.clear(); },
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
