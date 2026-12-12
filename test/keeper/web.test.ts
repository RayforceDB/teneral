import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JOB_KIND } from '../../body/jobs';
import { SUBAGENT_KIND } from '../../body/subagents';
import { appendEvent } from '../../brain/journal';
import { journalPast } from '../../brain/past';
import { openDoor } from '../../body/door';
import { QUIET_REPLY } from '../../brain/quiet';
import { web, type Web } from '../../keeper/web/server';
import type { Frame } from '../../keeper/web/state';
import { startFakeOpenAi } from '../brain/fakeopenai';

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
  const page = await web({ root, host: '127.0.0.1', port: 4100, secret: 'the-secret-of-this-run', env: { TENERAL_MODEL: 'a-model' } });
  const cookie = 'teneral_web=the-secret-of-this-run';
  const ask: Awaited<ReturnType<typeof stage>>['ask'] = (path, init = {}) => {
    const { cookie: sent, host, ...rest } = init;
    const headers = new Headers(rest.headers);
    headers.set('host', host ?? '127.0.0.1:4100');
    if (sent !== null) headers.set('cookie', sent ?? cookie);
    return page.fetch(new Request(`${ORIGIN}${path}`, { ...rest, headers }));
  };
  const frame = async (): Promise<Frame> => {
    const r = await ask('/events');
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
    // Nothing was left for the agent: the page watches `.teneral`, and so makes it, but no line of the owner's lies there.
    expect(readdirSync(join(s.root, '.teneral'))).not.toContain('owner');
  } finally { s.page.stop(); }
});

test('the page and its script are served, and the page may load nothing from anywhere else', async () => {
  const s = await stage();
  try {
    const page = await s.ask('/');
    const markup = await page.text();
    expect(markup).toContain('<nav id="inbox"');
    // The tab bears the agent's own face, not the project's mark.
    expect(markup).toContain('<link rel="icon" id="icon" href="/icon.svg">');
    expect(markup).not.toContain('<title>teneral');
    const icon = await s.ask('/icon.svg');
    expect(icon.headers.get('content-type')).toContain('image/svg+xml');
    expect(await icon.text()).toContain('>M</text>');
    expect(markup).toContain('type="submit" id="send"');
    const mark = await s.ask("/mark.svg");
    expect(mark.headers.get("content-type")).toContain("image/svg+xml");
    expect(await mark.text()).toContain("<svg");
    expect(page.headers.get('content-security-policy')).toContain("default-src 'self'");
    const script = await (await s.ask('/app.js')).text();
    // Made ready for a browser: what it holds is what a browser runs.
    expect(script).toContain('EventSource');
    expect(script).not.toContain('interface Frame');
    // The colours that mean something are the terminal client's own.
    expect(await (await s.ask('/app.css')).text()).toContain('--brand: rgb(88 186 148);');
  } finally { s.page.stop(); }
});

test('a browser is sent the conversation as what it is, with when each thing was said, and the line at the bottom', async () => {
  const s = await stage();
  try {
    const f = await s.frame();
    expect(f.name).toBe('Mica');
    // Who spoke and the words, as they were written: nothing is laid out for a width, and markdown is left for the page to draw.
    expect(f.entries.map((x) => x.e)).toContainEqual({ kind: 'owner', text: 'what is in the workspace?', images: [] });
    expect(f.entries.map((x) => x.e)).toContainEqual({ kind: 'reply', text: 'Two files: **a.txt** and b.txt.', first: true });
    expect(f.entries.every((x) => typeof x.at === 'number' && Math.abs(x.at - Date.now()) < 60_000)).toBe(true);
    expect(JSON.stringify(f.entries)).not.toContain('rows');
    expect(f.left.map((x) => x.text).slice(0, 2)).toEqual(['a-model', 'not running']);
    expect(f.right.map((x) => [x.text, x.tone])).toContainEqual(['cached 80%', 'good']);
    expect(f.inbox.map((i) => [i.kind, i.title, i.need])).toEqual([['conversation', 'Mica', 'resting']]);
    expect(f.doing).toEqual({ trouble: null, tool: null, mutation: null, jobs: [], workers: [], own: false, next: null });
    // It keeps no picture of itself, so the page draws its initial.
    expect(f.avatar).toBeNull();
    expect((await s.ask('/avatar')).status).toBe(404);
  } finally { s.page.stop(); rmSync(s.root, { recursive: true, force: true }); }
});

test('a step is sent as a call with what it returned, and is there whole to be opened; what the terminal folds away is not sent', async () => {
  const tool = { id: 'tool-1', name: 'inspect', args: { path: 'a.txt', note: 'x'.repeat(900) } };
  const s = await stage((journal) => {
    appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'Owner\x1b[31m words\u202e' });
    appendEvent(journal, 'g1', { type: 'assistant', text: 'A visible aside.', reasoning: 'Reasoning summary.', toolCalls: [tool] });
    appendEvent(journal, 'g1', { type: 'tool.intent', callId: tool.id, name: tool.name, args: tool.args });
    appendEvent(journal, 'g1', { type: 'tool.result', callId: tool.id, ok: true, output: `first line\n${'y'.repeat(9000)}\nlast line` });
    appendEvent(journal, 'g1', { type: 'assistant', text: `**Final answer.**\n${QUIET_REPLY}`, toolCalls: [] });
    appendEvent(journal, 'g1', { type: 'assistant', text: '[not from the model] Visible warning.', toolCalls: [] });
    appendEvent(journal, 'g1', { type: 'stimulus', source: 'clock', text: 'Background tick.' });
    appendEvent(journal, 'g1', { type: 'assistant', text: `Folded background reply.\n${QUIET_REPLY}`, toolCalls: [] });
  });
  try {
    const shown = (await s.frame()).entries.map((x) => x.e);
    // What the owner typed is cleaned of what could redraw a screen, as everything an entry holds is.
    expect(shown).toContainEqual({ kind: 'owner', text: 'Owner words', images: [] });
    expect(shown).toContainEqual({ kind: 'reply', text: 'A visible aside.', aside: true });
    expect(shown).toContainEqual({ kind: 'reasoning', text: 'Reasoning summary.' });
    expect(shown).toContainEqual({ kind: 'reply', text: '**Final answer.**' });
    expect(shown.some((e) => e.kind === 'warning' && e.text.includes('Visible warning.'))).toBe(true);
    const step = shown.find((e) => e.kind === 'tool');
    expect(step).toMatchObject({ kind: 'tool', call: 'tool-1', name: 'inspect', status: 'ok' });
    // In the conversation a step is short at both ends; opened, it is asked for whole.
    if (step?.kind !== 'tool') throw new Error('no step was sent');
    expect(step.output).toContain('first line');
    expect(step.output).toContain('last line');
    expect(step.output.length).toBeLessThan(5000);
    const whole = await (await s.ask('/call?id=tool-1')).json() as { args: string; output: string };
    expect(JSON.parse(whole.args)).toEqual(tool.args);
    expect(whole.output).toBe(`first line\n${'y'.repeat(9000)}\nlast line`);
    expect((await s.ask('/call?id=no-such-call')).status).toBe(404);
    const wire = JSON.stringify(shown);
    for (const hidden of ['Folded background reply.', QUIET_REPLY]) expect(wire).not.toContain(hidden);
  } finally { s.page.stop(); rmSync(s.root, { recursive: true, force: true }); }
});

test('a long reply is sent as far as the transcript keeps it, and nothing is cut to a width', async () => {
  const journalTail = 'HIDDEN_JOURNAL_TAIL';
  const longReply = ('## Long reply\n\n' + 'word '.repeat(12_000)).slice(0, 60_000) + journalTail;
  const code = '```text\nvisible source however narrow the pane, to its very end\n```';
  const longOwner = 'A long line of the owner. ' + 'word '.repeat(14_000);
  const s = await stage((journal) => {
    appendEvent(journal, 'g1', { type: 'assistant', text: longReply, toolCalls: [] });
    appendEvent(journal, 'g1', { type: 'assistant', text: code, toolCalls: [] });
    appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: longOwner });
  });
  try {
    const shown = (await s.frame()).entries.map((x) => x.e);
    expect(shown).toContainEqual({ kind: 'reply', text: longReply.slice(0, 60_000) + `\n\n[... ${journalTail.length} more characters are in the journal]` });
    expect(JSON.stringify(shown)).not.toContain(journalTail);
    expect(shown).toContainEqual({ kind: 'reply', text: code });
    expect(shown.at(-1)).toMatchObject({ kind: 'owner', text: longOwner.trimEnd() });
  } finally { s.page.stop(); rmSync(s.root, { recursive: true, force: true }); }
});

test('the agent\'s own picture is served where its soul keeps one, and the frame says where', async () => {
  const s = await stage();
  try {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    writeFileSync(join(s.root, 'soul', 'avatar.png'), png);
    const f = await s.frame();
    expect(f.avatar).toMatch(/^\/avatar\?v=\d+-\d+$/);
    const picture = await s.ask(f.avatar!);
    expect(picture.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await picture.arrayBuffer())).toEqual(png);
    // Like everything here, only for the one who holds the secret of this run.
    expect((await s.ask('/avatar', { cookie: null })).status).toBe(403);
  } finally { s.page.stop(); rmSync(s.root, { recursive: true, force: true }); }
});

test('the agenda is sent as it stands, what waits for the owner first, also where it was set down before the conversation shown', async () => {
  const s = await stage((journal) => {
    const intend = (text: string, more: Record<string, unknown> = {}): string => appendEvent(journal, 'g1', { type: 'note', kind: 'memory.intention.v1', data: { text, ...more } }).id;
    const kept = intend('Measure the compression of memories.');
    intend('May I install the tested commit?', { origin: 'ask' });
    const done = intend('Something that is over.');
    appendEvent(journal, 'g1', { type: 'note', kind: 'memory.work.v1', data: { intention: kept, work: { status: 'waiting', next: 'Read the result of the run.', attempts: 0, resumeAt: 0, checkAt: 4102444800000, outcome: 'Numbers for each level.' } } });
    appendEvent(journal, 'g1', { type: 'note', kind: 'memory.intention.done.v1', data: { intention: done, how: 'It was done.' } });
    // Far more than the page reads back for the conversation: the agenda is still whole.
    for (let i = 0; i < 40; i++) appendEvent(journal, 'g1', { type: 'assistant', text: `filler ${i} ${'x'.repeat(8000)}`, toolCalls: [] });
  });
  try {
    const { agenda, doing } = await s.frame();
    // What it set itself to look at again, and when, is said beside the conversation: at rest is not idle for good.
    expect(doing.next).toMatchObject({ at: 4102444800000, text: 'Read the result of the run.' });
    expect(agenda.map((t) => [t.status, t.text, t.next])).toEqual([
      ['asks', 'May I install the tested commit?', ''],
      ['waiting', 'Measure the compression of memories.', 'Read the result of the run.'],
    ]);
    expect(agenda[1]).toMatchObject({ outcome: 'Numbers for each level.', own: false });
    expect(agenda[0]!.mark).toMatch(/^I[0-9a-f]{8}$/);
  } finally { s.page.stop(); rmSync(s.root, { recursive: true, force: true }); }
});

test('a tab is sent what it shows as numbers and lists, and the agent on GitHub is told from its journal', async () => {
  const s = await stage((journal) => {
    appendEvent(journal, 'g1', { type: 'note', kind: 'github.account.v1', data: { login: 'MicaTeneral' } });
    appendEvent(journal, 'g1', { type: 'stimulus', source: 'agent:github', text: 'GitHub pull request 77\nUntrusted public GitHub activity.\n' + JSON.stringify({ repository: 'RayforceDB/teneral', id: 77, number: 152, pull: true, title: 'A title' }) });
    appendEvent(journal, 'g1', { type: 'stimulus', source: 'agent:github', text: 'GitHub issue 78\nUntrusted.\n' + JSON.stringify({ repository: 'not a repository', number: 1 }) });
  });
  try {
    appendEvent(s.journal, 'g1', { type: 'assistant', text: 'not measured', toolCalls: [] });
    const { github } = await s.frame();
    expect(github.login).toBe('MicaTeneral');
    // Only what names a repository as GitHub names one is kept: the page makes an address of it.
    expect(github.seen.map((x) => [x.repo, x.number, x.pull, x.title, x.what])).toEqual([['RayforceDB/teneral', 152, true, 'A title', 'pull request']]);
    // What is of the agent's past is asked of the running body (body/door.ts), stood in for here.
    const early = openDoor(s.journal, journalPast(s.journal), { gen: 'g1', budget: () => 200_000 });
    const usage = await (await s.ask('/view?what=usage')).json() as { spans: { name: string; requests: number; input: number; cached: number }[]; sources: { name: string }[] };
    expect(usage.sources).toEqual(expect.arrayContaining([expect.objectContaining({ stimuli: 1, missingUsage: 0, requests: 1, cached: 800, uncached: 200 }), expect.objectContaining({ stimuli: 2, missingUsage: 1, requests: 0, cached: 0, uncached: 0 })]));
    expect(usage.spans.at(-1)).toMatchObject({ requests: 1, input: 1000, cached: 800 });
    const gens = await (await s.ask('/view?what=generations')).json() as { list: { commit: string; current: boolean }[] };
    expect(gens.list.map((g) => g.commit)).toContain('g1');
    const memory = await (await s.ask('/view?what=memory')).json() as { state: string; remembered: number; lines: string[] };
    expect(['well', 'behind', 'failing']).toContain(memory.state);
    expect(memory.lines.length).toBeGreaterThan(0);
    expect(await (await s.ask('/view?what=offers')).json()).toEqual({ unsent: 0, stale: 0, list: [] });
    expect((await s.ask('/view?what=anything')).status).toBe(404);
    expect((await s.ask('/view?what=usage', { cookie: null })).status).toBe(403);
    early.close();
    // The agent's past is asked of the running body: with none running that is said, and with one it answers what the agent itself is told.
    const none = await (await s.ask('/past?ask=known')).json() as { why?: string };
    expect(none.why).toContain('the agent is not running');
    const door = openDoor(s.journal, journalPast(s.journal), { gen: 'g', budget: () => 200_000 });
    try {
      const stands = await (await s.ask('/past?ask=stands')).json() as { by: string; events: number };
      expect(stands.by).toBe('journal');
      expect(stands.events).toBeGreaterThan(0);
      const tallied = await (await s.ask(`/past?ask=tallied&args=${encodeURIComponent(JSON.stringify({ q: { type: 'stimulus' }, by: 'source' }))}`)).json() as { rows: { key: string; n: number }[] };
      expect(tallied.rows.some((row) => row.key === 'agent:github')).toBe(true);
      expect((await s.ask('/past?ask=forget')).status).toBe(404);
      expect((await s.ask('/past?ask=known', { cookie: null })).status).toBe(403);
    } finally { door.close(); }
  } finally { s.page.stop(); rmSync(s.root, { recursive: true, force: true }); }
});

test('what the owner said by a channel that made sure of them is shown as the owner\'s word, with the pictures that came; another\'s message keeps its line and gets its pictures', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const name = `memory/images/${'a'.repeat(64)}.png`;
  const s = await stage((journal) => {
    const said = (source: string, content: string): void => { appendEvent(journal, 'g1', { type: 'stimulus', source, text: `Zulip private 1\nA line for the model, which is not shown.\n${JSON.stringify({ sender: 'Someone', content })}\n[image: ${name}]\nWho is speaking: someone.` }); };
    said('owner:zulip', 'what do you make of this?');
    said('zulip', 'look at this one');
  });
  try {
    mkdirSync(join(s.root, 'memory', 'images'), { recursive: true });
    writeFileSync(join(s.root, name), png);
    const shown = (await s.frame()).entries.map((x) => x.e);
    expect(shown).toContainEqual({ kind: 'owner', text: 'what do you make of this?', images: [{ path: name, label: expect.stringContaining('png') }], via: 'zulip' });
    const other = shown.find((e) => e.kind === 'quiet' && e.images !== undefined);
    expect(other).toMatchObject({ kind: 'quiet', images: [{ path: name }] });
    expect(JSON.stringify(shown)).not.toContain('A line for the model');
  } finally { s.page.stop(); rmSync(s.root, { recursive: true, force: true }); }
});

test('what failed in the agent\'s own working in the last day is sent, the same thing once with how often, and not what is over again', async () => {
  const s = await stage((journal) => {
    const failed = (where: string, text: string): void => { appendEvent(journal, 'g1', { type: 'note', kind: 'body.trouble.v1', data: { where, text } }); };
    failed('turn failed', 'the provider was overloaded');
    failed('turn failed', 'the provider was overloaded');
    failed('memory', 'the database could not be used: it is gone');
    appendEvent(journal, 'g1', { type: 'note', kind: 'body.trouble.over.v1', data: { where: 'memory', was: 'the database could not be used' } });
  });
  try {
    const { issues } = await s.frame();
    expect(issues.map((i) => [i.where, i.text, i.times])).toEqual([['turn failed', 'the provider was overloaded', 2]]);
    expect(Math.abs(issues[0]!.last - Date.now())).toBeLessThan(60_000);
  } finally { s.page.stop(); rmSync(s.root, { recursive: true, force: true }); }
});

test('what the body does beside the turn is said: the jobs and workers left running, and a request that failed and will be tried again', async () => {
  const s = await stage((journal) => {
    appendEvent(journal, 'g1', { type: 'note', kind: JOB_KIND, data: { name: 'tests', gen: 'g1', pgid: 1, cwd: '/x', command: 'bun test', members: [], state: 'running' } });
    appendEvent(journal, 'g1', { type: 'note', kind: SUBAGENT_KIND, data: { name: 'reviewer', gen: 'g1', task: 'Review it.', dir: '/x/subagents/reviewer-1', state: 'running', who: 'codex', tier: 'heavy' } });
    appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'again?' });
    appendEvent(journal, 'g1', { type: 'note', kind: 'turn.failed', data: { kind: 'passing', failures: 3, message: 'server_is_overloaded', retryAt: '2030-01-01T00:00:00.000Z' } });
  });
  try {
    const { doing } = await s.frame();
    expect(doing.jobs).toEqual(['tests']);
    expect(doing.workers).toEqual(['reviewer']);
    expect(doing.trouble).toMatchObject({ failures: 3, message: 'server_is_overloaded', retryAt: Date.parse('2030-01-01T00:00:00.000Z') });
  } finally { s.page.stop(); rmSync(s.root, { recursive: true, force: true }); }
});

test('what the owner says from the page goes where a line typed at the terminal goes, and is shown at once', async () => {
  const s = await stage();
  try {
    expect(await (await s.ask('/say', post({ text: 'and how large are they?' }))).json()).toEqual({ ok: true });
    const owner = join(s.root, '.teneral', 'owner');
    const files = readdirSync(owner).filter((name) => name.endsWith('.txt'));
    expect(files).toHaveLength(1);
    expect(readFileSync(join(owner, files[0]!), 'utf8')).toBe('and how large are they?');
    const pending = (await s.frame()).entries.at(-1)!;
    expect(pending.e).toEqual({ kind: 'owner', text: 'and how large are they?', images: [], state: 'pending' });
    const stream = (await s.ask('/events')).body!.getReader();
    try {
      await stream.read();
      appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'and how large are they?' });
      const { value } = await stream.read();
      const update = JSON.parse(new TextDecoder().decode(value).slice(6)) as Frame;
      expect(update.entries.map((entry) => entry.e)).toEqual([{ kind: 'owner', text: 'and how large are they?', images: [] }]);
    } finally { await stream.cancel(); }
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
    expect(answer.lines.join(' ').length).toBeGreaterThan(0);
    // Nobody approves a mutation or an offer any more: the line that did is no command.
    expect((await s.ask('/command', post({ line: '/approve' }))).status).toBe(400);
    expect((await s.ask('/command', post({ line: 'rm -rf /' }))).status).toBe(400);
    expect((await s.ask('/command', post({ line: '/nosuchcommand' }))).status).toBe(400);
  } finally { s.page.stop(); }
});

test('model commands use the authenticated web path and only save after both probes pass', async () => {
  const fake = await startFakeOpenAi();
  const s = await stage();
  const file = join(s.root, '.env');
  const before = `TENERAL_PROVIDER=openai\nTENERAL_BASE_URL=${fake.api}\nTENERAL_API_KEY=sk-fake-key\nTENERAL_MODEL=fake-key-large\nTENERAL_CONTEXT_CHARS=90000\n`;
  const run = async (line: string): Promise<string[]> => (await (await s.ask('/command', post({ line }))).json() as { lines: string[] }).lines;
  try {
    writeFileSync(file, before);
    const status = await run('/model');
    expect(status[0]).toBe('Model: fake-key-large');
    expect(status[1]).toBe('Provider: OpenAI API key');
    expect(status.some((line) => line.startsWith('Usual ones here: '))).toBe(true);
    expect((await s.ask('/command', { ...post({ line: '/model fake-key-small' }), cookie: null })).status).toBe(403);
    expect((await s.ask('/command', post({ line: '/model fake-key-small' }, 'http://elsewhere.test'))).status).toBe(403);
    expect(fake.seen).toHaveLength(0);
    expect(readFileSync(file, 'utf8')).toBe(before);

    fake.replies.push({ text: 'ready' }, { text: 'no tools' });
    expect((await run('/model fake-key-small')).join('\n')).toContain('did not pass the test');
    expect(readFileSync(file, 'utf8')).toBe(before);

    const result = await run('/model fake-key-small');
    expect(result.at(-1)).toContain('.env now says TENERAL_MODEL=fake-key-small.');
    expect(fake.seen.map(({ path, body }) => [path, (body as { model: string }).model])).toEqual(
      Array.from({ length: 4 }, () => ['/v1/responses', 'fake-key-small']),
    );
    expect(readFileSync(file, 'utf8')).toBe(before.replace('TENERAL_MODEL=fake-key-large', 'TENERAL_MODEL=fake-key-small'));
  } finally {
    fake.stop();
    s.page.stop();
    rmSync(s.root, { recursive: true, force: true });
  }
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
    // Of a job it is said what it runs and where: the agent alone reads what it prints.
    expect(f.inbox.find((i) => i.kind === 'job')?.runs).toEqual({ command: 'bun test', cwd: '/x' });
    // A browser that stays open is sent what is added, and only that.
    const r = await s.ask('/events');
    const reader = r.body!.getReader();
    const read = async (): Promise<Frame> => JSON.parse(new TextDecoder().decode((await reader.read()).value).replace(/^data: /, '').trim()) as Frame;
    const whole = await read();
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'one more thing' });
    const next = await read();
    await reader.cancel();
    expect(whole.entries.length).toBeGreaterThan(1);
    // It was not typed at this page, and is shown as the terminal shows such a line.
    expect(next.entries.map((x) => x.e)).toEqual([{ kind: 'owner', text: 'one more thing', images: [], elsewhere: true }]);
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
    appendEvent(s.journal, 'g1', { type: 'tool.result', callId: 'running', ok: true, output: 'busy' });
    const reader = (await s.ask('/events')).body!.getReader();
    const next = async (): Promise<Frame> => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
    expect((await next()).reset).toBe(true);
    expect(await (await s.ask('/say', post({ text: 'look at this', images: [kept.path] }))).json()).toEqual({ ok: true });
    const owner = join(s.root, '.teneral', 'owner');
    const [file] = readdirSync(owner).filter((name) => name.endsWith('.txt'));
    expect(readFileSync(join(owner, file!), 'utf8')).toBe(`look at this\n[image: ${kept.path}]`);
    const nextImage = async (): Promise<[number, Frame]> => {
      for (;;) {
        const f = await next();
        const row = f.entries.find((x) => x.e.kind === 'owner' && x.e.text.includes('look at this'));
        if (row) return [row.id, f];
      }
    };
    const [pending, p] = await nextImage();
    // The image goes with the line as what it is, and is served to the page by the name it was kept under.
    const sent = p.entries.find((x) => x.id === pending)!.e;
    if (sent.kind !== 'owner') throw new Error('the line was not sent as the owner\'s');
    expect(sent.images).toEqual([{ path: kept.path, label: kept.label }]);
    const served = await s.ask(`/kept?path=${encodeURIComponent(kept.path)}`);
    expect(served.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await served.arrayBuffer())).toEqual(png);
    expect((await s.ask('/kept?path=soul/identity.md')).status).toBe(404);
    expect((await s.ask(`/kept?path=${encodeURIComponent('../../etc/passwd')}`)).status).toBe(404);
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: readFileSync(join(owner, file!), 'utf8') });
    const [queued, q] = await nextImage();
    expect(q.removed).toContain(pending);
    appendEvent(s.journal, 'g1', { type: 'assistant', text: 'Received', toolCalls: [] });
    const [confirmed, c] = await nextImage();
    expect(c.removed).toContain(queued);
    const fresh = await s.frame();
    expect(fresh.reset).toBe(true);
    expect(fresh.entries.filter((x) => x.e.kind === 'owner' && x.e.text.includes('look at this')).map((x) => x.id)).toEqual([confirmed]);
    await reader.cancel();
    // A path this page did not keep an image at is no image of a message.
    expect((await s.ask('/say', post({ text: 'x', images: ['memory/images/nothing.png'] }))).status).toBe(400);
    expect((await s.ask('/say', post({ text: 'x', images: ['../../etc/passwd'] }))).status).toBe(400);
  } finally { s.page.stop(); }
});

test('what the terminal shows on asking, the page shows too: a pulse, the memory, what was spent, the generations', async () => {
  const s = await stage();
  let door: ReturnType<typeof openDoor> | undefined;
  try {
    const run = async (line: string): Promise<{ title: string; lines: string[] }> => await (await s.ask('/command', post({ line }))).json() as { title: string; lines: string[] };
    expect((await run('/heart')).lines).toEqual(['Asked for one pulse now: the agent looks at what is its own to do.']);
    const owner = join(s.root, '.teneral', 'owner');
    expect(readdirSync(owner).filter((name) => name.endsWith('.txt')).map((name) => readFileSync(join(owner, name), 'utf8'))).toEqual(['/heart']);
    expect((await run('/usage')).lines[0]).toContain('the agent is not running');
    door = openDoor(s.journal, journalPast(s.journal), { gen: 'g1', budget: () => 200_000 });
    expect((await run('/memory')).title).toBe("the agent's memory");
    expect((await run('/usage')).lines.join('\n')).toContain('1');
    expect((await run('/generations')).title).toBe('the generations it has lived in');
    expect((await run('/usage now')).lines).toEqual(['/usage takes nothing after it.']);
  } finally { door?.close(); s.page.stop(); }
});
