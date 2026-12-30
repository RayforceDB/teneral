import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handsOf, handsProjection } from '../../brain/hands-table';
import type { JournalEvent } from '../../brain/journal';
import { MEASURES, freshOf, measure, ownerLines, workedOf, type HandWork, type Measure, type Source } from '../../brain/measures';
import { journalPast, projections, storePast } from '../../brain/past';
import { openStore } from '../../brain/store';
import { library, ray } from './rayforce';

const HOUR = 3_600_000, DAY = 24 * HOUR, T0 = Date.parse('2026-12-20T08:00:00.000Z');
let n = 0;
const ev = (at: number, body: Record<string, unknown>): JournalEvent => ({ v: 1, id: `h${++n}`, ts: new Date(at).toISOString(), gen: 'g', ...body }) as JournalEvent;
const said = (at: number): JournalEvent => ev(at, { type: 'stimulus', source: 'terminal', text: 'Go on.' });
const wrote = (at: number, code: string, name = 'bash', within?: string): JournalEvent => ev(at, { type: 'tool.intent', callId: `c${n}`, name, args: name === 'bash' ? { command: code } : { code }, ...(within === undefined ? {} : { within }) });
/** The same program with what differs from one writing to the next: a number, a hash, a temporary path. */
const queue = (i: number): string => `gh api graphql -f query='mutation { enqueue(input: { pull: ${100 + i}, head: "${(0xabcdef0 + i).toString(16)}" }) { entry { position state } } }' > /tmp/q-${i}.json && jq -r .data.entry.state /tmp/q-${i}.json`;
const word = (x: number): string => Array.from({ length: 4 }, (_, k) => String.fromCharCode(97 + (Math.floor(x / 26 ** k) % 26))).join('');
const unlike = (i: number): string => `node -e "${Array.from({ length: 30 }, (_, k) => `${word(i * 30 + k)} = ${word((i * 7919 + k * 104_729) % 456_976)};`).join(' ')}"`;

/** Four days: one program written twice a day, each time in a turn of its own, among others written once. */
function life(): JournalEvent[] {
  const out: JournalEvent[] = [];
  for (let i = 0; i < 8; i++) {
    const at = T0 + i * 12 * HOUR;
    out.push(said(at), wrote(at + 1000, queue(i)), wrote(at + 2000, unlike(i)), wrote(at + 3000, 'git status --short'));
  }
  return out;
}

test('a program written again over days is one kind, by whatever it differs in, and a command is none', () => {
  const v = handsOf(life(), T0 + 4 * DAY)!;
  expect(v).toMatchObject({ pieces: 16, again: 8, kinds: 1 });
  expect(v.top).toEqual([{ code: queue(0).slice(0, 100), times: 8, turns: 8, days: 4 }]);
});

test('it is told only of what was written in several turns on several days of the last week, and by hand', () => {
  const at = T0 + 2 * DAY;
  // Many times in one turn, or in many turns of one day, is one piece of work.
  expect(handsOf([said(T0), ...Array.from({ length: 9 }, (_, i) => wrote(T0 + i * HOUR, queue(i)))], at)).toMatchObject({ pieces: 9, kinds: 0 });
  expect(handsOf(Array.from({ length: 6 }, (_, i) => [said(T0 + i * HOUR), wrote(T0 + i * HOUR + 1, queue(i))]).flat(), at)).toMatchObject({ pieces: 6, kinds: 0 });
  // What a script or a tool of a kit ran is not written by hand.
  for (const within of ['script', 'kit:reports/c1']) expect(handsOf(life().map((e) => (e.type === 'tool.intent' ? { ...e, within } : e) as JournalEvent), T0 + 4 * DAY)).toBeNull();
  expect(handsOf(life(), T0 + 30 * DAY)).toBeNull();
  // A script of its own is written as a command is.
  expect(handsOf(life().map((e) => (e.type === 'tool.intent' ? wrote(Date.parse(e.ts), (e.args as { command: string }).command, 'script') : e)), T0 + 4 * DAY)).toMatchObject({ again: 8 });
});

test.skipIf(!library)('both kinds of past answer alike, as the journal grows and when it is opened again', () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'hands-')), 'journal.jsonl');
  const line = (e: JournalEvent): string => `${JSON.stringify(e)}\n`;
  writeFileSync(journal, life().map(line).join(''));
  const at = T0 + 4 * DAY, open = () => openStore(ray(), journal, undefined, projections());
  const stored = storePast(journal, ray(), open(), false);
  expect(stored.hands(at)).toEqual(journalPast(journal).hands(at));
  expect(stored.hands(at)).toMatchObject({ again: 8 });
  appendFileSync(journal, line(wrote(at - HOUR, queue(50))));
  // Of the turn that was being lived when the tables were written: the same turn as before.
  stored.known();
  expect(stored.hands(at)).toEqual(journalPast(journal).hands(at));
  open().persist();
  appendFileSync(journal, line(wrote(at - HOUR / 2, queue(51))));
  const again = storePast(journal, ray(), open(), false);
  expect(again.hands(at)).toEqual(journalPast(journal).hands(at));
  expect(again.hands(at)!.top[0]).toMatchObject({ times: 10, turns: 8 });
  expect(again.hands(T0 - DAY)).toBeNull();
});

test('a week and a day is kept, and what is let go is not found again', () => {
  const made = handsProjection();
  let seq = 0;
  for (const e of [...life(), ...life().map((e) => ({ ...e, ts: new Date(Date.parse(e.ts) + 20 * DAY).toISOString() }) as JournalEvent)]) made.step(e, seq++);
  const t = made.tables();
  expect((t.calls!.ms as { data: BigInt64Array }).data.length).toBe(16);
  expect((t.kinds!.code as { data: string[] }).data).toHaveLength(9);
});

test('thousands of pieces each unlike the rest are taken in quickly', () => {
  const made = handsProjection(), events = Array.from({ length: 6000 }, (_, i) => wrote(T0 + i * 60_000, unlike(i)));
  const t = performance.now();
  events.forEach((e, i) => { made.step(e, i); });
  expect(performance.now() - t).toBeLessThan(4000);
  expect((made.tables().kinds!.code as { data: string[] }).data.length).toBeGreaterThan(5900);
}, 30_000);

test('the measure says what was written, which tools of its own it has and calls, and speaks again when it has doubled', () => {
  const m = (MEASURES as unknown as Measure<HandWork>[]).find((x) => x.id === 'byhand')!;
  const src = (again: number): Source => ({ at: T0, events: () => [], tallied: () => [{ key: 'queue_pull', n: 3 }], worked: workedOf([]), tools: [], lessons: [], called: () => [], notes: () => [],
    hands: () => ({ pieces: 400, again, kinds: again === 0 ? 0 : 2, top: again === 0 ? [] : [{ code: 'gh api graphql', times: again - 4, turns: 9, days: 5 }] }), ownTools: () => ['queue_look', 'queue_pull'] });
  const all = measure(src(30));
  expect(all.each.byhand).toContain('you wrote 400 pieces of shell and script by hand, and 30 of them were of 2 kinds you had written before');
  expect(all.each.byhand).toContain('- `gh api graphql`: 26 times, in 9 turns on 5 days');
  expect(all.each.byhand).toContain('`queue_pull` 3, `queue_look` 0');
  expect(ownerLines(all.counted).find((l) => l.id === 'byhand')?.text).toBe('30 of 400 pieces of code in a week written by hand again, of 2 kinds; its own tools: queue_pull 3, queue_look 0');
  // Nothing again: the owner still sees the figure, and nothing is asked.
  expect(measure(src(0)).each.byhand).toBeUndefined();
  expect(m.owner(m.count(src(0))!)).toStartWith('0 of 400');
  expect(freshOf(measure(src(59)).told, all.told)).not.toContain('byhand');
  expect(freshOf(measure(src(60)).told, all.told)).toContain('byhand');
  expect(m.count({ ...src(1), hands: undefined })).toBeNull();
});

for (const stored of [false, true]) test.skipIf(stored && !library)(`the tools of its own are counted over the very same week as the work, to the millisecond: ${stored ? 'database' : 'journal'}`, () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'hands-')), 'journal.jsonl');
  const now = Date.parse('2026-12-20T08:00:00.000Z'), first = now - 7 * DAY;
  const times = [now - 15 * DAY, first - 1, first, now - DAY, now, now + 1];
  writeFileSync(journal, times.flatMap((ms, i) => [
    { type: 'tool.intent', callId: `s${i}`, name: 'sample', args: {} }, { type: 'tool.intent', callId: `b${i}`, name: 'bash', args: { command: queue(i) } },
  ].map((e, k) => `${JSON.stringify({ v: 1, id: `e${i}${k}`, ts: new Date(ms).toISOString(), gen: 'g', ...e })}\n`)).join(''));
  const past = stored ? storePast(journal, ray(), openStore(ray(), journal, undefined, projections(), () => now + DAY), false) : journalPast(journal);
  const m = (MEASURES as unknown as Measure<HandWork>[]).find((x) => x.id === 'byhand')!;
  const v = m.count({ at: now, tallied: (q, by) => past.tallied(q, by), hands: (at) => past.hands(at), ownTools: () => ['older', 'sample'] } as Partial<Source> as Source)!;
  // One call and one piece of code at each moment: as many of the one as of the other.
  expect(v.own).toEqual([{ tool: 'sample', times: 3 }, { tool: 'older', times: 0 }]);
  expect(v.pieces).toBe(3);
});

test('what was counted of code written again before it had a measure of its own is still shown', () => {
  const old = { mechanics: { alike: [{ code: 'x', turns: 4 }], again: 4, loose: [], loosen: 0, skills: [], skilled: 0, equipment: [], brought: 0 } };
  expect(ownerLines(old)).toEqual([{ id: 'mechanics', what: expect.any(String), text: '4 pieces of code written again' }]);
});
