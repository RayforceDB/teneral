import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Outcome, TurnSpec } from '../../body/driver';
import { claudeDriver } from '../../body/driver-claude';
import { appendEvent, readEvents } from '../../brain/journal';

// A stand-in for the program: it says what it was started with, does in its directory what the mode asks, and
// prints what Claude Code 2.1.332 printed for the same on a real run, with what a driver does not read left out.
const STANDIN = `
import { writeFileSync } from 'node:fs';
const mode = process.env.STANDIN_MODE;
writeFileSync(process.env.STANDIN_SAW, JSON.stringify({ argv: process.argv.slice(2), home: process.env.CLAUDE_CONFIG_DIR ?? null, key: process.env.ANTHROPIC_API_KEY ?? null, cwd: process.cwd() }));
const say = (o) => console.log(JSON.stringify(o));
const session_id = 'e041a48e-442a-4c87-9ce9-ffac350c8dbd';
say({ type: 'system', subtype: 'hook_started', hook_name: 'x', session_id });
say({ type: 'system', subtype: 'init', session_id, model: 'a-model', cwd: process.cwd() });
if (mode === 'failed' || mode === 'limit') {
  const text = mode === 'limit' ? 'You have hit your usage limit.' : "There's an issue with the selected model (no-such-model). It may not exist or you may not have access to it.";
  say({ type: 'assistant', message: { content: [{ type: 'text', text }] }, error: 'model_not_found' });
  // It says success of a turn that failed: what tells is is_error, and the status.
  say({ type: 'result', subtype: 'success', is_error: true, api_error_status: mode === 'limit' ? 429 : 404, result: text, session_id, usage: {} });
  process.exit(1);
}
say({ type: 'assistant', message: { content: [{ type: 'text', text: 'I will read a.txt first.' }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'cat a.txt' } }], usage: { input_tokens: 2, output_tokens: 16 } } });
if (mode === 'hang') await new Promise(() => {});
say({ type: 'user', message: { content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: 'hello', is_error: false }] } });
say({ type: 'rate_limit_event', rate_limit_info: {}, session_id });
say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_2', name: 'Write', input: { file_path: 'b.txt', content: 'done' } }] } });
writeFileSync('b.txt', 'done\\n');
say({ type: 'user', message: { content: [{ tool_use_id: 'toolu_2', type: 'tool_result', content: [{ type: 'text', text: 'File created successfully' }] }] } });
say({ type: 'assistant', message: { content: [{ type: 'text', text: 'I created b.txt.' }] } });
if (mode === 'broken') process.exit(0);
say({ type: 'result', subtype: 'success', is_error: false, result: 'I created b.txt.', session_id, usage: { input_tokens: 4, cache_creation_input_tokens: 22674, cache_read_input_tokens: 46005, output_tokens: 218 } });
if (mode === 'exit1') process.exit(1);
`;

function stage(mode: string, o: { signedIn?: boolean; idleMs?: number; now?: () => number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'teneral-claude-'));
  const work = join(root, 'work');
  mkdirSync(work);
  writeFileSync(join(work, 'a.txt'), 'hello\n');
  writeFileSync(join(root, 'standin.ts'), STANDIN);
  const home = join(root, 'profile');
  if (o.signedIn !== false) { mkdirSync(home); writeFileSync(join(home, '.credentials.json'), '{}'); }
  const journal = join(root, 'journal.jsonl');
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: '--help is no flag here: create b.txt.' });
  const saw = join(root, 'saw.json');
  const driver = claudeDriver({
    gen: 'g1', program: [process.execPath, join(root, 'standin.ts')], home, idleMs: o.idleMs, now: o.now,
    env: { PATH: process.env.PATH, HOME: root, STANDIN_MODE: mode, STANDIN_SAW: saw, ANTHROPIC_API_KEY: 'somebody\'s-key' },
  });
  const stop = new AbortController();
  let why: Outcome | null = null;
  const spec = (session?: string): TurnSpec => ({
    name: 'w', dir: root, journal, work, signal: stop.signal, why: () => why, end: (reason) => { why = reason; stop.abort(); },
    spent: { input: 0, output: 0, cached: 0, requests: 0 }, ...(session === undefined ? {} : { session }),
  });
  return { root, work, home, journal, driver, spec, saw: () => JSON.parse(readFileSync(saw, 'utf8')) as { argv: string[]; home: string | null; key: string | null; cwd: string }, stop: (reason: Outcome) => { why = reason; stop.abort(); } };
}

test('a turn of Claude Code: its program is run in the worker\'s copy with every permission and no key of anybody\'s, and what it did is the worker\'s journal', async () => {
  const s = stage('ok');
  expect(s.driver.ready()).toEqual({ ok: true });
  const turn = s.spec();
  expect(await s.driver.turn(turn)).toEqual({ outcome: 'returned', report: 'I created b.txt.', session: 'e041a48e-442a-4c87-9ce9-ffac350c8dbd' });
  // What it read, what it read from its cache among that, what it wrote.
  expect(turn.spent).toEqual({ input: 4 + 22674 + 46005, output: 218, cached: 46005, requests: 1 });
  const saw = s.saw();
  // The prompt comes after `--`, so that what it begins with is never taken for an option.
  expect(saw.argv).toEqual(['-p', '--verbose', '--output-format', 'stream-json', '--dangerously-skip-permissions', '--', '--help is no flag here: create b.txt.']);
  expect([saw.cwd, saw.home, saw.key]).toEqual([s.work, s.home, null]);
  expect(readFileSync(join(s.root, 'session'), 'utf8').trim()).toBe('e041a48e-442a-4c87-9ce9-ffac350c8dbd');
  const events = readEvents(s.journal);
  expect(events.flatMap((e) => (e.type === 'assistant' ? [e.text] : []))).toEqual(['I will read a.txt first.', 'I created b.txt.']);
  expect(events.flatMap((e) => (e.type === 'tool.intent' ? [[e.name, e.args]] : []))).toEqual([['bash', { command: 'cat a.txt' }], ['write', { file_path: 'b.txt', content: 'done' }]]);
  expect(events.flatMap((e) => (e.type === 'tool.result' ? [[e.ok, e.output]] : []))).toEqual([[true, 'hello'], [true, 'File created successfully']]);
});

test('the next turn goes on with the same session by its id, at the tier it is given, and is told only what was said since', async () => {
  const s = stage('ok');
  await s.driver.turn(s.spec());
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'Now say what b.txt holds.' });
  await s.driver.turn({ ...s.spec('e041a48e-442a-4c87-9ce9-ffac350c8dbd'), model: 'sonnet', effort: 'low' });
  expect(s.saw().argv).toEqual(['-p', '--verbose', '--output-format', 'stream-json', '--dangerously-skip-permissions', '--model', 'sonnet', '--effort', 'low', '--resume', 'e041a48e-442a-4c87-9ce9-ffac350c8dbd', '--', 'Now say what b.txt holds.']);
});

test('a turn the program calls a success and marks as an error has failed, and a limit of the plan is told apart and holds the driver back', async () => {
  const failed = stage('failed');
  const f = await failed.driver.turn(failed.spec());
  expect(f.outcome).toBe('failed');
  expect(f.report).toContain("Claude Code said: There's an issue with the selected model (no-such-model)");
  expect(f.session).toBe('e041a48e-442a-4c87-9ce9-ffac350c8dbd');

  let at = Date.parse('2026-12-01T10:00:00Z');
  const held = stage('limit', { now: () => at });
  expect(await held.driver.turn(held.spec())).toMatchObject({ outcome: 'limit', report: 'You have hit your usage limit.' });
  expect(held.driver.ready()).toEqual({ ok: false, why: 'Claude Code was held by a limit of its plan; try again after 10:30 UTC' });
  at += 31 * 60_000;
  expect(held.driver.ready()).toEqual({ ok: true });
});

test('what broke off before it said it had ended is no answer, and neither is a stream that ended well from a program that did not', async () => {
  const broken = stage('broken');
  expect(await broken.driver.turn(broken.spec())).toMatchObject({ outcome: 'interrupted', report: 'I created b.txt.' });
  const exit1 = stage('exit1');
  const ended = await exit1.driver.turn(exit1.spec());
  expect(ended.outcome).toBe('failed');
  expect(ended.report).toContain('Claude Code ended with status 1');
});

test('a worker that is stopped ends for the keeper\'s reason, and one that prints nothing is taken for hung', async () => {
  const s = stage('hang');
  const running = s.driver.turn(s.spec());
  await Bun.sleep(300);
  s.stop('stopped');
  expect(await running).toMatchObject({ outcome: 'stopped', report: 'I will read a.txt first.', session: 'e041a48e-442a-4c87-9ce9-ffac350c8dbd' });
  const hung = stage('hang', { idleMs: 300 });
  expect((await hung.driver.turn(hung.spec())).report).toContain('taken for hung');
});

test('Claude Code is ready only when its program is there and the owner signed it in', () => {
  const out = stage('ok', { signedIn: false });
  expect(out.driver.ready()).toEqual({ ok: false, why: 'Claude Code is not signed in: your owner signs it in with ./one setup agents' });
  expect(claudeDriver({ gen: 'g1', program: ['/nowhere/claude'], home: out.home }).ready()).toEqual({ ok: false, why: 'Claude Code is not installed: its program comes with the kit `claude`. Take it (`kit` with `take`, name `claude`) and start the worker again' });
});
