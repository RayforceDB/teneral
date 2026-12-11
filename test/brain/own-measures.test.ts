import { expect, test } from 'bun:test';
import type { JournalEvent } from '../../brain/journal';
import type { Intention } from '../../brain/known';
import { MEASURES, measure, ownerLines, pastTheToolsOf, workedOf, type Source } from '../../brain/measures';
import { CLOSED_GRACE_MS, MEASURE_DROPPED_KIND, MEASURE_KIND, MEASURE_TIED_KIND, OWN_MOST, asMeasure, chosenBy, countOf, defined, heldToAccount, isBad, keyOf, ownList, ownMeasures, shownOf } from '../../brain/own-measures';
import { chooses, chosenOf, talliedOf } from '../../brain/past';

const at = Date.parse('2026-12-04T12:00:00.000Z');
const DAY = 86_400_000;
let n = 0;
const ev = (e: Record<string, unknown>, ago = 3_600_000): JournalEvent => ({ v: 1, id: `e${n++}`, ts: new Date(at - ago).toISOString(), gen: 'g', ...e }) as JournalEvent;
const note = (kind: string, data: unknown, ago = 3_600_000): JournalEvent => ev({ type: 'note', kind, data }, ago);
const bash = (command: string, ago?: number): JournalEvent => ev({ type: 'tool.intent', callId: `c${n}`, name: 'bash', args: { command } }, ago);
const source = (recent: JournalEvent[]): Source => ({ at, events: (q) => chosenOf(recent, q, false, Infinity), tallied: (q, by) => talliedOf(recent, q, by), worked: workedOf(recent), tools: [], lessons: [], called: () => [], notes: () => [] });
const READS = { id: 'file-reads', what: 'the journal read as a file', count: { type: 'tool.intent', name: 'bash', has: ['journal.jsonl', 'TENERAL_JOURNAL'] }, days: 1, above: 2, decide: 'Decide which tool should have answered the commonest of them' };

test('a measure of the agent\'s own is a selection of events, counted by the registry: the agent says what is counted and never the count', () => {
  const d = defined(READS);
  const recent = [bash('jq . "$TENERAL_JOURNAL"'), bash('rg x /teneral/memory/JOURNAL.jsonl'), bash('ls'), bash('cat memory/journal.jsonl', 2 * DAY), ev({ type: 'tool.intent', callId: 'r', name: 'recall', args: { question: 'journal.jsonl' } })];
  // Two in the last day: the one from two days ago is past the stretch, `ls` has none of the pieces, and recall is another tool.
  expect(countOf(d, source(recent))).toEqual({ n: 2, days: 1 });
  expect(isBad(d, countOf(d, source(recent)))).toBe(false);
  const more = [...recent, bash('head -c 10 $TENERAL_JOURNAL')];
  expect(isBad(d, countOf(d, source(more)))).toBe(true);
  // As a share of something else it is a percent, and a share of nothing is neither good nor bad.
  const share = defined({ ...READS, id: 'file-share', of: { type: 'tool.intent' }, above: 50 });
  expect(shownOf(countOf(share, source(more)))).toBe('3 of 5 (60%) in the last day');
  expect(isBad(share, countOf(share, source(more)))).toBe(true);
  expect(isBad(share, countOf(share, source([])))).toBe(false);
  // Each part of a selection that is given must hold.
  const selects = (s: Parameters<typeof chosenBy>[0], e: JournalEvent): boolean => chooses(chosenBy(s, 0), e);
  expect(selects({ type: 'stimulus', source: 'agent:github' }, ev({ type: 'stimulus', source: 'agent:github', text: 'x' }))).toBe(true);
  expect(selects({ type: 'stimulus', source: 'agent:github' }, ev({ type: 'stimulus', source: 'terminal', text: 'x' }))).toBe(false);
  expect(selects({ type: 'note', kind: 'turn.failed' }, note('turn.failed', {}))).toBe(true);
  expect(selects({ type: 'note', kind: 'turn.failed' }, note('body.trouble.v1', {}))).toBe(false);
});

test('a definition is held to its form, and says what is wrong in words that can be acted on', () => {
  for (const [bad, said] of [
    [{ ...READS, id: 'X' }, /id must be/],
    [{ ...READS, days: 30 }, /days must be/],
    [{ ...READS, above: undefined }, /one of above and below/],
    [{ ...READS, below: 1 }, /one of above and below/],
    [{ ...READS, decide: '' }, /decide must say/],
    [{ ...READS, count: { type: 'everything' } }, /count\.type must be one of/],
    [{ ...READS, count: { type: 'note', name: 'bash' } }, /goes with type tool\.intent/],
    [{ ...READS, count: { type: 'tool.intent', has: ['x'] } }, /pieces of text/],
    [{ ...READS, of: { type: 'tool.intent' }, above: 500 }, /share in percent/],
  ] as const) expect(() => defined(bad)).toThrow(said);
});

test('its own measures are counted in one pass with the species\', told with the decision asked when bad, and shown to the owner in the same list', () => {
  const notes = [note(MEASURE_KIND, READS)];
  const own = ownList(notes);
  const recent = [bash('jq . $TENERAL_JOURNAL'), bash('jq .ts $TENERAL_JOURNAL'), bash('jq .id $TENERAL_JOURNAL')];
  const all = measure(source(recent), [...MEASURES, ...own]);
  expect(all.counted[keyOf('file-reads')]).toEqual({ n: 3, days: 1 });
  expect(all.text).toContain('Your own measure file-reads (the journal read as a file) stands at 3 in the last day, which you set as bad above 2. Decide which tool should have answered the commonest of them.');
  expect(ownerLines(all.counted, [...MEASURES, ...own]).find((l) => l.id === keyOf('file-reads'))).toEqual({ id: 'own.file-reads', what: 'the journal read as a file', text: '3 in the last day, bad (above 2)' });
  // Well, it says nothing to the agent and is still shown to the owner.
  const well = measure(source(recent.slice(0, 1)), own);
  expect(well.text).toBe('');
  expect(ownerLines(well.counted, own)[0]!.text).toBe('1 in the last day');
  // A note of an older or another shape under the same key is passed over.
  expect(asMeasure(ownMeasures(notes).held[0]!).owner({ odd: true } as never)).toBe('');
});

test('a definition does not change: the first stands, a second of the same name is nothing, and a dropped one may be defined again', () => {
  const first = note(MEASURE_KIND, READS, 5000);
  const second = note(MEASURE_KIND, { ...READS, above: 99 }, 4000);
  expect(ownMeasures([first, second]).held.map((m) => m.above)).toEqual([2]);
  const dropped = note(MEASURE_DROPPED_KIND, { id: 'file-reads', why: 'it counted replays too', bad: true, shown: '9 in the last day' }, 3000);
  const again = note(MEASURE_KIND, { ...READS, above: 99 }, 2000);
  const now = ownMeasures([first, second, dropped, again]);
  expect(now.held.map((m) => m.above)).toEqual([99]);
  expect(now.dropped).toMatchObject([{ id: 'file-reads', bad: true, why: 'it counted replays too' }]);
  // No more than the most are held, and what is no definition defines nothing.
  const many = Array.from({ length: OWN_MOST + 3 }, (_, i) => note(MEASURE_KIND, { ...READS, id: `m-${i}xx` }));
  expect(ownMeasures([...many, note(MEASURE_KIND, { id: 'bad' })]).held).toHaveLength(OWN_MOST);
});

test('a measure dropped while bad is asked about once, and a task closed as done whose measure still stands bad comes back until the measure is well', () => {
  const task = (ended: Intention['ended'], endedAgo: number): Intention => ({ id: 'intention-1', mark: 'Iabc12345', text: 'Give the past a lookup by fields', at: '', waits: false, put: false, puts: 0, origin: 'own', ended, endedAt: new Date(at - endedAgo).toISOString() }) as unknown as Intention;
  const notes = [note(MEASURE_KIND, READS, 9 * DAY), note(MEASURE_TIED_KIND, { id: 'file-reads', intention: 'intention-1' }, 9 * DAY)];
  const reads = [bash('jq . $TENERAL_JOURNAL'), bash('jq .a $TENERAL_JOURNAL'), bash('jq .b $TENERAL_JOURNAL')];
  const bad = source(reads);
  const told = heldToAccount(notes, [task('done', 3 * DAY)], bad, '');
  expect(told).toContain('You closed Iabc12345 as done on 2026-12-01 (Give the past a lookup by fields), and the measure it was to move, file-reads (the journal read as a file), stands at 3 in the last day, still bad above 2.');
  expect(told).toContain('take the task up again, or say why the measure counts the wrong thing');
  // Not before a change could show, not for a task given up, not when the measure is well, and not for a task still open.
  expect(heldToAccount(notes, [task('done', CLOSED_GRACE_MS - 1000)], bad, '')).toBe('');
  expect(heldToAccount(notes, [task('dropped', 3 * DAY)], bad, '')).toBe('');
  expect(heldToAccount(notes, [task('done', 3 * DAY)], source(reads.slice(0, 1)), '')).toBe('');
  expect(heldToAccount(notes, [], bad, '')).toBe('');
  // Dropped while bad: said at the next look, and not at the one after.
  const dropped = note(MEASURE_DROPPED_KIND, { id: 'file-reads', why: 'the replays are counted too, and they are no readings', bad: true, shown: '3 in the last day' }, 1000);
  const before = new Date(at - 2000).toISOString(), after = new Date(at).toISOString();
  expect(heldToAccount([...notes, dropped], [task('done', 3 * DAY)], bad, before)).toContain('You dropped your measure file-reads while it stood bad (3 in the last day), saying: the replays are counted too');
  expect(heldToAccount([...notes, dropped], [task('done', 3 * DAY)], bad, after)).toBe('');
  // Dropped while well, nothing is asked.
  expect(heldToAccount([notes[0]!, note(MEASURE_DROPPED_KIND, { id: 'file-reads', why: 'x', bad: false, shown: '' }, 1000)], [], bad, before)).toBe('');
});

test('the species counts the journal read as a file against the tools that ask the past, and says nothing of a reading or two', () => {
  const recent = [bash('jq . "$TENERAL_JOURNAL"'), ev({ type: 'tool.intent', callId: 's', name: 'script', args: { code: 'readFileSync("/teneral/memory/journal.jsonl")' } }), bash('ls'), ev({ type: 'tool.intent', callId: 'r', name: 'recall', args: { question: 'what did Anton say of journal.jsonl' } }), ev({ type: 'tool.intent', callId: 'o', name: 'open', args: {} }), bash('cat $TENERAL_JOURNAL', 2 * DAY)];
  recent.push(bash("grep journal.jsonl brain/manual.md"), bash("bun -e askBody('/teneral/memory/journal.jsonl')"), bash("cat /tmp/replay/journal.jsonl"), bash("touch /tmp/fixture/journal.jsonl"));
  expect(pastTheToolsOf(source(recent), at - DAY)).toEqual({ file: 2, mentions: 4, tools: 2, days: 1 });
  const m = (MEASURES as unknown as { id: string; agent(v: unknown, s: Source): string; owner(v: unknown): string }[]).find(x => x.id === "journal")!;
  const v = {file: 2, mentions: 4, tools: 2, days: 1};
  expect(m.agent(v,source([]))).toBe("");
  expect(m.owner(v)).toContain("2 recognizable direct read commands, 4 other journal mentions");
  const legacy = {file: 5, tools: 68, days: 1};
  expect(m.owner(legacy)).toBe('5 journal filename mentions (not classified), 68 memory-tool calls in a day');
  expect(m.agent(legacy, source([]))).toBe('');
});

test('journal classifier leaves split commands and unmatched quotes unclassified and skips large batches', () => {
  const path = '/teneral/memory/journal.jsonl';
  const rows = [bash(`cat\n${path}`), bash(`cat "${path}`), bash(`cat ${path}"`), bash(`cat\t"${path}"`)];
  expect(pastTheToolsOf(source(rows), at-DAY)).toEqual({file:1,mentions:3,tools:0,days:1});
  const broad = source(Array.from({length:129}, () => bash(`cat ${path}`)));
  expect(pastTheToolsOf({...broad, events(){throw Error('must not fetch full events')}},at-DAY)).toEqual({file:0,mentions:129,tools:0,days:1,skipped:true});
});
