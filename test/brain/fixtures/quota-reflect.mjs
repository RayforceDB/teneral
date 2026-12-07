import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { reflect } from '../../../brain/agenda.ts';
import { appendEvent, readEvents } from '../../../brain/journal.ts';
import { journalPast, openPast } from '../../../brain/past.ts';
import { memoryCommand } from '../../../keeper/memory.ts';

const [journal, phase, library] = process.argv.slice(2);
const dir = dirname(journal);
const add = body => appendEvent(journal, 'g', body);
const decisions = () => readEvents(journal).filter(e => e.kind === 'quota.decision.v1');
const now = Date.now();
// What the body's kinds of worker say of their plans (body/subagents.ts): none where the agent has no such kind.
const quotas = [];
const observe = (status, expires = now + 60_000) => { quotas.push({ who: 'kimi', key: 'k1', status, observed: now - 1000, expires }); };

globalThis.fetch = () => { throw Error('offline fixture'); };
process.env.TENERAL_ORGANS = '';
if (['absent', 'db', 'dbNear', 'cap'].includes(phase)) {
  add({ type: 'stimulus', source: 'clock', text: 'tick' });
  add({ type: 'assistant', text: 'ok', toolCalls: [], usage: { input: 80, cached: 40, output: 20 } });
}
// The choice made at `first` is kept by the key of what was learned: `cap` and `withdraw` learn the same, and `next` something new.
if (['first', 'cap', 'withdraw', 'next'].includes(phase)) observe('exhausted');
if (phase === 'next') quotas[0].key = 'k2';
if (['available', 'unavailable'].includes(phase)) observe(phase);
if (phase === 'stale') observe('exhausted', now);
if (phase === 'withdraw') add({ type: 'note', kind: 'memory.withdraw.v1', data: { ids: [decisions().at(-1).id] } });

const asked = library ? openPast(journal, library, s => { if (s.includes('instead')) throw Error(s); }) : journalPast(journal);
const before = decisions().length;
const pending = ['first', 'next', 'withdraw'].includes(phase);
const cap = phase === 'cap' ? 150 : 250;
let prompt;
try {
  await reflect({
    quotas: () => quotas,
    ownTokensDay: cap, budgetChars: 200_000, journal, gen: 'g', asked, specs: [], system: () => 'synthetic',
    provider: async messages => {
      prompt ??= messages.at(-1).content;
      return { text: pending ? 'Nothing\nQuota choice: offline' : 'Nothing', toolCalls: [] };
    },
  }, readEvents(journal), true);
} finally {
  asked.close();
}
assert.equal(prompt.includes('Add one line: Quota choice:'), pending, phase);
assert.equal(decisions().length, before + Number(pending));
if (['absent', 'unconfigured', 'db', 'dbNear'].includes(phase)) assert(!prompt.includes('Kimi worker quota:'), phase);
if (['available', 'unavailable', 'stale'].includes(phase)) assert(prompt.includes(`Kimi worker quota: ${phase}.`));
if (['available', 'unavailable', 'stale', 'first'].includes(phase)) assert(!prompt.includes('Each of these asks something of you'));
if (phase === 'cap') assert(prompt.includes('Recorded choice: offline.'));
if (['absent', 'db', 'dbNear', 'cap'].includes(phase)) {
  const tokens = ['cap', 'dbNear'].includes(phase) ? 200 : 100;
  const line = `own work in the last 24h: ${tokens} tokens; daily cap: ${cap}`;
  const asks = phase === 'cap' || phase === 'dbNear';
  assert.equal(prompt.toLowerCase().includes(line), asks);
  assert.equal(prompt.includes('Decide which of your own work should wait'), asks);
  const events = readEvents(journal);
  assert.deepEqual(events.findLast(e => e.kind === 'working.counted.v1').data.spend, { tokens, cap });
  assert(memoryCommand(journalPast(journal), '', now, () => 200_000).lines.some(s => s.includes(line)));
}
