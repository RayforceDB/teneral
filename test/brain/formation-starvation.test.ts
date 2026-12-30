import { DECISION_KIND, REFUSAL_KIND } from "../../brain/formation";
import { REFLECT_EVERY } from "../../brain/agenda";
import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projections, storePast } from '../../brain/past';
import { appendEvent } from '../../brain/journal';
import { library, ray } from './rayforce';
import { openStore } from '../../brain/store';
import { GAP_MS } from '../../brain/episodes';
import { readEvents, type EventBody, type JournalEvent } from '../../brain/journal';
import { ProviderError, type Provider } from '../../brain/provider';
import { EPISODE_KIND, remembered } from '../../brain/remembered';
import { MERGE_COUNT, sleep } from '../../brain/sleep';
import { journalPast } from '../../brain/past';

const valid = { text: 'Title: Sorting cards\nOutcome: done\n\nI sorted the sample cards by colour and checked the result against the list.', toolCalls: [] };
const refusal = () => new ProviderError('fixture input refused', 400, 'content_policy_violation');

function fixture(merge: boolean, store = false) {
  const width = merge ? MERGE_COUNT : 1;
  const events: JournalEvent[] = [];
  let time = Date.UTC(2026, 0, 1);
  function add(body: EventBody, gap = 1) {
    time += gap;
    const event = { v: 1, gen: 'seed', ts: new Date(time).toISOString(), id: `e${events.length}`, ...body };
    events.push(event);
    return event;
  }
  const spans = Array.from({ length: 2 * width }, (_, i) => {
    const first = add({ type: 'stimulus', source: 'terminal', text: `Sort sample ${i}.` }, GAP_MS + 1);
    const last = add({ type: 'assistant', text: 'The cards are in order.', toolCalls: [] });
    return { from: first.id, to: last.id, start: first.ts, end: last.ts };
  });
  if (merge) for (const [i, span] of spans.entries()) {
    add({ type: 'note', kind: EPISODE_KIND, data: { ...span, title: `Sort ${i}`, outcome: 'done', text: valid.text.repeat(3) } });
  }
  add({ type: 'stimulus', source: 'terminal', text: 'Next task.' }, GAP_MS + 1);
  const journal = join(mkdtempSync(join(tmpdir(), 'formation-')), 'journal.jsonl');
  writeFileSync(journal, events.map(e => JSON.stringify(e) + '\n').join(''));
  // What the body's kinds of worker say of their plans: none, until a test says one learned something.
  const quotas: { who: string; key: string; status: string; observed: number; expires: number }[] = [];
  // Each call gets fresh deps and sleep's journal reader reopens the same file.
  const run = async (gen: string, provider: Provider, signal?: AbortSignal, model = "first", budgetChars = 200_000) => {const asked=store?storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false):journalPast(journal);try {if(store)expect(asked.by).toBe('store');return await sleep({ quotas: () => quotas, asked, budgetChars, writer:{provider:"fixture",model}, journal, gen, provider, signal, specs: [], system: () => 'SYS', logbookChars: 1500 });} finally {asked.close()} };
  const formed = () => {
    const all = remembered(readEvents(journal));
    return (merge ? all.merges : [...all.memories.values()]).map(({ from, to }) => [from, to]);
  };
  const span = (at: number) => [spans[at]!.from, spans[at + width - 1]!.to];
  return { journal, run, formed, quotas, first: span(0), second: span(width) };
}

for (const kind of ['episode', 'merge'] as const) {
  const merge = kind === 'merge';
  test(`${kind}: a refused oldest span does not starve the following good span after reopen`, async () => {
    const f = fixture(merge);
    const trace: string[][] = [];
    const before = readEvents(f.journal).length;
    for (let pass = 0; pass < 4; pass++) {
      try {
        await f.run(`g${pass}`, async messages => {
          const material = messages.filter(m => m.role === 'user' && /^Sort sample \d+\.$/.test(m.content ?? '')).map(m => m.content!);
          trace.push(material);
          // Episode prompts can include earlier dialogue. Refuse the selected
          // episode, not its history. For merges, refuse material from group one.
          const selected = merge ? material : material.slice(-1);
          if (selected.some(s => Number(s.match(/\d+/)![0]) < (merge ? MERGE_COUNT : 1))) throw refusal();
          return valid;
        });
      } catch (e) {
        if (!(e instanceof ProviderError && e.body === 'content_policy_violation')) throw e;
      }
      if (f.formed().some(([from]) => from === f.second[0])) break;
    }
    expect(trace.length).toBe(3);
    expect(await f.run("new-model", async () => valid, undefined, "second")).toBe(merge ? "merged" : "remembered");
    expect(f.formed()).toContainEqual(f.first);
    expect(trace[0]).toEqual(Array.from({ length: merge ? MERGE_COUNT : 1 }, (_, i) => `Sort sample ${i}.`));
    expect({ requests: trace, appended: readEvents(f.journal).length - before, formed: f.formed() }).toMatchObject({ formed: expect.arrayContaining([f.second]) });
  });

  for (const cause of ['outage', 'abort'] as const) {
    test(`${kind}: ${cause} leaves the same span available on recovery`, async () => {
      const f = fixture(merge);
      const before = readEvents(f.journal);
      const stop = new AbortController();
      const interrupted = f.run('first', async () => {
        if (cause === 'abort') { stop.abort(); throw refusal(); }
        throw new ProviderError('fixture unavailable', 503);
      }, stop.signal);
      if (cause === 'abort') expect(await interrupted).toBe('woken');
      else await expect(interrupted).rejects.toThrow('fixture unavailable');
      expect(readEvents(f.journal)).toEqual(before);
      expect(await f.run('reopened', async () => valid)).toBe(merge ? 'merged' : 'remembered');
      expect(f.formed()).toEqual([f.first]);
    });
  }
}

for(const store of [false,true]) test.skipIf(store && !library)(`reopened ${store?'database':'journal'} forgets refusals in a taken-back conversation`, async()=>{
 const f=fixture(false,store); const boundary=appendEvent(f.journal,'g',{type:'stimulus',source:'terminal',text:'Temporary exchange.'});
 for(let i=0;i<2;i++) await expect(f.run('g',async()=>{throw refusal()})).rejects.toThrow('fixture input refused');
 appendEvent(f.journal,'g',{type:'note',kind:'memory.back.v1',data:{to:boundary.id}});
 expect(await f.run('reopened',async()=>valid)).toBe('remembered');expect(f.formed()).toEqual([f.first]);
}, 30000);
for (const store of [false, true]) test.skipIf(store && !library)(`reopened ${store ? 'database' : 'journal'} keeps refusals outside a takeback`, async () => {
  const f = fixture(false, store);
  const reject = () => expect(f.run('g', async () => { throw refusal(); })).rejects.toThrow('fixture input refused');
  await reject();
  const boundary = appendEvent(f.journal, 'g', {type:'stimulus', source:'terminal', text:'Temporary exchange.'});
  await reject();
  appendEvent(f.journal, 'g', {type:'note', kind:'memory.back.v1', data:{to:boundary.id}});
  await reject();
  expect(await f.run('reopened', async () => valid)).toBe('remembered');
  expect(f.formed()).toEqual([f.second]);
  expect(readEvents(f.journal).filter(e => e.type === 'note' && e.kind === 'memory.formation-refused.v1')).toHaveLength(3);
}, 30000);

for (const store of [false, true]) for (const merge of [false, true]) {
  test.skipIf(store && !library)(`look reviews only current ${merge ? 'merge' : 'episode'} skips (${store ? 'store' : 'journal'})`, async () => {
    const f = fixture(merge, store);
    const note = (kind: string, data: unknown) => appendEvent(f.journal, 'g', { type: 'note', kind, data });
    // It looked at itself today: the look at itself for what was lived (the measure `unlooked`) is not counted here.
    note('agenda.self.v1', { what: 'review', seen: {} });
    const span = { from: f.first[0], to: f.first[1], level: merge ? 2 : 1, provider: 'fixture', model: 'first' };
    for (let i = 0; i < 2; i++) await expect(f.run('g', async () => { throw refusal(); })).rejects.toThrow();
    expect(await f.run('g', async () => valid)).toBe(merge ? 'merged' : 'remembered');
    // Receipts alone don't make a look due. Refresh the ordinary memory cadence with
    // repeated records of a real, already formed episode (no extra waiting span).
    function due() {
      const memory = readEvents(f.journal).find(e => e.type === 'note' && e.kind === EPISODE_KIND)!;
      if (memory.type !== 'note') throw new Error('missing fixture memory');
      for (let i = 0; i < REFLECT_EVERY; i++) note(memory.kind, memory.data);
    }
    const decisions = () => readEvents(f.journal).filter(e => e.type === 'note' && e.kind === DECISION_KIND);
    const answer = 'Nothing\nFormation: leave - No reason to retry.';
    const look = async (count: number | null, text = answer, quotaPending = false) => {
      due();
      let calls = 0;
      expect(await f.run('reopened', async messages => {
        calls++;
        const prompt = messages.filter(m => m.role === 'user').map(m => m.content).join('\n');
        expect(prompt.includes('Add one line: Quota choice:')).toBe(quotaPending);
        if (count === null) expect(prompt).not.toContain('Formation skipped');
        else {
          expect(prompt).toContain(`after ${count} policy refusals`);
          expect(prompt).toContain(`span "${span.from}" to "${span.to}"`);
          expect(JSON.stringify(messages)).not.toMatch(/Sort sample|Sorting cards|The cards are in order/);
        }
        return { text, toolCalls: [] };
      })).toBe('reflected');
      expect(calls).toBe(text.endsWith('x'.repeat(161)) ? 2 : 1);
    };
    // Unrelated writer and already formed span receipts are not evidence.
    for (let i = 0; i < 2; i++) {
      note(REFUSAL_KIND, { ...span, model: 'other' });
      note(REFUSAL_KIND, { ...span, from: f.second[0], to: f.second[1] });
    }
    if (!store && !merge) {
      due();
      const stop = new AbortController();
      expect(await f.run('abort', async () => { stop.abort(); return { text: answer, toolCalls: [] }; }, stop.signal)).toBe('woken');
      await expect(f.run('outage', async () => { throw new Error('test outage'); })).rejects.toThrow('test outage');
      let tightBudget = 0;
      expect(await f.run('cut', async messages => {
        // Fit the ordinary question exactly; the evidence appendix must not fit,
        // regardless of changes to the reflection prompt's wording or length.
        if (tightBudget === 0) {
          const evidenceAt = messages.at(-1)!.content!.indexOf('Formation skipped');
          expect(evidenceAt).toBeGreaterThan(0);
          tightBudget = messages[0]!.content!.length + evidenceAt;
        }
        return { text: answer, cutOff: true, toolCalls: [] };
      })).toBe('reflected');
      due();
      expect(await f.run('tight', async messages => {
        expect(messages.at(-1)?.content).not.toContain('Formation skipped');
        return { text: answer, toolCalls: [] };
      }, undefined, 'first', tightBudget)).toBe('reflected');
      await look(2, 'Nothing\nFormation: leave - ' + 'x'.repeat(161));
    }
    await look(2, 'Nothing');
    expect(decisions()).toHaveLength(0);
    const both = answer + '\nQuota choice: offline';
    const quotaDecisions = () => readEvents(f.journal).filter(e => e.type === 'note' && e.kind === 'quota.decision.v1');
    await look(2, both);
    expect(quotaDecisions()).toHaveLength(0);
    expect(decisions()).toMatchObject([{ data: { ...span, count: 2, decision: 'leave', reason: 'No reason to retry.' } }]);
    await look(null, 'Nothing');
    note(REFUSAL_KIND, span);
    const observed = Date.now();
    f.quotas.push({ who: 'kimi', key: 'learned-1', status: 'exhausted', observed, expires: observed + 60_000 });
    await look(3, both, true);
    expect(quotaDecisions()).toMatchObject([{ data: { key: 'learned-1', choice: 'offline' } }]);
    expect(decisions()).toHaveLength(2);
    expect(decisions().at(-1)).toMatchObject({ data: { ...span, count: 3, decision: 'leave' } });
    note('memory.withdraw.v1', { ids: [decisions().at(-1)!.id] });
    await look(3);
    expect(decisions()).toHaveLength(3);
    // Another writer forms it; the original writer's old receipts do not resurrect it.
    expect(await f.run('other', async () => valid, undefined, 'other-writer')).toBe(merge ? 'merged' : 'remembered');
    await look(null, 'Nothing');
    expect(decisions()).toHaveLength(3);
  }, 30000);
}
