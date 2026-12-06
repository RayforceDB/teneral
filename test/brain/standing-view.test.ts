import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { knownAsOf } from '../../brain/frame';
import { readEvents, type EventBody, type JournalEvent } from '../../brain/journal';
import { CHAT_DELIVERED_KIND, chatRoute } from '../../brain/known';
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
    said('inspect', 1440, 'Inspect the porcelain kiln glaze.'), ev('report', 1441, { type: 'assistant', text: 'Surface inspected.', toolCalls: [] }),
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
  check(`${reader}: late ordinary facts need an earlier standing anchor`, () => {
    const f = fixture(db, history());
    try {
      const ids = f.view('inspect', 'report').facts.map(fact => fact.id);
      expect(ids).toContain('celadon');
      expect(ids).not.toContain('bronze');
      expect(ids).not.toContain('cobalt');
    } finally { f.close(); }
  });
  check(`${reader}: a taken-back send counts at the successful receipt, not at intent`, () => {
    const ask = note('shelf', 0, 'memory.intention.v1', { origin: 'ask', to: 'Pia (fixture:83)', text: 'Which shelf?' });
    const start = said('load', 9, 'Pack the kiln.');
    const hidden = said('letter', 10, 'Ask about the shelf.');
    const send = ev('dispatch', 11, { type: 'tool.intent', callId: 'packet', name: 'chat_send', args: { service: 'fixture', user: '83', content: 'Which shelf? (Ishelf)' } });
    const proof = ev('proof', 12, { type: 'tool.result', callId: 'packet', ok: true, output: 'Message sent as fixture:691.' });
    const back = note('undo', 13, 'memory.back.v1', { to: hidden.id });
    const f = fixture(db, [ask, start, hidden, send, proof, back]);
    try {
      for (const [end, delivered] of [[send, false], [proof, true], [back, true]] as const) {
        const i = f.view(start.id, end.id).intentions.find(i => i.id === ask.id);
        expect(i).toMatchObject({ put: delivered, puts: Number(delivered) });
        expect(i?.putAt).toBe(delivered ? proof.ts : undefined);
      }
    } finally { f.close(); }
  });
  check(`${reader}: structured delivery survives takeback at proof time for only the delivered mark`, () => {
    const ask = (id: string, minute: number) => note(id, minute, 'memory.intention.v1',
      { origin: 'ask', to: 'Mira (fixture:47)', text: `Which ${id}?` });
    const glaze = ask('glaze', 1), clay = ask('clay', 2);
    const hidden = said('letter', 3, 'Ask Mira.'), start = said('load', 4, 'Prepare the trays.');
    const intent = ev('dispatch', 5, { type: 'tool.intent', name: 'chat_send', callId: 'packet',
      args: { service: 'fixture', user: 47, content: 'Iglaze and Iclay?' } });
    const proof = note('signed', 6, CHAT_DELIVERED_KIND, { callId: 'packet', intent: intent.id,
      route: chatRoute('fixture', { user: '47' }), marks: ['Iglaze'] });
    // Outside the deduplication window, a legacy-compatible result still cannot credit either mark.
    const result = ev('complete', 1446, { type: 'tool.result', callId: 'packet', ok: true, output: 'Message sent as fixture:92.' });
    const back = note('undo', 1447, 'memory.back.v1', { to: hidden.id });
    const f = fixture(db, [said('apron', 0, 'Hang the apron.'), glaze, clay, hidden, start, intent, proof, result, back,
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
  check(`${reader}: project options require a standing naming recorded by the cutoff`, async () => {
    const events = history();
    const project = (id: string, minute: number) => note(id, minute, 'memory.entity.v1', { episode: 'apron', kind: 'project', name: `Porcelain kiln ${id}` });
    events.splice(4, 0, project('amber', 4), project('azure', 5), note('withdraw', 6, 'memory.withdraw.v1', { ids: ['azure'] }));
    // Same earlier standing anchor as the late celadon fact, but a naming is not retroactive.
    events.push(project('ochre', 2884));
    const f = fixture(db, events);
    const calls: string[] = [];
    try {
      const result = await sleep({ journal: f.journal, asked: f.past, gen: 'kiln', specs: [], system: () => 'Kiln log', budgetChars: 80_000,
        provider: async messages => {
          calls.push(messages.map(m => m.content).join('\n'));
          return { text: calls.length === 1 ? 'Title: Inspection\nOutcome: done\nI inspected the cooling porcelain and recorded its even surface before I put the kiln tools away.\n\nFacts:\n- [seen] Porcelain kiln glaze ivory\n\nAbout:\n- [project] Porcelain kiln amber azure ochre' : '1: new\n2: new', toolCalls: [] };
        } });
      expect(result).toBe('remembered');
      expect(calls).toHaveLength(2);
      expect(calls[1]).toContain('Porcelain kiln glaze celadon');
      expect(calls[1]).toContain('2. [project] Porcelain kiln amber azure ochre');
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
      expect(calls[index]).not.toContain('Porcelain kiln glaze cobalt');
    } finally { f.close(); }
  });
}
