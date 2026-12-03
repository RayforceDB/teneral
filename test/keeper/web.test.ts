import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JOB_KIND } from '../../body/jobs';
import { SUBAGENT_KIND } from '../../body/subagents';
import { appendEvent } from '../../brain/journal';
import { web, type Web } from '../../keeper/web/server';
import type { Frame } from '../../keeper/web/state';
import { plain } from '../../keeper/tui/text';

const ORIGIN = 'http://127.0.0.1:4100';

/** An install with a short conversation in its journal, and the page over it. */
async function stage(more: (journal: string) => void = () => {}): Promise<{ root: string; journal: string; page: Web; cookie: string; ask: (path: string, init?: RequestInit & { cookie?: string | null; host?: string }) => Promise<Response>; frame: (cols?: number) => Promise<Frame> }> {
  const root = mkdtempSync(join(tmpdir(), 'teneral-web-'));
  spawnSync('git', ['init', '--quiet', '-b', 'main', root]);
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'first'], { cwd: root });
  mkdirSync(join(root, 'memory'), { recursive: true });
  mkdirSync(join(root, 'soul'), { recursive: true });
  writeFileSync(join(root, 'soul', 'identity.md'), 'name: Mica\n');
  const journal = join(root, 'memory', 'journal.jsonl');
  appendEvent(journal, 'g1', { type: 'generation.ready', commit: 'g1' });
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'what is in the workspace?' });
  appendEvent(journal, 'g1', { type: 'assistant', text: 'Two files: **a.txt** and b.txt.', toolCalls: [], usage: { input: 1000, output: 20, cached: 800 } });
  more(journal);
  const page = await web({ root, host: '127.0.0.1', port: 4100, secret: 'the-secret-of-this-run', env: { TENERAL_MODEL: 'a-model' }, pollMs: 10 });
  const cookie = 'teneral_web=the-secret-of-this-run';
  const ask: Awaited<ReturnType<typeof stage>>['ask'] = (path, init = {}) => {
    const { cookie: sent, host, ...rest } = init;
    const headers = new Headers(rest.headers);
    headers.set('host', host ?? '127.0.0.1:4100');
    if (sent !== null) headers.set('cookie', sent ?? cookie);
    return page.fetch(new Request(`${ORIGIN}${path}`, { ...rest, headers }));
  };
  const frame = async (cols = 80): Promise<Frame> => {
    const r = await ask(`/events?cols=${cols}`);
    const reader = r.body!.getReader();
    const { value } = await reader.read();
    await reader.cancel();
    return JSON.parse(new TextDecoder().decode(value).replace(/^data: /, '').trim()) as Frame;
  };
  return { root, journal, page, cookie, ask, frame };
}
const post = (body: unknown, origin: string | null = ORIGIN): RequestInit => ({ method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(origin === null ? {} : { origin }) } });

test('nothing is answered without the secret of this run, to another host than its own, or to a request another site had the browser make', async () => {
  const s = await stage();
  try {
    expect(s.page.address).toBe(`${ORIGIN}/?k=the-secret-of-this-run`);
    expect((await s.ask('/', { cookie: null })).status).toBe(403);
    expect((await s.ask('/events', { cookie: null })).status).toBe(403);
    expect((await s.ask('/?k=another-secret', { cookie: null })).status).toBe(403);
    // The address ./one web printed: the secret goes into a cookie no script reads and no other site sends, and out of the address.
    const first = await s.ask('/?k=the-secret-of-this-run', { cookie: null });
    expect(first.status).toBe(303);
    expect(first.headers.get('location')).toBe('/');
    expect(first.headers.get('set-cookie')).toBe('teneral_web=the-secret-of-this-run; HttpOnly; SameSite=Strict; Path=/');
    // A name somebody pointed at the loopback address is not this page's host, cookie or none.
    expect((await s.ask('/', { host: 'evil.test:4100' })).status).toBe(421);
    // To change anything a request names this page as where it comes from.
    expect((await s.ask('/say', post({ text: 'hello' }, null))).status).toBe(403);
    expect((await s.ask('/say', post({ text: 'hello' }, 'http://evil.test'))).status).toBe(403);
    expect(readdirSync(s.root)).not.toContain('.teneral');
  } finally { s.page.stop(); }
});

test('the page and its script are served, and the page may load nothing from anywhere else', async () => {
  const s = await stage();
  try {
    const page = await s.ask('/');
    expect(await page.text()).toContain('<nav id="inbox"');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'self'");
    const script = await (await s.ask('/app.js')).text();
    // Made ready for a browser: what it holds is what a browser runs.
    expect(script).toContain('EventSource');
    expect(script).not.toContain('interface Frame');
    expect(await (await s.ask('/app.css')).text()).toContain('.fg-brand { color: rgb(88 186 148); }');
  } finally { s.page.stop(); }
});

test('a browser is sent the conversation as the terminal draws it, at the width of its pane, and the line at the bottom', async () => {
  const s = await stage();
  try {
    const f = await s.frame(60);
    expect(f.name).toBe('Mica');
    const text = f.entries.flatMap((e) => e.rows.map(plain)).join('\n');
    // The owner's line under its mark, the reply under its own, its markdown laid out and not shown as marks.
    expect(text).toContain('› what is in the workspace?');
    expect(text).toContain('● Two files: a.txt and b.txt.');
    expect(f.entries.flatMap((e) => e.rows).every((row) => plain(row).length <= 60)).toBe(true);
    expect(f.left.map((x) => x.text).slice(0, 2)).toEqual(['a-model', 'not running']);
    expect(f.right.map((x) => [x.text, x.tone])).toContainEqual(['cached 80%', 'good']);
    expect(f.inbox.map((i) => [i.kind, i.title, i.need])).toEqual([['conversation', 'Mica', 'resting']]);
    // Another width is another drawing of the same entries.
    const narrow = await s.frame(24);
    expect(narrow.entries.flatMap((e) => e.rows).length).toBeGreaterThan(f.entries.flatMap((e) => e.rows).length);
  } finally { s.page.stop(); }
});

test('what the owner says from the page goes where a line typed at the terminal goes, and is shown at once', async () => {
  const s = await stage();
  try {
    expect(await (await s.ask('/say', post({ text: 'and how large are they?' }))).json()).toEqual({ ok: true });
    const owner = join(s.root, '.teneral', 'owner');
    const files = readdirSync(owner).filter((name) => name.endsWith('.txt'));
    expect(files).toHaveLength(1);
    expect(readFileSync(join(owner, files[0]!), 'utf8')).toBe('and how large are they?');
    expect((await s.frame()).entries.flatMap((e) => e.rows.map(plain)).join('\n')).toContain('and how large are they?');
    expect((await s.ask('/say', post({ text: '   ' }))).status).toBe(400);
    // Nothing is in a turn: an interrupt would be kept for a later one, so none is sent.
    expect(await (await s.ask('/interrupt', post({}))).json()).toEqual({ ok: false, why: 'the agent is in no turn to stop' });
    expect(readdirSync(owner).filter((name) => name.endsWith('.interrupt'))).toEqual([]);
  } finally { s.page.stop(); }
});

test('a command of the terminal is run as the terminal runs it, and what is no command is refused', async () => {
  const s = await stage();
  try {
    const answer = await (await s.ask('/command', post({ line: '/offers' }))).json() as { lines: string[] };
    expect(answer.lines.join(' ')).toContain('Nothing was checked or sent yet.');
    // No mutation waits for the owner, so there is no command that lets one through.
    expect((await s.ask('/command', post({ line: '/approve' }))).status).toBe(400);
    expect((await s.ask('/command', post({ line: 'rm -rf /' }))).status).toBe(400);
    expect((await s.ask('/command', post({ line: '/nosuchcommand' }))).status).toBe(400);
    // And no change is served to be approved: the page is no way to read the repository.
    expect((await s.ask(`/change?commit=${'a'.repeat(40)}`)).status).toBe(404);
  } finally { s.page.stop(); }
});

test('the inbox holds everything there is to look at, what needs the owner first; a new line of the journal reaches a browser that is open', async () => {
  const note = (journal: string, kind: string, data: unknown): void => { appendEvent(journal, 'g1', { type: 'note', kind, data }); };
  const s = await stage((journal) => {
    note(journal, SUBAGENT_KIND, { name: 'fixer', gen: 'g1', task: 'Fix it.', dir: '/x/subagents/fixer-1', state: 'ended', who: 'claude', tier: 'light', resting: true, turns: 2, outcome: 'returned' });
    note(journal, SUBAGENT_KIND, { name: 'reviewer', gen: 'g1', task: 'Review it.', dir: '/x/subagents/reviewer-1', state: 'running', who: 'codex', tier: 'heavy' });
    note(journal, SUBAGENT_KIND, { name: 'old', gen: 'g1', task: 'Done long ago.', dir: '/x/subagents/old-1', state: 'told', who: 'codex', closed: 'taken', why: 'ok' });
    note(journal, JOB_KIND, { name: 'tests', gen: 'g1', pgid: 1, cwd: '/x', command: 'bun test', members: [], state: 'running' });
  });
  try {
    const f = await s.frame();
    expect(f.inbox.map((i) => [i.need, i.title, i.about, i.mark])).toEqual([
      ['working', 'reviewer', 'codex · heavy', 'working'],
      ['working', 'tests', 'left running', 'job'],
      ['ended', 'fixer', 'claude · light', 'rests · 2 turns'],
      ['resting', 'Mica', 'the conversation', 'not running'],
    ]);
    expect(f.right.map((x) => x.text)).toContain('2 working');
    // A browser that stays open is sent what is added, and only that.
    const r = await s.ask('/events?cols=80');
    const reader = r.body!.getReader();
    const read = async (): Promise<Frame> => JSON.parse(new TextDecoder().decode((await reader.read()).value).replace(/^data: /, '').trim()) as Frame;
    const whole = await read();
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'one more thing' });
    const next = await read();
    await reader.cancel();
    expect(whole.entries.length).toBeGreaterThan(1);
    // It was not typed at this page, and is shown as the terminal shows such a line.
    expect(next.entries.map((e) => e.rows.map(plain).join(''))).toEqual(['› one more thing  from another terminal']);
  } finally { s.page.stop(); }
});

test('an image pasted into the page is kept as the terminal keeps one, and goes with the line as its marker', async () => {
  const s = await stage();
  try {
    // The smallest PNG there is: one pixel.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const kept = await (await s.ask('/image', { method: 'POST', body: png, headers: { origin: ORIGIN } })).json() as { path: string; label: string };
    expect(kept.path).toMatch(/^memory\/images\/[0-9a-f]{64}\.png$/);
    expect(kept.label).toContain('png');
    expect(readFileSync(join(s.root, kept.path))).toEqual(png);
    // What is no image is not kept, and neither is one from another site.
    expect((await s.ask('/image', { method: 'POST', body: 'not an image', headers: { origin: ORIGIN } })).status).toBe(400);
    expect((await s.ask('/image', { method: 'POST', body: png, headers: { origin: 'http://evil.test' } })).status).toBe(403);
    expect(await (await s.ask('/say', post({ text: 'look at this', images: [kept.path] }))).json()).toEqual({ ok: true });
    const owner = join(s.root, '.teneral', 'owner');
    const [file] = readdirSync(owner).filter((name) => name.endsWith('.txt'));
    expect(readFileSync(join(owner, file!), 'utf8')).toBe(`look at this\n[image: ${kept.path}]`);
    // A path this page did not keep an image at is no image of a message.
    expect((await s.ask('/say', post({ text: 'x', images: ['memory/images/nothing.png'] }))).status).toBe(400);
    expect((await s.ask('/say', post({ text: 'x', images: ['../../etc/passwd'] }))).status).toBe(400);
  } finally { s.page.stop(); }
});

test('what the terminal shows on asking, the page shows too: a pulse, the memory, what was spent, the generations', async () => {
  const s = await stage();
  try {
    const run = async (line: string): Promise<{ title: string; lines: string[] }> => await (await s.ask('/command', post({ line }))).json() as { title: string; lines: string[] };
    expect((await run('/heart')).lines).toEqual(['Asked for one pulse now: the agent looks at what is its own to do.']);
    const owner = join(s.root, '.teneral', 'owner');
    expect(readdirSync(owner).filter((name) => name.endsWith('.txt')).map((name) => readFileSync(join(owner, name), 'utf8'))).toEqual(['/heart']);
    expect((await run('/memory')).title).toBe("the agent's memory");
    expect((await run('/usage')).lines.join('\n')).toContain('1');
    expect((await run('/generations')).title).toBe('the generations it has lived in');
    expect((await run('/usage now')).lines).toEqual(['/usage takes nothing after it.']);
  } finally { s.page.stop(); }
});
