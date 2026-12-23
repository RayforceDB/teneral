import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCommunity } from '../../body/community';
import { TOOLS, type ToolContext } from '../../body/tools';
import { reflect } from '../../brain/agenda';
import { appendEvent, readEvents, type EventBody } from '../../brain/journal';
import { FACT_KIND, INTENTION_KIND, WORK_KIND, known } from '../../brain/known';
import { lessons, LESSON_MERGE_KIND } from '../../brain/lessons';
import { buildMessages } from '../../brain/memory';
import { journalPast } from '../../brain/past';

const rule = 'Count the violet tiles before packing each mosaic.';
const fact = 'The sample greenhouse has six shelves.';
const task = 'Print the labels for the greenhouse trays.';

async function retired(dir: string, merged = false) {
  const journal = join(dir, 'journal.jsonl');
  const ctx: ToolContext = {
    workspace: dir, soul: dir, journal, past: journalPast(journal), gen: 'g1', mutationCommit: null,
    community: openCommunity(null, []), toolNames: ['lesson'], id: 'test', inbox: dir, peers: join(dir, 'peers'),
  };
  const add = (body: EventBody) => appendEvent(journal, ctx.gen, body);
  const tool = TOOLS.find(t => t.spec.name === 'lesson')!;
  function next(gen: string, text: string) {
    add({ type: 'assistant', text: 'Noted.', toolCalls: [] });
    const previous = ctx.gen;
    ctx.gen = gen;
    add({ type: 'generation.promoted', commit: gen, previous });
    add({ type: 'stimulus', source: 'terminal', text });
  }
  try {
    const source = add({ type: 'stimulus', source: 'terminal', text: 'A mosaic tile was missing.' });
    add({ type: 'note', kind: FACT_KIND, data: { text: fact, source: 'owner', episode: source.id } });
    add({ type: 'note', kind: INTENTION_KIND, data: { text: task } });
    await tool.run({ action: 'propose', topic: 'mosaic packing', text: rule }, ctx);
    let lesson = lessons(readEvents(journal))[0]!.mark;
    next('g2', 'Keep the mosaic packing lesson.');
    await tool.run({ action: 'accept', lesson }, ctx);
    next('g3', 'Another mosaic was short a tile.');
    await tool.run({ action: 'again', lesson }, ctx);
    const own = known(readEvents(journal)).intentions.find(i => i.origin === 'own')!;
    expect(own.text).toContain(rule);
    if (merged) {
      for (const n of [1, 2]) {
        await tool.run({ action: 'propose', topic: `crates ${n}`, text: `Check crate ${n}.` }, ctx);
        const other = lessons(readEvents(journal)).find(l => !l.accepted)!;
        next(`accept${n}`, 'Keep the crate check.');
        await tool.run({ action: 'accept', lesson: other.mark }, ctx);
        if (n === 1) {
          next('develop', 'Prepare crate fixtures.');
          await tool.run({ action: 'again', lesson: other.mark }, ctx);
          const developed = known(readEvents(journal)).intentions.find(i => i.text.includes(`(${other.mark})`))!;
          add({ type: 'note', kind: WORK_KIND, data: { intention: developed.id, work: { status: 'queued', next: 'Test crates', attempts: 0 } } });
        }
        add({ type: 'note', kind: LESSON_MERGE_KIND, data: { of: lessons(readEvents(journal)).map(l => l.id), topic: 'packing', text: 'Check contents.' } });
        lesson = lessons(readEvents(journal))[0]!.mark;
      }
    }
    await tool.run({ action: 'retire', lesson, basedOn: 1, why: 'Mosaics now arrive preassembled.' }, ctx);
    next('g4', 'What is still pending?');
    expect(lessons(readEvents(journal))).toHaveLength(0);
    return { journal, gen: ctx.gen, own };
  } finally { ctx.past.close(); }
}

for (const view of ['ordinary reflection', 'formation.skipped reflection', 'fresh prompt'] as const) {
  test(`${view}: retiring a repeated lesson removes its own intention but keeps owner memory`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'retired-reflection-'));
    try {
      const { journal, gen, own } = await retired(dir);
      const events = readEvents(journal);
      const requests: string[] = [];
      if (view === 'fresh prompt') {
        requests.push(buildMessages(events, 'SYS', 200_000).map(m => m.content).join('\n'));
      } else {
        const asked = journalPast(journal);
        try {
          const result = await reflect({
            journal, gen, asked, budgetChars: 200_000, specs: [], system: () => 'SYS',
            provider: async messages => {
              requests.push(messages.map(m => m.content).join('\n'));
              return { text: 'Nothing', toolCalls: [] };
            },
          }, events, true, view === 'ordinary reflection' ? undefined : { skipped: true });
          expect(result).toBe('reflected');
        } finally { asked.close(); }
      }
      expect(requests).toHaveLength(1);
      const prompt = requests[0]!;
      expect(prompt).toContain(fact);
      expect(prompt).toContain(task);
      const stale = prompt.split('\n').filter(line => line.includes(rule) || line.includes(own.mark));
      expect(stale).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('retiring a nested merge drops inherited reminders but preserves developed work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'retired-merge-'));
  try {
    const { journal, own } = await retired(dir, true);
    const events = readEvents(journal);
    expect(known(events).intentions.some(i => i.work?.next === 'Test crates')).toBe(true);
    expect(known(events).intentions.map(i => i.id)).not.toContain(own.id);
    expect(buildMessages(events, 'SYS', 200_000).map(m => m.content).join('\n')).not.toContain(rule);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
