import { expect, test } from 'bun:test';
import { RESULT_END, RESULT_HEAD, RESULT_WHOLE } from '../../brain/episodes';
import type { EventBody, JournalEvent } from '../../brain/journal';
import { FACT_KIND, known } from '../../brain/known';
import type { Layout } from '../../brain/logbook';
import { buildMessages } from '../../brain/memory';
import { BACK_KIND, standing, WITHDRAW_KIND } from '../../brain/owned';
import { knownFirst, steady } from '../../brain/steady';
import { toolSpans } from '../../brain/tool-spans';

let n = 0;
function ev(body: EventBody): JournalEvent {
  return { v: 1, id: `e${String(++n).padStart(7, '0')}`, ts: '2026-11-11T00:00:00.000Z', gen: 'g1', ...body };
}
const said = (text: string) => ev({ type: 'stimulus', source: 'terminal', text });
const call = (id: string, name = 'bash') => ({ id, name, args: {} });
const called = (...toolCalls: ReturnType<typeof call>[]) => ev({ type: 'assistant', text: '', toolCalls });
const result = (callId: string, output: string) => ev({ type: 'tool.result', callId, output, ok: true });

test('only tools count, in displayed order, even with identical output and a reused call id', () => {
  const a = result('a', 'same'), b = result('b', 'same'), again = result('a', 'same');
  const messages = buildMessages([
    said('go'), called(call('a'), call('missing'), call('b')), b, a, called(call('a')), again,
  ], 'S', 200_000);
  expect(toolSpans(messages)).toEqual([[a.id], null, [b.id], [again.id]]);
  // Wire-shaped messages alone cannot establish provenance.
  expect(toolSpans(JSON.parse(JSON.stringify(messages)))).toEqual([null, null, null, null]);
});

test('repaired text and a look marker replaced by an image are not verbatim result spans', () => {
  const marker = `[image: memory/images/${'a'.repeat(64)}.png]`;
  const plain = result('plain', marker);
  const messages = buildMessages([
    said('go'), called(call('bad'), call('pic', 'look'), call('plain')),
    result('bad', 'bad\ud800'), result('pic', `photo\n${marker}`), plain,
  ], 'S', 200_000, { load: () => ({ name: 'photo.png', mime: 'image/png', data: 'DATA' }) });
  expect(messages.filter(m => m.role === 'tool').map(m => m.content)).toEqual(['bad�', 'photo', marker]);
  expect(toolSpans(messages)).toEqual([null, null, [plain.id]]);
});

test('clipped spans use UTF-16 offsets after moving both cuts out of surrogate pairs', () => {
  const head = '😀' + 'h'.repeat(RESULT_HEAD - 3), tail = 't'.repeat(RESULT_END - 1);
  const middle = `😀${'x'.repeat(RESULT_WHOLE)}😀`;
  const old = result('old', head + middle + tail), short = result('short', 's'.repeat(RESULT_WHOLE));
  const messages = buildMessages([said('go'), called(call('old'), call('short')), old, short], 'S', 200_000, undefined, { resultsChars: 0 });
  const shown = messages.find(m => m.role === 'tool')!.content!;
  expect(shown.startsWith(`${head}\n[${middle.length} characters`)).toBe(true);
  expect(shown.endsWith(`\n${tail}`)).toBe(true);
  expect(toolSpans(messages)).toEqual([[old.id, head.length, head.length + middle.length], [short.id]]);
});

test('a budget cut discards spans with the messages it removes', () => {
  const old = result('old', 'x'.repeat(10_000)), recent = result('recent', 'done');
  const events = [said('first'), called(call('old')), old, said('next'), called(call('recent')), recent];
  expect(toolSpans(buildMessages(events, 'S', 200_000))).toEqual([[old.id], [recent.id]]);
  const cut = buildMessages(events, 'S', 4_000);
  expect(cut.filter(m => m.role === 'tool').map(m => m.content)).toEqual(['done']);
  expect(toolSpans(cut)).toEqual([[recent.id]]);
});

function conversation() {
  const state = steady();
  return (events: JournalEvent[]) => {
    const visible = standing(events);
    return knownFirst(state.next((layout, tailChars, cutTo) => {
      let laid!: Layout;
      const messages = buildMessages(visible, 'S', 200_000, undefined, {
        layout, tailChars, cutTo, resultsChars: 500, laidOut: value => { laid = value; },
      });
      return { messages, layout: laid };
    }, {
      key: 'k', day: events.at(-1)!.ts.slice(0, 10), most: 200_000, at: events.length,
      since: from => events.slice(from), known: () => known(visible), outdated: () => new Map(),
    }));
  };
}

test('steady holds a whole result until a new day, without rewriting the previous request', () => {
  const next = conversation(), output = 'x'.repeat(4_000), old = result('old', output);
  const events = [said('go'), called(call('old')), old];
  expect(toolSpans(next(events))).toEqual([[old.id]]);
  events.push(said('y'.repeat(2_000)));
  const held = next(events);
  expect(toolSpans(held)).toEqual([[old.id]]);
  events.push({ ...said('tomorrow'), ts: '2026-11-12T00:00:00.000Z' });
  expect(toolSpans(next(events))).toEqual([[old.id, RESULT_HEAD, output.length - RESULT_END]]);
  expect(toolSpans(held)).toEqual([[old.id]]);
});

test('withdrawing a fact resets the layout; taking back a turn removes its result', () => {
  const next = conversation(), output = 'x'.repeat(4_000), old = result('old', output);
  const fact = ev({ type: 'note', kind: FACT_KIND, data: { text: 'The owner is in Lisbon', source: 'owner', episode: 'e' } });
  const events = [fact, said('go'), called(call('old')), old];
  expect(toolSpans(next(events))).toEqual([[old.id]]);
  const turn = said('y'.repeat(2_000)), recent = result('recent', 'done');
  events.push(turn, called(call('recent')), recent);
  expect(toolSpans(next(events))).toEqual([[old.id], [recent.id]]);
  events.push(ev({ type: 'note', kind: WITHDRAW_KIND, data: { ids: [fact.id] } }));
  expect(toolSpans(next(events))).toEqual([[old.id, RESULT_HEAD, output.length - RESULT_END], [recent.id]]);
  events.push(ev({ type: 'note', kind: BACK_KIND, data: { to: turn.id } }));
  expect(toolSpans(next(events))).toEqual([[old.id]]);
});

test('legacy non-string results rendered as text are not verbatim', () => {
  const malformed = result('old', { foo: 2 } as unknown as string);
  expect(toolSpans(buildMessages([said('go'), called(call('old')), malformed], 'S', 200_000))).toEqual([null]);
});
