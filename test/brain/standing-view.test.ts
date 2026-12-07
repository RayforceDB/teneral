import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { knownAsOf } from '../../brain/frame';
import { readEvents, type EventBody, type JournalEvent } from '../../brain/journal';
import { QUESTION_DELIVERY_KIND } from '../../brain/known';
import { projections, storePast } from '../../brain/past';
import { journalKnownAsOf, sleep } from '../../brain/sleep';
import { openStore } from '../../brain/store';
import { library, ray } from './rayforce';

const ev = (id: string, minute: number, body: EventBody): JournalEvent => ({ v: 1, gen: 'kiln', id,
  ts: new Date(Date.UTC(2025, 1, 1, 0, minute)).toISOString(), ...body });
const said = (id: string, minute: number, text: string) => ev(id, minute, { type: 'stimulus', source: 'terminal', text });
const note = (id: string, minute: number, kind: string, data: Record<string, unknown>) => ev(id, minute, { type: 'note', kind, data });
const fact = (id: string, minute: number, episode: string) => note(id, minute, 'memory.fact.v1', { episode, source: 'owner', text: `Porcelain kiln glaze ${id}` });
function history() {
  const first = said('apron', 0, 'Hang the kiln apron.');
  const back = note('reset', 2, 'memory.back.v1', { to: 'slip' });
  return [first, said('slip', 1, 'Discarded cobalt recipe'), back,
    note('saved', 3, 'memory.episode.v1', { from: first.id, to: back.id, start: first.ts, end: back.ts, title: 'Apron', text: 'I hung the apron.', outcome: 'done' }),
    fact('ash', 4, 'slip'), said('inspect', 1440, 'Inspect the porcelain kiln glaze.'), ev('report', 1441, { type: 'assistant', text: 'Surface inspected.', toolCalls: [] }),
    said('tomorrow', 2880, 'Future alloy recipe'), fact('celadon', 2881, 'apron'), fact('cobalt', 2882, 'slip'), fact('bronze', 2883, 'tomorrow')];
}
function fixture(db: boolean, events: JournalEvent[]) {
  const dir = mkdtempSync(join(tmpdir(), 'kiln-view-'));
  const journal = join(dir, 'journal.jsonl');
  writeFileSync(journal, events.map(e => JSON.stringify(e) + '\n').join(''));
  const past = db ? storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false) : undefined;
  past?.sync();
  return { journal, past, close: () => { past?.close(); rmSync(dir, { recursive: true, force: true }); },
    view(first: string, last: string) {
      const raw = readEvents(journal);
      if (!past) return journalKnownAsOf(raw, { first, last });
      return knownAsOf(past, { fromSeq: raw.findIndex(e => e.id === first), toSeq: raw.findIndex(e => e.id === last) + 1 });
    } };
}
for (const db of [false, true]) {
  const check = test.skipIf(db && library === null);
  const reader = db ? 'pinned DB' : 'file';
  check(`${reader}: ordinary facts need a standing anchor by the cutoff`, () => {
    const events = history();
    const cutoff = events.findIndex(e => e.id === 'inspect');
    events.splice(cutoff, 0, fact('jade', 4, 'apron'), fact('chalk', 4, 'missing'), fact('brass', 4, 'tomorrow'));
    const f = fixture(db, events);
    try {
      const ids = f.view('inspect', 'report').facts.map(fact => fact.id);
      expect(ids.sort()).toEqual(['celadon', 'jade']);
    } finally { f.close(); }
  });
  check(`${reader}: a fact learned without a stimulus stands from its own note`, () => {
    const learned = (id: string, minute: number) => note(id, minute, 'memory.fact.v1',
      { episode: 'unknown', source: 'seen', text: `Porcelain kiln glaze ${id}` });
    const f = fixture(db, [learned('jade', 0), learned('ash', 1),
      note('withdraw', 2, 'memory.withdraw.v1', { ids: ['ash'] }), fact('chalk', 3, 'missing'),
      said('inspect', 4, 'Inspect the kiln.'), learned('bronze', 5)]);
    try {
      expect(f.view('inspect', 'inspect').facts.map(fact => fact.id)).toEqual(['jade']);
    } finally { f.close(); }
  });
  check(`${reader}: structured delivery survives takeback at proof time for only the delivered mark`, () => {
    const ask = (id: string, minute: number, to: string) => note(id, minute, 'memory.intention.v1',
      { origin: 'ask', to, text: `Which ${id}?` });
    const glaze = ask('aaaaaaaa-glaze', 1, 'Mira (fixture:47)'), clay = ask('bbbbbbbb-clay', 2, 'Ivo (fixture:48)');
    const hidden = said('letter', 3, 'Ask Mira.'), start = said('load', 4, 'Prepare the trays.');
    const intent = ev('dispatch', 5, { type: 'tool.intent', name: 'chat_send', callId: 'packet',
      args: { service: 'fixture', user: '47', content: 'Iaaaaaaaa and Ibbbbbbbb?' } });
    const proof = note('signed', 6, QUESTION_DELIVERY_KIND, { intention: glaze.id, delivery: createHash('sha256').update(intent.id).digest('hex') });
    // Outside the deduplication window, a legacy-compatible result still cannot credit either mark.
    const result = ev('complete', 1446, { type: 'tool.result', callId: 'packet', ok: true, output: 'Message sent as fixture:92.' });
    const back = note('undo', 1447, 'memory.back.v1', { to: hidden.id });
    const f = fixture(db, [said('apron', 0, 'Hang the apron.'), glaze, clay, hidden, fact('ash', 3, hidden.id), start, intent, proof, result, back,
      said('future', 1448, 'Unload the trays.'), fact('ivory', 1449, 'apron'), fact('red', 1450, hidden.id), fact('blue', 1451, 'future')]);
    try {
      for (const end of [intent, proof, result, back]) {
        const view = f.view(start.id, end.id), put = end !== intent;
        const credited = view.intentions.find(i => i.id === glaze.id), other = view.intentions.find(i => i.id === clay.id);
        expect(credited).toMatchObject({ put, puts: Number(put) });
        expect(credited?.putAt).toBe(put ? proof.ts : undefined);
        expect(other).toMatchObject({ put: false, puts: 0 });
        expect(other?.putAt).toBeUndefined();
        expect(view.facts.map(f => f.id)).toEqual(['ivory']);
      }
    } finally { f.close(); }
  });
  check(`${reader}: a withdrawn terminal mention counts only after it happened`, () => {
    const ask = note('cccccccc', 0, 'memory.intention.v1', { origin: 'ask', text: 'Which tray?' });
    const start = said('load', 1, 'Load the kiln.');
    const reply = ev('reply', 2, { type: 'assistant', text: 'Icccccccc: Which tray?', toolCalls: [] });
    const back = note('undo', 3, 'memory.back.v1', { to: start.id });
    const f = fixture(db, [ask, start, reply, back]);
    try {
      for (const end of [start, reply, back]) {
        expect(f.view(start.id, end.id).intentions[0]).toMatchObject({ puts: Number(end !== start) });
      }
    } finally { f.close(); }
  });
  check(`${reader}: project options require a standing naming recorded by the cutoff`, async () => {
    const events = history();
    const project = (id: string, minute: number, episode = 'apron') => note(id, minute, 'memory.entity.v1', { episode, kind: 'project', name: `Porcelain kiln ${id}` });
    events.splice(4, 0, project('amber', 4), project('azure', 5), project('cobalt', 5, 'slip'), note('withdraw', 6, 'memory.withdraw.v1', { ids: ['azure'] }));
    // Same earlier standing anchor as the late celadon fact, but a naming is not retroactive.
    events.push(project('ochre', 2884));
    const f = fixture(db, events);
    const calls: string[] = [];
    try {
      const result = await sleep({ journal: f.journal, asked: f.past, gen: 'kiln', specs: [], system: () => 'Kiln log', budgetChars: 80_000,
        provider: async messages => {
          calls.push(messages.map(m => m.content).join('\n'));
          return { text: calls.length === 1 ? 'Title: Inspection\nOutcome: done\nI inspected the cooling porcelain and recorded its even surface before I put the kiln tools away.\n\nFacts:\n- [seen] Porcelain kiln glaze ivory\n\nAbout:\n- [project] Porcelain kiln amber azure cobalt ochre' : '1: new\n2: new', toolCalls: [] };
        } });
      expect(result).toBe('remembered');
      expect(calls).toHaveLength(2);
      expect(calls[1]).toContain('Porcelain kiln glaze celadon');
      expect(calls[1]).toContain('2. [project] Porcelain kiln amber azure cobalt ochre');
      expect(calls[1]!.split('\n').filter(line => /^ +E\d+:/.test(line))).toEqual(['   E1: [project] Porcelain kiln amber']);
    } finally { f.close(); }
  });
  for (const [index, stage] of ['memory writer', 'identity judge'].entries()) check(`${reader}: ${stage} sees only the standing porcelain history`, async () => {
    const f = fixture(db, history());
    const calls: string[] = [];
    try {
      const result = await sleep({ journal: f.journal, asked: f.past, gen: 'kiln', specs: [], system: () => 'Kiln log', budgetChars: 80_000,
        provider: async messages => {
          calls.push(messages.map(m => m.content).join('\n'));
          return { text: calls.length === 1 ? 'Title: Inspection\nOutcome: done\nI inspected the cooling porcelain and recorded its even surface before I put the kiln tools away.\n\nFacts:\n- [seen] Porcelain kiln glaze ivory' : '1: new', toolCalls: [] };
        } });
      expect(result).toBe('remembered');
      expect(calls).toHaveLength(2);
      expect(calls[0]).toContain('Inspect the porcelain kiln glaze.');
      expect(calls[0]).not.toMatch(/Discarded cobalt recipe|Future alloy recipe/);
      expect(calls[index]).toContain('Porcelain kiln glaze celadon');
      expect(calls[index]).not.toContain('Porcelain kiln glaze bronze');
      expect(calls[index]).not.toMatch(/Porcelain kiln glaze (cobalt|ash)/);
    } finally { f.close(); }
  });
}
