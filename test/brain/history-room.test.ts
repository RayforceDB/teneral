import { expect, test } from 'bun:test';
import { ActiveRequestTooLarge, assembleLive, frameOf, narrow } from "../../brain/memory";
import { decideBudget, shares } from '../../body/adaptive-budget';
import { GAP_MS } from '../../brain/episodes';
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTurn, type TurnDeps } from "../../brain/loop";
import type { ChatMessage } from "../../brain/provider";
import { frameFrom, turnOwed } from "../../brain/frame";
import { journalPast } from "../../brain/past";
import { appendEvent, readEvents } from "../../brain/journal";
import type { EventBody, JournalEvent } from '../../brain/journal';
import { sizeOf, type Sizes } from '../../brain/logbook';
import { EPISODE_KIND } from '../../brain/remembered';
import { SHOWN_KIND } from "../../brain/shown";

const prior = 'Use the amber label.';
const correction = 'Correction: use the violet label instead.';
const latest = 'Cached label: amber.\n' + 'sample row\n'.repeat(800) + 'End of cached report.';
const active = 'Check the cached label. Do not change any labels.';
const sibling = 'Other lookup: ' + 's'.repeat(2500);
const calls = ['report', 'other'].map(id => ({ id, name: 'lookup', args: {} }));
const wire = calls.map(({ id, name }) => ({ id, type: 'function' as const, function: { name, arguments: '{}' } }));
const system = 'Prepare a label from the current decision.';
const specs = [{ name: 'lookup', description: 'Read cached report.', parameters: { type: 'object', properties: {} } }];
const schemaChars = JSON.stringify(specs).length;
const windowTokens = 80_000;
const { budgetChars } = decideBudget([], windowTokens);

function history(output: string, samples: number) {
  const events: JournalEvent[] = [];
  const notes: EventBody[] = [];
  let time = Date.UTC(2026, 0, 1);
  function add(body: EventBody) {
    const event: JournalEvent = { ...body, v: 1, gen: 'fixture', id: `e${events.length}`, ts: new Date(++time).toISOString() };
    events.push(event);
    return event;
  }
  for (const text of [prior, correction, ...Array.from({ length: samples }, (_, i) => `Sample ${i}: ` + 'x'.repeat(14_000))]) {
    time += GAP_MS + 1;
    const first = add({ type: 'stimulus', source: 'terminal', text });
    const last = add({ type: 'assistant', text: 'Noted.', toolCalls: [] });
    notes.push({ type: 'note', kind: EPISODE_KIND, data: { from: first.id, to: last.id, start: first.ts, end: last.ts,
      title: 'Notebook update', text: 'Recorded an entry.', outcome: 'done' } });
  }
  time += GAP_MS + 1;
  add({ type: 'stimulus', source: 'terminal', text: active });
  add({ type: 'assistant', text: '', toolCalls: calls });
  add({ type: 'tool.result', callId: 'report', ok: true, output });
  add({ type: 'tool.result', callId: 'other', ok: true, output: sibling });
  for (const note of notes) add(note);
  return events;
}

async function request(overrides: Sizes = {}, output = latest, samples = 10, impossible = false) {
  const root = mkdtempSync(join(tmpdir(), "history-room-"));
  const journal = join(root, "journal.jsonl");
  const messages: ChatMessage[] = [];
  try {
    writeFileSync(journal, history(output, samples).map(e => JSON.stringify(e)).join("\n") + "\n");
    await runTurn({ journal, gen: "fixture", system: () => system, budgetChars, ...shares(budgetChars, overrides.tailChars, overrides.logbookChars),
      tools: specs.map(spec => ({ spec, async run() { throw new Error("unexpected tool execution"); } })),
      ctx: { workspace: root, journal, gen: "fixture", mutationCommit: null, id: "fixture", inbox: root, peers: root, soul: root },
      provider: async (assembled, tools) => {
        expect(tools).toEqual(specs);
        messages.push(...assembled);
        return { text: "Done.", toolCalls: [] };
      },
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
  expect(messages[0]).toEqual({ role: 'system', content: system });
  expect(messages).toContainEqual({ role: 'user', content: active });
  if (impossible) {
    expect(messages.at(-1)?.content).toContain('too large to show');
    expect(messages.some(m => m.tool_calls || m.role === 'tool')).toBe(false);
  } else {
    expect(messages.at(-3)?.tool_calls).toEqual(wire);
    expect(messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'other', content: sibling });
    expect(messages.at(-2)).toEqual({ role: 'tool', tool_call_id: 'report', content: output });
  }
  // Cold chooser uses four characters/token and holds back a quarter of the window.
  const reserve = (windowTokens / 4) * 4; // 20,000 tokens at the cold estimate
  expect(schemaChars + messages.reduce((sum, m) => sum + sizeOf(m), 0) + reserve).toBeLessThanOrEqual(windowTokens * 4);
  return messages.filter(m => m.role === 'user').map(m => m.content);
}

test('default request retains the owner correction when the full exchange fits', async () => {
  expect((await request()).includes(correction)).toBe(true);
});

test('explicit roomy tail fits both decisions with the complete cached report', async () => {
  const shown = await request({ tailChars: 200_000, logbookChars: 50_000 });
  expect(shown).toContain(prior);
  expect(shown).toContain(correction);
});

test('explicit legacy caps may still fold the correction', async () => {
  expect(await request({ tailChars: 100_000, logbookChars: 50_000 })).not.toContain(correction);
});

const callChars = sizeOf({ role: 'assistant', content: null, tool_calls: wire });
const forOutputAndInstructions = budgetChars - schemaChars - system.length - callChars - sibling.length;

test('under pressure a feasible group survives with the real instruction and sibling', async () => {
  // Leave room for the active instruction and the logbook prefix but not the old raw history.
  const shown = await request({}, 'r'.repeat(forOutputAndInstructions - 8000), 30);
  expect(shown).not.toContain(correction);
});

test('one character for the instruction is not enough: omit the entire group, not the instruction', async () => {
  await request({}, 'r'.repeat(forOutputAndInstructions - 1), 30, true);
});

test('exact boundary counts the required prefix and both results', () => {
  const prefix = 'Do not publish the report.';
  const output = 'a'.repeat(5000);
  const frame = frameOf(history(output, 0));
  frame.head.knowing = prefix;
  const minimum = system.length + prefix.length + active.length + callChars + output.length + sibling.length;
  const assembleAt = (room: number) => assembleLive(frame, system, room, undefined, { resultsChars: 1 });
  const exact = assembleAt(minimum);
  expect(exact.map(m => m.content)).toEqual([system, prefix, active, null, output, sibling]);
  expect(exact[3]!.tool_calls).toEqual(wire);
  expect(exact.reduce((sum, m) => sum + sizeOf(m), 0)).toBe(minimum);
  const short = assembleAt(minimum - 1);
  expect(short.slice(0, 3)).toEqual(exact.slice(0, 3));
  expect(short.map(m => m.role)).toEqual(['system', 'user', 'user', 'user']);
  expect(short[3]!.content).toContain('too large to show');
  expect(short.reduce((sum, m) => sum + sizeOf(m), 0)).toBeLessThan(minimum);
});

test('aging does not shorten an early sibling of a feasible pending call at the default results horizon', () => {
  const output = 'a'.repeat(2300) + 'middle' + 'b'.repeat(2300);
  const events = history(output, 0);
  const other = events.find(e => e.type === 'tool.result' && e.callId === 'other');
  if (other?.type !== 'tool.result') throw new Error('fixture missing sibling');
  other.output = 'c'.repeat(50_000);
  const messages = assembleLive(frameOf(events), system, 120_000);
  expect(messages.at(-3)?.tool_calls).toEqual(wire);
  expect(messages.slice(-2).map(m => m.content)).toEqual([output, other.output]);
  expect(messages).toContainEqual({ role: 'user', content: active });
  expect(messages.reduce((sum, m) => sum + sizeOf(m), 0)).toBeLessThanOrEqual(120_000);
});

test('a tool result that survives ordinary fitting cannot justify clipping the middle constraint', () => {
  const events = history('r'.repeat(2200), 0);
  const instruction = events.find(e => e.type === 'stimulus' && e.text === active);
  if (instruction?.type !== 'stimulus') throw new Error('fixture missing active request');
  const text = 'a'.repeat(900) + active + 'b'.repeat(900);
  instruction.text = text;
  const room = system.length + callChars + 2200 + sibling.length + 1000;
  const messages = assembleLive(frameOf(events), system, room);
  expect(messages).toContainEqual({ role: 'user', content: text });
  expect(messages.at(-1)?.content).toContain('too large to show');
  expect(messages.some(m => m.role === 'tool' || m.tool_calls !== undefined)).toBe(false);
  expect(messages.reduce((sum, m) => sum + sizeOf(m), 0)).toBeLessThanOrEqual(room);
});

const rejection: EventBody = { type: 'mutation.rejected', commit: 'abc', gate: 'checks', output: 'fixture rejection' };
const owner = (text: string): EventBody => ({ type: 'stimulus', source: 'terminal', text });
async function lookupThenRead(bodies: EventBody[], outputs: string[], budgetChars: number, during?: EventBody, expectStop = false) {
  const dir = mkdtempSync(join(tmpdir(), 'lookup-turn-'));
  try {
    const journal = join(dir, 'journal');
    const { appendEvent } = await import('../../brain/journal');
    for (const body of bodies) appendEvent(journal, 'g', body);
    const requests: ChatMessage[][] = [];
    await runTurn({ journal, gen: 'g', system: () => system, budgetChars,
      ctx: { workspace: dir, journal, mutationCommit: null } as Parameters<typeof runTurn>[0]['ctx'],
      tools: [{ spec: specs[0]!, run: async (_args, _ctx, _signal, call) => {
        const i = Number(call!.id);
        if (during && i === outputs.length - 1) appendEvent(journal, 'g', during);
        return outputs[i]!;
      } }], provider: async messages => {
        requests.push(messages);
        return requests.length === 1 ? { text: '', toolCalls: outputs.map((_, i) => ({ id: String(i), name: 'lookup', args: {} })) } : { text: 'finished', toolCalls: [] };
      } });
    if (expectStop) {
      expect(requests).toHaveLength(1);
      expect(readEvents(journal).at(-1)).toMatchObject({ type: "assistant", text: expect.stringContaining("[context]"), toolCalls: [] });
      expect(turnOwed(undefined, journal)).toBe(false);
      return [];
    }
    expect(requests.length).toBe(2);
    return requests[1]!;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a rejection while siblings are pending leaves the whole exchange before the provider', async () => {
  const outputs = ['x'.repeat(10_000), 'y'.repeat(50_000)];
  const messages = await lookupThenRead([owner(active)], outputs, 100_000, rejection);
  expect(messages.at(-1)?.content).toContain('fixture rejection');
  expect(messages.filter(m => m.role === 'tool').map(m => m.content === outputs[Number(m.tool_call_id)])).toEqual([true, true]);
});

test('a continuation between lookups does not release the original instruction under pressure', async () => {
  const messages = await lookupThenRead([owner('READ ONLY'), { type: 'assistant', text: '', toolCalls: calls.slice(0, 1) },
    { type: 'tool.result', callId: 'report', ok: true, output: 'x'.repeat(12_000) }, owner('check the second record')], ['second result'], 5000);
  expect(messages.at(-1)?.content).toBe('second result');
  expect(messages.filter(m => m.role === 'user').map(m => m.content).join('\n')).toContain('READ ONLY');
  expect(messages.some(m => m.content?.includes('check the second record'))).toBe(true);
});

test('a rejection after a completed owner task starts its own request group', async () => {
  const messages = await lookupThenRead([owner('old'.repeat(3000)), { type: 'assistant', text: 'finished', toolCalls: [] }, rejection], ['new result'], 5000);
  expect(messages.at(-1)?.content).toBe('new result');
  expect(messages.some(m => m.content?.includes('fixture rejection'))).toBe(true);
});

for (const indexed of [false, true]) test(`unfittable protected request settles once; later input runs (Past=${indexed})`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'local-context-'));
  const journal = join(root, 'journal.jsonl');
  try {
    const events = history(latest, 0);
    const instruction = events.find(e => e.type === 'stimulus' && e.text === active);
    if (instruction?.type !== 'stimulus') throw new Error('missing fixture input');
    instruction.text = active.repeat(100);
    expect(instruction.text.length).toBeGreaterThan(2000); // The input alone exhausts the request.
    writeFileSync(journal, events.map(e => JSON.stringify(e)).join('\n') + '\n');
    // Exercise the store frame and owed-turn branches with journal-backed synthetic answers.
    const past = indexed ? { ...journalPast(journal), by: 'store' as const } : undefined;
    const visible: string[] = [];
    const sends: ChatMessage[][] = [];
    let executions = 0;
    const deps: TurnDeps = { journal, gen: 'fixture', system: () => system, budgetChars: 2000,
      tools: specs.map(spec => ({ spec, async run() { executions++; return 'unexpected'; } })),
      ctx: { workspace: root, journal, gen: 'fixture', mutationCommit: null, id: 'fixture', inbox: root, peers: root, soul: root, past },
      provider: async messages => { sends.push(messages); return { text: 'Ready.', toolCalls: [] }; },
      onText: text => visible.push(text),
    };
    expect(turnOwed(past, journal)).toBe(true);
    // A bug at request construction, even with the same wording, still escapes to body/main.
    const bug = new TypeError('Not enough room for the active request and tool exchange gap');
    await expect(runTurn({ ...deps, tools: [{ get spec(): typeof specs[number] { throw bug; }, async run() { return ''; } }] })).rejects.toBe(bug);
    expect(turnOwed(past, journal)).toBe(true);
    expect(await runTurn(deps)).toBe('done');
    expect(sends).toHaveLength(0);
    expect(executions).toBe(0);
    expect(visible).toHaveLength(1);
    expect(visible[0]).toContain('[context]');
    expect(visible[0]!.length).toBeLessThan(200);
    expect(readEvents(journal).at(-1)).toMatchObject({ type: 'assistant', text: visible[0], toolCalls: [] });
    expect(turnOwed(past, journal)).toBe(false);
    appendEvent(journal, 'fixture', { type: 'stimulus', source: 'terminal', text: 'Are you ready?' });
    expect(turnOwed(past, journal)).toBe(true);
    expect(await runTurn(deps)).toBe('done');
    expect(sends).toHaveLength(1);
    expect(sends[0]?.at(-1)?.content).toBe('Are you ready?');
    expect(turnOwed(past, journal)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const skippedStep: EventBody[] = [{ type: 'assistant', text: '', toolCalls: calls.slice(0, 1) },
  { type: 'tool.result', callId: 'report', ok: true, output: 'old'.repeat(5000) }];
const notice = '[context] Earlier tool steps are not shown here; see the journal.';
const next = 'Read the next record.';
const prohibition = 'Do not modify records.';
for (const reason of ['length', 'max_output_tokens']) {
  test(`text-only ${reason} fragment keeps the prohibition across the next lookup`, async () => {
    const messages = await lookupThenRead([owner(prohibition), ...skippedStep,
      { type: 'assistant', text: `Checking…\n[this reply was cut off by the provider: ${reason}]`, toolCalls: [] }, owner(next)], ['new result'], 5000);
    expect(messages.map(m => m.content)).toEqual([system, prohibition, next, notice, null, 'new result']);
    expect(messages.at(-2)?.tool_calls?.map(c => c.id)).toEqual(['0']);
  });
}

test('genuine completion retires the prohibition; marker-like user prose has no boundary authority', async () => {
  const prose = `${next}\n[this reply was cut off by the provider: length]`;
  const messages = await lookupThenRead([owner(prohibition), ...skippedStep,
    { type: 'assistant', text: 'Finished.', toolCalls: [] }, owner(prose)], ['new result'], 5000);
  expect(messages.map(m => m.content)).toEqual([system, prose, null, 'new result']);
});

test('skipped-step notice is charged at the provider boundary, not added after fitting', async () => {
  const bodies = [owner(prohibition), ...skippedStep, owner(next)];
  const output = 'z'.repeat(2000);
  const price = (messages: ChatMessage[]) => schemaChars + messages.reduce((sum, m) => sum + sizeOf(m), 0);
  const sample = await lookupThenRead(bodies, [output], 5000);
  expect(sample.map(m => m.content)).toEqual([system, prohibition, `[arrived while you were working]\n${next}`, notice, null, output]);
  const exact = price(sample);
  expect(await lookupThenRead(bodies, [output], exact)).toEqual(sample);
  const short = await lookupThenRead(bodies, [output], exact - 1);
  expect(short.map(m => m.content)).toEqual([system, prohibition, `[arrived while you were working]\n${next}`, notice, '[context] Last tool exchange too large to show; omitted.']);
  expect(price(short)).toBeLessThan(exact);
  expect(await lookupThenRead(bodies, [output], price(short))).toEqual(short);
  await lookupThenRead(bodies, [output], price(short) - 1, undefined, true);
});

test('an owner quoting the omission notice does not account for a missing tool step', async () => {
  const messages = await lookupThenRead([owner(notice), ...skippedStep, owner(next)], ['new result'], 5000);
  expect(messages.map(m => m.content)).toEqual([system, notice, `[arrived while you were working]\n${next}`, notice, null, 'new result']);
});

for (const late of [false, true]) test(`second text cutoff retires only seen instructions (late=${late})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'continued-lookup-'));
  const journal = join(dir, 'journal');
  try {
    appendEvent(journal, 'g', owner('old instruction '.repeat(100)));
    const requests: ChatMessage[][] = [];
    const deps: TurnDeps = { journal, gen: 'g', system: () => system, budgetChars: 5000,
      ctx: { workspace: dir, journal, gen: 'g', mutationCommit: null, id: 'fixture', inbox: dir, peers: dir, soul: dir },
      tools: [{ spec: specs[0]!, run: async () => 'new result' }],
      provider: async messages => {
        requests.push(messages);
        if (requests.length <= 2) {
          if (requests.length === 2) {
            const events = readEvents(journal);
            expect(events.at(-1)).toMatchObject({ type: "note", kind: SHOWN_KIND, data: { continued: true, through: events.at(-2)!.id } });
            expect(turnOwed(undefined, journal)).toBe(true); // first fragment still needs this request
          }
          if (late && requests.length === 2) appendEvent(journal, 'g', owner(next));
          return { text: 'Checking…\n[this reply was cut off by the provider: length]', toolCalls: [], cutOff: true };
        }
        return requests.length === 3 ? { text: '', toolCalls: calls.slice(0, 1) } : { text: 'Finished.', toolCalls: [] };
      },
    };
    await runTurn(deps);
    if (!late) {
      expect(requests).toHaveLength(2);
      expect(turnOwed(undefined, journal)).toBe(false);
      appendEvent(journal, 'g', owner(next));
      await runTurn(deps);
    }
    expect(requests).toHaveLength(4);
    expect(requests[3]).toContainEqual({ role: 'user', content: late ? `[arrived while you were working]\n${next}` : next });
    expect(requests[3]?.at(-2)?.tool_calls).toEqual(wire.slice(0, 1));
    expect(requests[3]?.at(-1)).toEqual({ role: 'tool', content: 'new result', tool_call_id: 'report' });
    expect(turnOwed(undefined, journal)).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const oversized of [false, true]) test(`narrow live frame protects active input (oversized=${oversized})`, () => {
  const root = mkdtempSync(join(tmpdir(), 'active-frame-'));
  try {
    const journal = join(root, 'journal');
    const events = history(latest, 10);
    // Keep the remembered prefix and its notes, but start a fresh task.
    writeFileSync(journal, events.map(e => JSON.stringify(e)).join('\n') + '\n');
    appendEvent(journal, 'g', { type: 'assistant', text: 'Finished.', toolCalls: [] });
    appendEvent(journal, 'g', owner(oversized ? 'constraint '.repeat(2000) : prohibition));
    if (!oversized) {
      for (const [id, output] of [['old', 'a'.repeat(16000)], ['middle', 'middle result'], ['latest', 'last result']] as const) {
        if (id === 'latest') appendEvent(journal, 'g', owner(next));
        appendEvent(journal, 'g', { type: 'assistant', text: '', toolCalls: [{ id, name: 'lookup', args: {} }] });
        appendEvent(journal, 'g', { type: 'tool.result', callId: id, ok: true, output });
      }
    }
    const room = 5000;
    const frame = frameFrom(journalPast(journal), room);
    expect(frame.first).toBeGreaterThan(0);
    const render = () => assembleLive(frame, system, room + system.length);
    if (oversized) {
      expect(render).toThrow(ActiveRequestTooLarge);
      appendEvent(journal, 'g', { type: 'assistant', text: '', toolCalls: [{ id: 'tiny', name: 'lookup', args: {} }] });
      appendEvent(journal, 'g', { type: 'tool.result', callId: 'tiny', ok: true, output: 'done' });
      expect(() => assembleLive(frameFrom(journalPast(journal), room), system, room + system.length)).toThrow(ActiveRequestTooLarge);
    } else {
      const messages = render();
      expect(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id)).toEqual(['middle', 'latest']);
      expect(messages.map(m => m.content)).toContain(prohibition);
      expect(messages.map(m => m.content)).toContain(notice);
      expect(messages.some(m => m.content?.includes(next))).toBe(true);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const report = 'Write the report.';
const fragment = 'Draft: amber.\n[this reply was cut off by the provider: length]';
const directive = "[context] Your previous reply was cut off by the provider's output limit. Continue exactly where it stopped; do not repeat the fragment or call tools from an unfinished call.";
const lookup = { id: 'a', name: 'lookup', args: {} };
const continuationTail = (text: string): ChatMessage[] => [
  { role: 'user', content: report },
  { role: 'user', content: '[context] Last tool exchange too large to show; omitted.' },
  { role: 'assistant', content: text },
  { role: 'user', content: directive },
];

test('narrow and frameFrom omit the exchange, not the continuation', () => {
  const root = mkdtempSync(join(tmpdir(), 'continuation-frame-'));
  const journal = join(root, 'journal');
  try {
    writeFileSync(journal, history(latest, 10).map(e => JSON.stringify(e)).join('\n') + '\n');
    appendEvent(journal, 'g', { type: 'assistant', text: 'Finished.', toolCalls: [] });
    appendEvent(journal, 'g', owner(report));
    appendEvent(journal, 'g', { type: 'assistant', text: '', toolCalls: [lookup] });
    appendEvent(journal, 'g', { type: 'tool.result', callId: 'a', ok: true, output: 'y'.repeat(2000) });
    appendEvent(journal, 'g', { type: 'assistant', text: fragment, toolCalls: [] });
    const view = { logbookChars: 0 }; // reserve the small budget for the active turn
    for (const frame of [narrow(frameOf(readEvents(journal)), 500, view), frameFrom(journalPast(journal), 500, view)]) {
      expect(frame.first).toBeGreaterThan(0);
      expect(assembleLive(frame, '', 500, undefined, view).slice(-4)).toEqual(continuationTail(fragment));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const oversized of [false, true]) test(`live continuation after oversized lookup (oversized draft=${oversized})`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'continuation-turn-'));
  const journal = join(root, 'journal');
  try {
    appendEvent(journal, 'g', owner(report));
    const sends: ChatMessage[][] = [];
    await runTurn({ journal, gen: 'g', system: () => '', budgetChars: 500,
      ctx: { workspace: root, journal, gen: 'g', mutationCommit: null, id: 'fixture', inbox: root, peers: root, soul: root },
      tools: [{ spec: specs[0]!, run: async () => 'y'.repeat(2000) }],
      provider: async messages => {
        sends.push(messages);
        if (sends.length === 1) return { text: '', toolCalls: [lookup] };
        return { text: (oversized ? 'z'.repeat(500) : '') + fragment, toolCalls: [], cutOff: true };
      },
    });
    if (oversized) {
      expect(sends).toHaveLength(2);
      expect(readEvents(journal).at(-1)).toMatchObject({ type: 'assistant', text: '[context] The active request does not fit. Please send a shorter request.' });
    } else {
      expect(sends).toHaveLength(3); // no third attempt after the second cutoff
      expect(sends[2]).toEqual([{ role: 'system', content: '' }, ...continuationTail(fragment)]);
      expect(schemaChars + sends[2]!.reduce((sum, m) => sum + sizeOf(m), 0)).toBeLessThanOrEqual(500);
    }
    expect(turnOwed(undefined, journal)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
