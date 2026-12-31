import { checkWaits } from "./check-waits";
import { expect, test } from 'bun:test';
import type { EventBody, JournalEvent } from '../../brain/journal';
import { waitsOf } from '../../brain/measures';
import { NO_OP_REPLY, QUIET_REPLY, ROUND_LIMIT_REPLY, SAME_REQUEST_REPLY } from '../../brain/quiet';
import { workedProjection } from '../../brain/worked-table';
import { SHOWN_KIND } from '../../brain/shown';

// Synthetic DM stimuli (body/chat.ts); receipts and definite send failure from body/chat-tools.ts.
const cases = [
  { label: 'delivered DM reply', id: 11, line: 'Is it ready?', name: 'chat_reply', args: { message: 'zulip:11', content: 'Yes.' }, ok: true, output: 'Reply sent as zulip:21.', wordless: 0 },
  { label: 'delivered reaction to praise', id: 12, line: 'Nice work!', name: 'chat_react', args: { message: 'zulip:12', emoji: 'thumbs_up' }, ok: true, output: 'Reacted to zulip:12 with thumbs_up.', wordless: 0 },
  { label: 'failed send', id: 13, line: 'Send me the status.', name: 'chat_send', args: { service: 'zulip', user: '7', content: 'Ready.' }, ok: false, output: 'error: part 1 of 1 was not sent: forbidden.', wordless: 1 },
  { label: 'tool-only substantive request', id: 14, line: 'What does status.txt say?', name: 'read', args: { path: 'status.txt' }, ok: true, output: 'Ready.', wordless: 1 },
];

function turn(c: typeof cases[number]): JournalEvent[] {
  // brain/loop.ts records the assistant call before its intent and links its result by callId, not name.
  const call = { id: `c${c.id}`, name: c.name, args: c.args };
  const bodies: EventBody[] = [
    { type: 'stimulus', source: 'owner:zulip', text: `Zulip private ${c.id}\nAPI-verified owner message.\n${c.line}` },
    { type: 'note', kind: SHOWN_KIND, data: { through: `${c.id}-0` } },
    { type: 'assistant', text: '', toolCalls: [call] },
    { type: 'tool.intent', callId: call.id, name: call.name, args: call.args },
    { type: 'tool.result', callId: call.id, ok: c.ok, output: c.output },
    { type: 'note', kind: SHOWN_KIND, data: { through: `${c.id}-4` } },
    { type: 'assistant', text: QUIET_REPLY, toolCalls: [] },
  ];
  return bodies.map((body, i) => ({ ...body, v: 1, gen: 'test', id: `${c.id}-${i}`, ts: new Date(1000 * (c.id + i)).toISOString() }));
}

// Check each turn independently: swapping the reaction and failed-send verdicts preserves the total.
for (const c of cases) {
  test(`waitsOf: ${c.label}`, () => {
    expect(waitsOf(turn(c), 0)).toMatchObject({ lines: 1, wordless: c.wordless });
  });
  test(`worked waits row: ${c.label}`, () => {
    const projection = workedProjection();
    turn(c).forEach((e, i) => projection.step(e, i + 1));
    const delay = projection.tables().waits!.delay!;
    if (delay.type !== 'i64') throw new Error('expected integer wait delays');
    expect(Array.from(delay.data, d => d >= 0n ? 'answered' : d === -1n ? 'wordless' : 'open'))
      .toEqual([c.wordless ? 'wordless' : 'answered']);
  });
}

// Keep the receipt grammar tied to body/chat-tools.ts and the adapter, not keywords in output.
const stimulus = (title: string, kind: string, sender: object) => `${title} ${kind} 11\nAPI-verified owner message.\n${JSON.stringify(sender)}`;
const zulip = stimulus('Zulip', 'private', { sender_id: 7, content: 'hello' });
const telegram = stimulus('Telegram', 'private', { sender_id: 7, chat_id: 7, message_id: 18, update: 11 });
const board = stimulus('Rayboard', 'dm', { sender: 'u_12345678', seq: 11 });
const reply = { message: 'zulip:11' }, send = { service: 'zulip', user: '7' };
const delivered = 'Reply sent as zulip:21.', sent = 'Message sent as zulip:21.';
const receipts: [string, string, string, Record<string, unknown>, string, boolean][] = [
  ['direct send', zulip, 'chat_send', send, sent, true],
  ['wrong user', zulip, 'chat_send', { ...send, user: '8' }, sent, false],
  ['wrong service', zulip, 'chat_send', { service: 'telegram', user: '7' }, 'Message sent as telegram:7.32.', false],
  ['channel send', zulip, 'chat_send', { service: 'zulip', channel: '7' }, sent, false],
  ['missing sender', zulip.replace('sender_id', 'quoted_id'), 'chat_send', send, sent, false],
  ['different message', zulip, 'chat_reply', { message: 'zulip:12' }, delivered, false],
  ['wrong receipt service', zulip, 'chat_reply', reply, 'Reply sent as rayboard:21.', false],
  ['unrelated result', zulip, 'read', reply, delivered, false],
  ['uncertain delivery, even with ok flag', zulip, 'chat_reply', reply, 'part 2 of 2 may or may not have been sent. Already sent: zulip:21', false],
  ['not a receipt', zulip, 'chat_reply', reply, 'sent', false],
  ['multipart', zulip, 'chat_reply', reply, 'Reply sent as zulip:21, zulip:22 (2 parts).', true],
  ['agenda recording failed after delivery', zulip, 'chat_send', send, `${sent} Agenda receipt not recorded; do not resend.`, true],
  ['mentions hushed', zulip, 'chat_reply', reply, `${delivered} A mention of everyone in it was sent as one that notifies nobody: calling a whole channel is your owner's to ask for, in a message of their own.`, true],
  ['compatibility wrapper', zulip, 'zulip_reply', { message_id: 11 }, 'Zulip reply sent as zulip:21.', true],
  ['legacy receipt', zulip, 'zulip_reply', { message_id: 11 }, 'Zulip reply sent: message 21', true],
  ['Telegram composite receipt', telegram, 'chat_reply', { message: 'telegram:11' }, 'Reply sent as telegram:7.32.', true],
  ['Telegram exact chat/message alias', telegram, 'chat_reply', { message: 'telegram:7.18' }, 'Reply sent as telegram:7.32.', true],
  ['Telegram receipt in another chat', telegram, 'chat_reply', { message: 'telegram:11' }, 'Reply sent as telegram:8.32.', false],
  ['Telegram send receipt in another DM', telegram, 'chat_send', { service: 'telegram', user: '7' }, 'Message sent as telegram:8.32.', false],
  ['Rayboard owner send', board, 'chat_send', { service: 'rayboard', user: '@u_12345678' }, 'Message sent as rayboard:21.', true],
  ['different reaction target', zulip, 'chat_react', { ...reply, emoji: 'eyes' }, 'Reacted to zulip:12 with eyes.', false],
  ['reaction removed', zulip, 'chat_react', { ...reply, emoji: 'eyes', remove: true }, 'Reaction eyes taken off zulip:11.', false],
];
function both(bodies: (EventBody & { gen?: string })[], expected: number[], checkpoint?: number, measureSize: boolean | ((state: string) => void) = false) {
  const events = bodies.map((body, i) => ({ gen: 'test', ...body, v: 1, id: `e${i}`, ts: new Date(1000 * (1+i)).toISOString() }));
  checkWaits(events, expected, checkpoint, measureSize);
}
const quiet: EventBody = { type: 'assistant', text: QUIET_REPLY, toolCalls: [] };
for (const [label, text, name, args, output, answers] of receipts) test(label, () => {
  both([{ type: 'stimulus', source: `owner:${text.split(' ')[0]!.toLowerCase()}`, text },
    shown('e0'), { type: 'tool.intent', callId: 'c', name, args }, { type: 'tool.result', callId: 'c', ok: true, output }, quiet], [answers ? 3000 : -1]);
});
test('terminal prose, exact chat delivery and quiet close only their respective waits', () => {
  both([{ type: 'stimulus', source: 'terminal', text: 'Ready?' }, { type: 'stimulus', source: 'owner:zulip', text: zulip },
    { type: 'stimulus', source: 'owner:zulip', text: zulip.replace('private 11', 'private 12') },
    shown('e2'), { type: 'assistant', text: 'Yes.', toolCalls: [] }, { type: 'tool.intent', callId: 'c', name: 'chat_reply', args: reply },
    { type: 'tool.result', callId: 'c', ok: true, output: delivered }, shown('e6'), quiet], [4000, 5000, -1]);
});
test('an intent alone, an unlinked receipt, and ordinary prose do not answer chat', () => {
  both([{ type: 'stimulus', source: 'owner:zulip', text: zulip }, { type: 'tool.intent', callId: 'c', name: 'chat_reply', args: reply },
    { type: 'tool.result', callId: 'other', ok: true, output: delivered }, { type: 'assistant', text: 'Done.', toolCalls: [] }], [-2]);
});
test('a DM sent for an open wait does not answer a later line arriving mid-call', () => {
  both([{ type: 'stimulus', source: 'owner:zulip', text: zulip },
    shown('e0'), { type: 'tool.intent', callId: 'c', name: 'chat_send', args: send },
    { type: 'stimulus', source: 'owner:zulip', text: zulip.replace('private 11', 'private 12') },
    { type: 'tool.result', callId: 'c', ok: true, output: sent }, quiet], [4000, -2]);
});

const shown = (through: string): EventBody => ({ type: 'note', kind: SHOWN_KIND, data: { through } });
const term: EventBody = { type: 'stimulus', source: 'terminal', text: 'Ready?' };
const dm = (id: number): EventBody => ({ type: 'stimulus', source: 'owner:zulip', text: zulip.replace('private 11', `private ${id}`) });
const words = (text: string): EventBody => ({ type: 'assistant', text, toolCalls: [] });
const intent: EventBody = { type: 'tool.intent', callId: 'c', name: 'chat_send', args: send };
const result: EventBody = { type: 'tool.result', callId: 'c', ok: true, output: sent };
for (const text of ['[details](#here)', NO_OP_REPLY, SAME_REQUEST_REPLY, '[round limit notes](#limit)']) {
  test(`visible terminal reply: ${text}`, () => both([term, shown('e0'), term, words(text)], [3000, -2]));
}
test('quiet is a whole reply; a raced arrival needs its own request', () => {
  both([term, words(''), term, shown('e1'), words(`${QUIET_REPLY}\n${ROUND_LIMIT_REPLY}`), shown('e4'), words('here')], [-1, 4000]);
  both([term, shown('missing'), quiet], [-3]);
});
test('one destination is not proof for either of two shown messages', () => {
  both([dm(11), dm(12), shown('e1'), intent, result, quiet], [-1, -1]);
});
test('a batch header is not individual owner provenance', () => {
  const text = 'Zulip stream 11\nAPI-verified owner messages in a channel.\n{"sender_id":7}\n{"sender_id":8}';
  both([{ type: 'stimulus', source: 'owner:zulip', text }, shown('e0'),
    { ...intent, name: 'chat_reply', args: reply }, { ...result, output: delivered }, quiet], [-1]);
});
test('intent freezes the informing request, not the latest arrival or the request at result', () => {
  both([dm(11), shown('e0'), dm(12), words(''), intent, dm(13), shown('e5'), result, quiet], [7000, -1, -1], 4);
  both([term, shown('e0'), dm(11), words(''), intent, result, shown('e0'), quiet], [-1, -2], 4);
});
for (const scope of ['within', 'gen'] as const) test(`same call id in distinct ${scope} scopes survives restore`, () => {
  both([dm(11), dm(12), shown('e1'),
    { ...intent, [scope]: 'a', name: 'chat_reply', args: reply },
    { ...intent, [scope]: 'b', name: 'chat_reply', args: { message: 'zulip:12' } },
    { ...result, [scope]: 'a', output: delivered }, { ...result, [scope]: 'b', ok: false }, quiet], [5000, -1], 4);
});
test('a later marker cannot broaden the assistant that proposed the call', () => {
  both([term, shown('e0'), words(''), dm(11), shown('e3'), intent, result, quiet], [-1, -1], 5);
});
test('legacy assistant before an arrival is evidence against attributing its call to that arrival', () => {
  both([words(''), dm(11), intent, result, quiet], [-3]);
});

test('legacy visibility is unknown; receipts with exact message targets still count', () => {
  const exact = { ...intent, name: 'chat_reply', args: reply };
  both([dm(11), shown('missing'), words(''), exact, { ...result, output: delivered }], [4000], 3);
  both([dm(11), shown('missing'), intent, result], [-3], 2);
  both([dm(11), intent, result], [-3], 1);
  both([dm(11), quiet, exact, { ...result, output: delivered }], [3000], 2);
  both([term, words('Maybe'), shown('e0'), words('Yes')], [3000], 1);
  both([dm(11), words(''), shown('e0'), intent, result], [-3], 2);
});

test('10k markerless requests: evicted arbitrary IDs cannot prove visibility; an open line still resolves', () => {
  const requests = Array.from({ length: 10_000 }, () => words('working'));
  both([dm(11), ...requests, shown('e1'), quiet], [-3], 10_000, true);
  both([dm(11), ...requests, shown('e1'), quiet, shown('e0'), quiet], [-1], 10_002);
});

for (const [label, decisive] of [['terminal prose', words('Ready.')], ['silent close', quiet]] as const) {
  test(`markerless ${label} cannot reuse the previous request after restore`, () => {
    both([term, shown('e0'), words(''), decisive], [-3], 2);
  });
}
const proposing: EventBody = { type: 'assistant', text: '', toolCalls: [{ id: 'c', name: 'chat_send', args: send }] };
test('markerless proposing assistant cannot reuse proof for a delivered DM', () => {
  both([dm(11), shown('e0'), words(''), proposing, intent, result], [-3], 4);
});
for (const channel of ['', ' \t ']) test(`direct DM with channel ${JSON.stringify(channel)} survives restore`, () => {
  const args = { ...send, channel };
  both([dm(11), shown('e0'), { ...proposing, toolCalls: [{ id: 'c', name: 'chat_send', args }] },
    { ...intent, args }, result], [4000], 3);
});
test('a later unresolved marker does not erase the proven proposing assistant cutoff', () => {
  both([dm(11), shown('e0'), proposing, dm(12), shown('missing'), intent, result], [6000, -2], 4);
});

test('10k markerless owner lines: preserve historical outcomes, not 10k matching records', () => {
  const lines = Array<EventBody>(10_000).fill(term);
  both([...lines, quiet, shown('e9999'), quiet], [...Array(9872).fill(-3), ...Array(128).fill(-1)], 10_000, state => {
    expect(JSON.parse(state).open.lines.length).toBe(128);
    expect(Buffer.byteLength(state)).toBeLessThan(32 * 1024);
  });
});

test('128 live calls survive restore; overflow cannot turn a lost result into silence', () => {
  const calls = Array.from({ length: 128 }, (_, i) => ({ ...intent, name: 'chat_reply', callId: `r${i}`, args: reply }));
  both([dm(11), ...calls, { ...result, callId: 'r127', output: delivered }], [129000], 128, state => {
    expect(JSON.parse(state).open.calls.length).toBe(128);
    expect(Buffer.byteLength(state)).toBeLessThan(100 * 1024);
  });
  both([dm(11), ...calls, { ...calls[0]!, callId: 'overflow' }, result, shown('e0'), quiet], [-3], 129);
});

test('eviction must not manufacture a unique receipt target across restore', () => {
  both([dm(11), ...Array<EventBody>(127).fill(term), dm(11), { ...intent, name: 'chat_reply', args: reply },
    { ...result, output: delivered }, shown('e128'), quiet], [-3, ...Array(127).fill(-1), -3], 128);
});

for (const [emoji, normalized, valid] of [
  [' :Private_Sentinel+-99: ', 'Private_Sentinel+-99', true], [17, '17', true],
  ['Private Sentinel!', 'Private Sentinel!', false], ['x'.repeat(61), 'x'.repeat(61), false],
] as const) test(`reaction tool grammar: ${normalized}, valid=${valid}`, () => {
  const scope = { callId: 'call-SENTINEL', gen: 'gen-SENTINEL', within: 'within-SENTINEL' };
  both([dm(11), { ...intent, ...scope, name: 'chat_react', args: { ...reply, emoji, text: 'argument-SENTINEL' } },
    { ...result, ...scope, output: `Reacted to zulip:11 with ${normalized}.` }], [valid ? 2000 : -2], 1, state => {
    expect(JSON.parse(state).open.calls.length).toBe(Number(valid));
    for (const secret of ['hello', 'zulip:11', 'zulip:7', 'SENTINEL', ...(typeof emoji === 'string' ? [normalized] : [])])
      expect(state).not.toContain(secret);
  });
});

test('10k markerless calls cannot revive an overflowed wait', () => {
  const calls = Array.from({ length: 10_000 }, (_, i) => ({ ...intent, name: 'chat_reply', callId: `r${i}`, args: reply }));
  both([dm(11), ...calls, { ...result, callId: 'r9999', output: delivered }, shown('e0'), quiet], [-3], 10_000, state => {
    const { open, named } = JSON.parse(state);
    expect(open.calls.length).toBe(0);
    expect(open.lines.length).toBe(0);
    expect(named.length).toBe(2000); // independent existing tool-failure matcher
    expect(Buffer.byteLength(JSON.stringify(open))).toBeLessThan(8192);
  });
});

const ambient = (header: string): EventBody => ({ type: 'stimulus', source: `owner:${header.split(' ')[0]!.toLowerCase()}`,
  text: `${header} 11\nAPI-verified owner messages in a channel. Nobody addressed you with a mention: this is talk in a channel you are a member of, shown once it paused.\n{"sender_id":7}` });
for (const header of ['Zulip stream', 'Telegram group', 'Rayboard message']) test(`${header}: ambient talk is not a direct wait`, () => {
  const events = [ambient(header), shown('e0'), quiet].map((body, i) => ({ ...body, gen: 'test', v: 1, id: `e${i}`, ts: new Date(i).toISOString() }));
  expect(waitsOf(events, 0)).toBeNull();
  both([term, ambient(header), shown('e1'), quiet], [-1], 1);
});
test('an ambient boundary still proves visibility but a reply to the batch tail does not answer a DM', () => {
  const pair = [dm(12), ambient('Zulip stream'), shown('e1')];
  both([...pair, { ...intent, name: 'chat_reply', args: reply }, { ...result, output: delivered }, quiet], [-1], 2);
  both([...pair, intent, result, quiet], [4000], 1);
  both([ambient('Zulip mention'), ambient('Zulip private'), shown('e1'), quiet], [-1, -1]);
});
test('a leading ambient boundary excludes later direct arrivals across restore', () => {
  const first = ambient('Zulip stream');
  both([first, term, shown('e0'), quiet], [-2], 0);
  both([first, dm(12), shown('e0'), quiet], [-2], 0);
  both([first, dm(11), shown('e0'), words(''), { ...intent, name: 'chat_reply', args: reply },
    { ...result, output: delivered }], [-2], 0);
});
