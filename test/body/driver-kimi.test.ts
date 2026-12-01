import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Outcome, TurnSpec } from '../../body/driver';
import { kimiDriver } from '../../body/driver-kimi';
import { appendEvent, readEvents } from '../../brain/journal';

// A stand-in for the program: it prints what Kimi Code 2.8.1 prints for a turn, as its own code writes it, and what
// that version and 2.5.3 printed on real runs that failed (a plan at its limit).
const STANDIN = `
import { writeFileSync } from 'node:fs';
const mode = process.env.STANDIN_MODE;
writeFileSync(process.env.STANDIN_SAW, JSON.stringify({ argv: process.argv.slice(2), home: process.env.KIMI_CODE_HOME ?? null, key: process.env.KIMI_API_KEY ?? null, cwd: process.cwd() }));
const say = (o) => console.log(JSON.stringify(o));
say({ role: 'meta', type: 'system.version', version: '2.8.1' });
if (mode === 'failed') { console.error('error: failed to run prompt: Prompt turn ended with reason: failed\\nSee log: /somewhere/kimi-code.log'); process.exit(1); }
if (mode === 'limit') { console.error("error: failed to run prompt: provider.api_error: You've reached your monthly usage limit for this billing cycle. Your quota will reset in the next cycle.\\nSee log: /somewhere/kimi-code.log"); process.exit(1); }
if (mode === 'retried') { say({ role: 'meta', type: 'turn.step.retrying', failed_attempt: 1, next_attempt: 2, max_attempts: 3, delay_ms: 10, status_code: 429 }); console.error('error: failed to run prompt: Prompt turn ended with reason: failed'); process.exit(1); }
say({ role: 'assistant', content: 'I will read a.txt first.', tool_calls: [{ type: 'function', id: 'call_1', function: { name: 'Bash', arguments: '{"command":"cat a.txt"}' } }] });
if (mode === 'hang') await new Promise(() => {});
say({ role: 'tool', tool_call_id: 'call_1', content: 'hello' });
writeFileSync('b.txt', 'done\\n');
say({ role: 'assistant', content: 'I created b.txt.' });
if (mode === 'broken') process.exit(0);
say({ role: 'meta', type: 'session.resume_hint', session_id: 'ad86c75a-89e3-4b62-9de6-e3e4f055a428', command: 'kimi -r ad86c75a', content: 'To resume this session: kimi -r ad86c75a' });
`;

function stage(mode: string, o: { signedIn?: boolean; idleMs?: number; now?: () => number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'teneral-kimi-'));
  const work = join(root, 'work');
  mkdirSync(work);
  writeFileSync(join(root, 'standin.ts'), STANDIN);
  const home = join(root, 'profile');
  if (o.signedIn !== false) { mkdirSync(join(home, 'credentials'), { recursive: true }); writeFileSync(join(home, 'credentials', 'kimi-code.json'), '{}'); }
  const journal = join(root, 'journal.jsonl');
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: '--plan is no flag here: create b.txt.' });
  const saw = join(root, 'saw.json');
  const driver = kimiDriver({
    gen: 'g1', program: [process.execPath, join(root, 'standin.ts')], home, idleMs: o.idleMs, now: o.now,
    env: { PATH: process.env.PATH, HOME: root, STANDIN_MODE: mode, STANDIN_SAW: saw, KIMI_API_KEY: 'somebody\'s-key' },
  });
  const stop = new AbortController();
  let why: Outcome | null = null;
  const spec = (session?: string): TurnSpec => ({
    name: 'w', dir: root, journal, work, signal: stop.signal, why: () => why, end: (reason) => { why = reason; stop.abort(); },
    spent: { input: 0, output: 0, cached: 0, requests: 0 }, ...(session === undefined ? {} : { session }),
  });
  return { root, work, home, journal, driver, spec, saw: () => JSON.parse(readFileSync(saw, 'utf8')) as { argv: string[]; home: string | null; key: string | null; cwd: string }, stop: (reason: Outcome) => { why = reason; stop.abort(); } };
}

test('a turn of Kimi Code: its program is run in the worker\'s copy with no key of anybody\'s, and what it did is the worker\'s journal', async () => {
  const s = stage('ok');
  expect(s.driver.ready()).toEqual({ ok: true });
  const turn = s.spec();
  expect(await s.driver.turn(turn)).toEqual({ outcome: 'returned', report: 'I created b.txt.', session: 'ad86c75a-89e3-4b62-9de6-e3e4f055a428' });
  // It says nothing of what a turn cost: a turn is counted, and no tokens.
  expect(turn.spent).toEqual({ input: 0, output: 0, cached: 0, requests: 1 });
  const saw = s.saw();
  // No option for permissions: asked with a prompt, the program never asks. The prompt is one word with its option.
  expect(saw.argv).toEqual(['--output-format', 'stream-json', '--prompt=--plan is no flag here: create b.txt.']);
  expect([saw.cwd, saw.home, saw.key]).toEqual([s.work, s.home, null]);
  const events = readEvents(s.journal);
  expect(events.flatMap((e) => (e.type === 'assistant' ? [e.text] : []))).toEqual(['I will read a.txt first.', 'I created b.txt.']);
  expect(events.flatMap((e) => (e.type === 'tool.intent' ? [[e.name, e.args]] : []))).toEqual([['bash', { command: 'cat a.txt' }]]);
  expect(events.flatMap((e) => (e.type === 'tool.result' ? [e.output] : []))).toEqual(['hello']);
});

test('the next turn goes on with the same session by its id, with the model of its tier, and is told only what was said since', async () => {
  const s = stage('ok');
  await s.driver.turn(s.spec());
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'Now say what b.txt holds.' });
  await s.driver.turn({ ...s.spec('ad86c75a-89e3-4b62-9de6-e3e4f055a428'), model: 'a-model', effort: 'low' });
  // It takes no effort; a tier that names one names it to nobody.
  expect(s.saw().argv).toEqual(['--output-format', 'stream-json', '-m', 'a-model', '-S', 'ad86c75a-89e3-4b62-9de6-e3e4f055a428', '--prompt=Now say what b.txt holds.']);
});

test('a turn that failed says what Kimi Code said, and a limit of the plan is told apart, by its words or by the refusals before it', async () => {
  const failed = stage('failed');
  expect(await failed.driver.turn(failed.spec())).toEqual({ outcome: 'failed', report: 'Kimi Code said: Prompt turn ended with reason: failed' });
  let at = Date.parse('2026-12-01T10:00:00Z');
  const held = stage('limit', { now: () => at });
  const ended = await held.driver.turn(held.spec());
  expect(ended.outcome).toBe('limit');
  expect(ended.report).toContain("You've reached your monthly usage limit");
  expect(held.driver.ready()).toEqual({ ok: false, why: 'Kimi Code was held by a limit of its plan; try again after 10:30 UTC' });
  at += 31 * 60_000;
  expect(held.driver.ready()).toEqual({ ok: true });
  const retried = stage('retried');
  expect((await retried.driver.turn(retried.spec())).outcome).toBe('limit');
});

test('what broke off before the program named its session is no answer; a stop and a hang end as with any kind', async () => {
  const broken = stage('broken');
  expect(await broken.driver.turn(broken.spec())).toEqual({ outcome: 'interrupted', report: 'I created b.txt.' });
  const s = stage('hang');
  const running = s.driver.turn(s.spec());
  await Bun.sleep(300);
  s.stop('stopped');
  expect(await running).toMatchObject({ outcome: 'stopped', report: 'I will read a.txt first.' });
  const hung = stage('hang', { idleMs: 300 });
  expect((await hung.driver.turn(hung.spec())).report).toContain('taken for hung');
});

test('Kimi Code is ready only when its program is there and the owner signed it in', () => {
  const out = stage('ok', { signedIn: false });
  expect(out.driver.ready()).toEqual({ ok: false, why: 'Kimi Code is not signed in: your owner signs it in with ./one setup agents' });
  expect(kimiDriver({ gen: 'g1', program: ['/nowhere/kimi'], home: out.home }).ready().ok).toBe(false);
});
