import { expect, test } from 'bun:test';
import { chosenOf, talliedOf } from '../../brain/past';
import { equipmentOf, fromTempOf, MEASURES, freshOf, voiceOf, workedOf, askedOf, changesOf, failuresOf, measure, ownerLines, requestsOf, waitsOf, type Measure, type Source, broughtOf } from '../../brain/measures';
import type { JournalEvent } from '../../brain/journal';
import { known } from '../../brain/known';
import { SELF_KIND, WORKING_KIND } from '../../brain/working';

const at = Date.parse('2026-12-03T12:00:00Z');
let n = 0;
/** An event of the hour before the look, in the order written. */
const ev = (more: object, ago = 3_600_000): JournalEvent => ({ id: `e${n++}`, v: 1, gen: 'g', ts: new Date(at - ago + n * 1000).toISOString(), ...more }) as unknown as JournalEvent;
const call = (name: string, ok: boolean, output: string): JournalEvent[] => { const callId = `c${n}`; return [ev({ type: 'tool.intent', callId, name, args: {} }), ev({ type: 'tool.result', callId, ok, output })]; };
const source = (recent: JournalEvent[], more: Partial<Source> = {}): Source => ({ at, events: (q) => chosenOf(recent, q, false, Infinity), tallied: (q, by) => talliedOf(recent, q, by), worked: workedOf(recent), tools: ['bash', 'subagent', 'lesson', 'script'], lessons: [], called: () => [{ name: 'bash', n: 400 }], notes: () => [], ...more });

/** A thing taken on, as the work tool records it, with its state last written so many hours before the look. */
const taken = (text: string, ago: number, work: object = {}, more: object = {}): JournalEvent => ev({ type: 'note', kind: 'memory.intention.v1', data: { text, work: { status: 'waiting', next: `an answer about: ${text}`, attempts: 0, resumeAt: 0, ...work }, ...more } }, ago * 3_600_000);

test('every measure supplies its evidence and displays it without requiring a prescribed action', () => {
  const ids = (MEASURES as unknown as Measure[]).map((m) => m.id);
  expect(new Set(ids).size).toBe(ids.length);
  // A journal in which each of them has something to say.
  const recent: JournalEvent[] = [
    ...Array.from({ length: 45 }, () => [ev({ type: 'stimulus', source: 'agent:github', text: 'GitHub pull request 1' }), ev({ type: 'assistant', text: '[teneral: no reply]', toolCalls: [], usage: { input: 50_000, output: 1, cached: 10_000 } })]).flat(),
    ...Array.from({ length: 6 }, () => call('bash', true, 'exit 127\nbash: line 1: python3: command not found')).flat(),
    ...Array.from({ length: 4 }, () => [ev({ type: 'mutation.requested', commit: 'a' }), ev({ type: 'mutation.rejected', commit: 'a', gate: 'tests-body', output: 'x' })]).flat(),
    ...Array.from({ length: 60 }, () => ev({ type: 'note', kind: 'budget.sent.v1', data: { input: 80_000, cached: 30_000, windowTokens: 272_000 } })),
    ...Array.from({ length: 4 }, (_, i) => ev({ type: 'tool.intent', callId: `j${i}`, name: 'bash', args: { command: 'jq -c . "$TENERAL_JOURNAL" | tail -3' } })),
    // Brought back unasked, and never opened.
    ...Array.from({ length: 10 }, (_, i) => ev({ type: 'note', kind: 'memory.reminded.v1', data: { ids: [], leads: Array.from({ length: 5 }, (_, k) => ({ to: `s${i}-${k}`, how: 'line' })), text: 'x' } })),
    // Said to people: one in their words, one with its insides in it.
    ev({ type: 'tool.intent', callId: 'v1', name: 'chat_reply', args: { message: 'zulip:1', content: 'Готово, теперь отвечаю сама.' } }),
    ev({ type: 'tool.intent', callId: 'v2', name: 'chat_reply', args: { message: 'zulip:2', content: 'Принято: я на поколении 94e4965, species 425aee6 (#242).' } }),
    ...Array.from({ length: 6 }, (_, i) => [ev({ type: 'stimulus', source: 'terminal', text: 'Where is it?' }), ev({ type: 'note', kind: 'brain.shown.v1', data: { through: `e${n - 1}` } }), ev({ type: 'assistant', text: i < 3 ? '[teneral: no reply]' : 'Here.', toolCalls: [] })]).flat(),
  ];
  recent.push(ev({ type: 'note', kind: 'request.withheld.v1', data: { ids: ['e1'], what: ['room_read'], by: 'rule' } }));
  const lived = Array.from({ length: 6 }, (_, i): JournalEvent => ({ v: 1, id: `lived${i}`, ts: new Date(at - 2 * 86_400_000).toISOString(), gen: 'g', type: 'note', kind: 'memory.episode.v1', data: { from: `a${i}`, to: 'b', start: 's', end: 't', title: 'x', text: 'y', outcome: 'done', takenBack: [{ by: 'asked', what: 'the timer was set though the page was out of reach', check: 'one request to the page', event: `said${i}`, at: new Date(at - 3_600_000).toISOString() }] } }) as JournalEvent);
  const src = source(recent, { hands: () => ({ pieces: 90, again: 24, kinds: 1, top: [{ code: 'gh api graphql', times: 24, turns: 20, days: 5 }] }), ownTools: () => ['report_total'], standings: { initiative: 'of 9 ideas of your own 4 were done and 1 was given up', account: 'you dropped a measure of your own while it was bad: say why', species: 'the species holds 3 commits you have not taken', kits: 'zulip is behind', lain: 'changes of your own the species does not have: body/x.ts, 3 days' }, notes: (kinds) => [...recent, ...lived].filter((e) => e.type === 'note' && kinds.includes(e.kind)), spend: { tokens: 200, cap: 250 }, files: () => ['memory/coworking-v1/january.cjs'], repeats: () => [{ text: 'publication off', was: 'Publication stays off', notes: 71, works: 4, open: 2, since: at - 3 * 86_400_000, first: 'e9' }], open: { at, held: known([taken('Count the birds', 5)]).intentions }, leftovers: () => ({ count: 3, bytes: 8e7, days: 16, kinds: [{ what: 'bun fakehub.ts', times: 3 }] }), room: () => ({ place: '/work', free: 4e9, total: 200e9, temp: '/tmp', entries: 6500 }) });
  for (const m of MEASURES as unknown as Measure[]) {
    expect(m.what.length).toBeGreaterThan(8);
    const value = m.count(src);
    // Each can be counted from this journal, speaks to the agent of it, asks a decision, and has a line for the owner.
    expect([m.id, value === null]).toEqual([m.id, false]);
    // Spend is the owner's own figure: counted and shown to them, with nothing said to the agent.
    if (m.id === 'spend') { expect(m.agent(value, src)).toBe(''); expect(m.owner(value).length > 0).toBe(true); continue; }
    const told = m.agent(value, src);
    expect([m.id, told.length > 40]).toEqual([m.id, true]);
    expect([m.id, m.owner(value).length > 0]).toEqual([m.id, true]);
  }
  // What the agent is told and what the owner is shown are of the same counts.
  const all = measure(src);
  expect(Object.keys(all.counted).sort()).toEqual([...ids].sort());
  expect(ownerLines(all.counted).map((l) => l.id)).toEqual(ids);
  expect(all.text).toContain('python3: command not found');
  expect(all.text.endsWith('.')).toBe(true);
  // A note of an older shape, or of none, shows nothing and breaks nothing.
  expect(ownerLines({ days: 30, total: 12 })).toEqual([]);
  expect(ownerLines(null)).toEqual([]);
});

test('spend is recorded for the owner, and nothing is asked of the agent about it, however near the cap', () => {
  for (const [tokens, cap] of [[123, null], [1, 101], [76, 101], [100, 100], [101, 100], [0, 0]] as const) {
    const all = measure(source([], { spend: { tokens, cap } }));
    const line = `own work in the last 24h: ${tokens} tokens; daily cap: ${cap ?? 'unset'}`;
    expect(ownerLines(all.counted).find(m => m.id === 'spend')?.text).toBe(line);
    expect(all.text).not.toContain('own work in the last 24h');
    expect(all.text).not.toContain('should wait');
  }
});

test('the room left on the disk is told when little is left, as news again each time it has halved, and shown to the owner always', () => {
  const GB = 1024 ** 3;
  const look = (free: number, total: number) => measure(source([], { room: () => ({ place: '/work', free: free * GB, total: total * GB, temp: '/tmp', entries: 6534 }) }));
  const told = look(20, 196);
  expect(told.each.room).toContain('20 GB of 196 GB free (10%) at /work, 6534 entries in /tmp');
  expect(told.each.room).toContain('exists nowhere else');
  // Enough by share, or enough in all: nothing is asked, and the owner still sees the figure.
  for (const [free, total] of [[87, 196], [3, 15], [60, 2000]] as const) {
    const all = look(free, total);
    expect(all.each.room).toBeUndefined();
    expect(ownerLines(all.counted).find((l) => l.id === 'room')?.text).toContain(' free (');
  }
  expect(freshOf(look(19, 196).told, told.told)).not.toContain('room');
  expect(freshOf(look(9.9, 196).told, told.told)).toContain('room');
  // Nothing left at all is a figure like any other, and a body that cannot say is not asked about.
  expect(look(0, 196).each.room).toContain('0.0 GB of 196 GB');
  expect(measure(source([], { room: () => null })).counted.room).toBeUndefined();
  expect(measure(source([])).counted.room).toBeUndefined();
});

test('a measure that cannot be counted is left out, and the others are not lost for it', () => {
  const broken: Measure<number> = { id: 'broken', what: 'something that throws', count: () => { throw new Error('no'); }, agent: () => 'x', owner: () => 'x' };
  const quiet: Measure<number> = { id: 'quiet', what: 'something with nothing to decide', count: () => 3, agent: () => '', owner: (v) => `${v}` };
  const all = measure(source([]), [broken, quiet] as never);
  expect(all).toEqual({ counted: { quiet: 3 }, text: '', told: {}, each: {} });
});

test('a failure that comes again is told by what it said; a command that ran and failed is not one', () => {
  const events = [
    ...Array.from({ length: 5 }, (_, i) => call('bash', true, `exit 127\nbash: line ${i}: python3: command not found`)).flat(),
    ...Array.from({ length: 4 }, (_, i) => call('work', false, `error: no open commitment has the mark I${i}abc1234`)).flat(),
    ...call('bash', true, 'exit 1\n3 tests failed'), ...call('read', false, 'error: no such file'),
    ...call('bash', true, 'exit 0\nfine'),
  ];
  const f = failuresOf(events, at - 86_400_000);
  expect(f).toMatchObject({ calls: 12, failed: 10 });
  expect(f.again.map((a) => [a.tool, a.times])).toEqual([['bash', 5], ['work', 4]]);
  expect(f.again[0]!.said).toBe('bash: line #: python3: command not found');
});

test('mutations, requests and what the owner waited for are counted from the events that say them', () => {
  const events = [
    ev({ type: 'mutation.requested', commit: 'a' }), ev({ type: 'mutation.rejected', commit: 'a', gate: 'approval', output: '' }),
    ev({ type: 'mutation.requested', commit: 'b' }), ev({ type: 'mutation.rejected', commit: 'b', gate: 'smoke', output: '' }),
    ev({ type: 'generation.promoted', commit: 'c' }), ev({ type: 'offer.published', commit: 'd', url: 'https://x' }),
  ];
  // An old journal's refusal for want of the owner's approval was no fault of a check.
  expect(changesOf(events, 0)).toEqual({ asked: 2, installed: 1, back: 0, offered: 1, refused: [{ gate: 'smoke', times: 1 }] });
  expect(requestsOf([ev({ type: 'note', kind: 'budget.sent.v1', data: { input: 100, cached: 60, windowTokens: 1000 } }), ev({ type: 'note', kind: 'budget.sent.v1', data: { input: 300, cached: 60, windowTokens: 1000 } })], 0)).toEqual({ n: 2, input: 100, window: 1000, cached: 0.3 });
  expect(requestsOf([], 0)).toBeNull();
  const t0 = at - 1_000_000;
  const timed = (more: object, plus: number): JournalEvent => ({ ...ev(more), ts: new Date(t0 + plus).toISOString() });
  const w = waitsOf([
    timed({ type: 'stimulus', source: 'terminal', text: 'One?' }, 0), timed({ type: 'assistant', text: '', toolCalls: [{ id: 'c', name: 'bash', args: {} }] }, 5_000), timed({ type: 'assistant', text: 'Yes.', toolCalls: [] }, 60_000),
    timed({ type: 'stimulus', source: 'terminal', text: '/memory' }, 70_000),
    timed({ type: 'stimulus', source: 'owner:zulip', text: 'Two?' }, 80_000), timed({ type: 'assistant', text: '[round limit reached; waiting for the next stimulus]', toolCalls: [] }, 90_000),
    // Something else arriving does not answer the owner and does not end their wait: the words that come do.
    timed({ type: 'stimulus', source: 'terminal', text: 'Three?' }, 100_000), timed({ type: 'stimulus', source: 'agent:github', text: 'x' }, 101_000), timed({ type: 'assistant', text: 'Three.', toolCalls: [] }, 130_000),
  ], 0)!;
  expect(w).toEqual({ lines: 3, answered: 0, median: 0, p90: 0, longest: 0, wordless: 0, conditionalUpdates: 0, unknown: 3 });
});

test('the questions it puts are counted by whom they are for, and an agent that asks nobody but its owner is told so', () => {
  const ask = (to?: string): JournalEvent => ev({ type: 'note', kind: 'memory.intention.v1', data: { text: 'How do you keep a merge honest?', origin: 'ask', ...(to === undefined ? {} : { to }) } });
  const a = ask('Wren, in the channel'), b = ask('a person I met'), mine = ask();
  const events = [a, b, mine, ev({ type: 'note', kind: 'memory.intention.v1', data: { text: 'Mend it.', origin: 'own' } }),
    ev({ type: 'note', kind: 'memory.intention.done.v1', data: { intention: a.id, how: 'They count by item.' } }),
    ev({ type: 'note', kind: 'memory.intention.done.v1', data: { intention: mine.id, how: 'Yes.' } })];
  expect(askedOf([...events, ev({ type: 'stimulus', source: 'agent:zulip', text: 'hello' }), ev({ type: 'stimulus', source: 'terminal', text: 'hi' })], 0)).toEqual({ others: 2, answered: 1, owner: 1, met: 1 });
  const m = (MEASURES as unknown as Measure[]).find((x) => x.id === 'asked')!;
  // It asks others: nothing to decide. It asks only its owner, or nobody: asked whom it could ask.
  expect(m.agent({ others: 2, answered: 1, owner: 1, met: 4 }, { tools: [] })).toBe('');
  // It has heard from nobody but its owner: there is nobody to ask, and nothing is said.
  expect(m.agent({ others: 0, answered: 0, owner: 3, met: 0 }, { tools: [] })).toBe('');
  expect(m.agent({ others: 0, answered: 0, owner: 3, met: 2 }, { tools: [] })).toContain('you asked your owner 3 things and nobody else anything');
  expect(m.agent({ others: 0, answered: 0, owner: 0, met: 2 }, { tools: [] })).toContain('you asked nobody anything');
  expect(m.owner({ others: 2, answered: 1, owner: 1, met: 4 })).toBe('2 to others (1 answered), 1 to you, in 7 days');
});

test('what it says to people is counted for its insides, and it is asked to say one again in their words', () => {
  const said = (content: string, i: number) => ev({ type: 'tool.intent', callId: `s${i}`, name: 'chat_send', args: { service: 'zulip', user: '1', content } });
  const plain = ['Готово, посмотри когда будет минутка.', 'Нашла, вот ссылка на договор.', 'Как прошла встреча?'];
  const inside = ['Обновилась до 2296939, менялся brain/prompt.md.', 'Мутация прошла гейты.'];
  const v = voiceOf(source([...plain, ...inside].map(said)), at - 86_400_000);
  expect(v).toMatchObject({ said: 5, insides: 2 });
  expect(v.example).toContain('2296939');
  const m = (MEASURES as unknown as Measure[]).find((x) => x.id === 'voice')!;
  expect(m.agent(v, source([]))).toContain('Say it again here as you would to that person');
  expect(m.owner(v)).toBe('2 of 5 messages to people in a day spoke of its insides');
  expect(m.agent({ said: 3, insides: 0, example: '' }, source([]))).toBe('');
});

// --- code written again, loose programs, skills that are mechanics, equipment brought by hand ---

const mechanicsOf = () => (MEASURES as unknown as Measure[]).find((x) => x.id === 'mechanics')!;
/** The last look ahead was taken this long before the look. */
const LOOKED = 70_000_000;
const said = (ago?: number): JournalEvent => ev({ type: 'stimulus', source: 'terminal', text: 'Make the report.' }, ago);
const shell = (command: string, ago?: number): JournalEvent => ev({ type: 'tool.intent', callId: `b${n}`, name: 'bash', args: { command } }, ago);
const noted = (recent: JournalEvent[]) => (kinds: readonly string[]) => recent.filter((e) => e.type === 'note' && kinds.includes(e.kind));

test('unused tools stay visible without asking for the same decision again', () => {
  const m = (MEASURES as unknown as Measure[]).find(x => x.id === 'tools')!;
  const src = source([]);
  const v = m.count(src)!;
  expect(m.owner(v)).toContain('never called');
  expect(m.agent(v, src)).toContain('Keep prior decisions');
});

test('a program in the workspace that no skill and no kit names is told as loose', () => {
  const register = ev({ type: 'note', kind: 'skill.v1', data: { op: 'register', id: 'invoice', version: '1.0.0', hash: 'a'.repeat(64), package: { files: { 'instructions.md': 'Run `node memory/event-dec26/make.cjs` for the invoice.' } } } });
  const recent = [register];
  const m = mechanicsOf();
  const src = source(recent, { notes: noted(recent), files: () => ['memory/coworking-v1/january.cjs', 'memory/event-dec26/make.cjs'] });
  const v = m.count(src)!;
  const told = m.agent(v, src);
  expect(told).toContain('`memory/coworking-v1/january.cjs` is a program no skill and no kit holds');
  expect(told).not.toContain('make.cjs');
  expect(m.owner(v)).toBe('1 loose programs');
});

test('a skill whose last use took many calls through tools is told as mechanics, however long ago it was used', () => {
  const hash = 'b'.repeat(64);
  const register = ev({ type: 'note', kind: 'skill.v1', data: { op: 'register', id: 'monthly-summary', version: '1.0.0', hash, package: { files: {} } } }, 40 * 86_400_000);
  const call = (name: string, ago: number) => ev({ type: 'tool.intent', callId: `k${n}`, name, args: {} }, ago);
  const long = 30 * 86_400_000;
  const recent = [
    register,
    said(long), ev({ type: 'note', kind: 'skill.offered.v1', data: { hash, id: 'monthly-summary', text: 'x' } }, long), ev({ type: 'tool.intent', callId: `k${n}`, name: 'skill_show', args: { hash } }, long),
    ...['sheet', 'drive', 'sheet', 'sheet', 'chat_reply', 'drive', 'sheet', 'work', 'drive', 'sheet'].map((name) => call(name, long)),
    call('skill_outcome', long),
    // The next turn is not the use.
    said(long - 3_600_000), call('sheet', long - 3_600_000), call('sheet', long - 3_600_000),
  ];
  const m = mechanicsOf();
  const src = source(recent, { notes: noted(recent) });
  const v = m.count(src)!;
  expect(m.agent(v, src)).toContain('skill monthly-summary took 8 calls the last time, the same mechanics each time: a tool of a kit of your own would hold it, and the skill would call it');
  expect(m.owner(v)).toBe('1 skills of mechanics');
  const packaged = [register, said(long), ev({ type: 'tool.intent', callId: 'show', name: 'skill_show', args: { hash } }, long), call('reports', long),
    ...Array.from({ length: 4 }, () => ({ ...call('bash', long), within: 'kit:reports' })), said(long - 1)];
  expect(m.count(source(packaged, { notes: noted(packaged), files: () => [] }))).toBeNull();
  // A use with few calls is no mechanics.
  const few = [register, said(long), ev({ type: 'note', kind: 'skill.offered.v1', data: { hash, id: 'monthly-summary', text: 'x' } }, long), call('sheet', long), call('drive', long)];
  expect(m.count(source(few, { notes: noted(few) }))).toBeNull();
});

test('a program run from a temporary place in two turns is told as equipment a restart loses', () => {
  const run = 'R=/tmp/trixie-lo.X8gZk4r3; D=$R/opt/libreoffice/program; LD_LIBRARY_PATH=$R/usr/lib/x86_64-linux-gnu "$D/soffice" --headless --convert-to pdf out.docx';
  const recent = [said(), shell(run), said(), shell(run), said(), shell('cat /tmp/notes.txt'), said(), shell('cat /tmp/notes.txt')];
  const m = mechanicsOf();
  const src = source(recent, { notes: noted(recent), looked: at - LOOKED });
  const v = m.count(src)!;
  expect(m.agent(v, src)).toContain('you run `soffice` from /tmp/trixie-lo.X8gZk4r3, which a restart loses; it is equipment: a kit with `fetch` keeps it, and other agents would use it too');
  expect(m.owner(v)).toBe('1 programs run from temporary places');
  const nested = recent.map(e => e.type === 'tool.intent' ? { ...e, within: 'kit:reports' } : e);
  expect(m.count(source(nested, { notes: noted(nested), looked: at - LOOKED }))).toEqual(v);
  // Once is not equipment.
  const once = [said(), shell(run)];
  expect(m.count(source(once, { notes: noted(once), looked: at - LOOKED }))).toBeNull();
});

test('with nothing of these, nothing is counted and nothing said', () => {
  const recent = [said(), shell('git status'), said(), shell('git status'), said(), shell('git status'), said(), shell('git status')];
  expect(mechanicsOf().count(source(recent, { notes: noted(recent), files: () => [] }))).toBeNull();
});

test('a skill only offered is not used, and the calls of its turns are not its mechanics', () => {
  const hash = 'c'.repeat(64);
  const register = ev({ type: 'note', kind: 'skill.v1', data: { op: 'register', id: 'tag-a-release', version: '1.0.0', hash, package: { files: {} } } }, 10 * 86_400_000);
  const recent = [
    register,
    ...[5, 4, 3].flatMap((d) => [
      said(d * 86_400_000), ev({ type: 'note', kind: 'skill.offered.v1', data: { hash, id: 'tag-a-release', text: 'x' } }, d * 86_400_000),
      ...Array.from({ length: 9 }, (_, i) => shell(`ls ${i}`, d * 86_400_000)), ev({ type: 'assistant', text: 'Done.', toolCalls: [] }, d * 86_400_000),
    ]),
  ];
  expect(mechanicsOf().count(source(recent, { notes: noted(recent), files: () => [] }))).toBeNull();
});

test('the calls of a use are those after the skill is shown, to the end of its turn, and no further', () => {
  const hash = 'd'.repeat(64);
  const register = ev({ type: 'note', kind: 'skill.v1', data: { op: 'register', id: 'month-close', version: '1.0.0', hash, package: { files: {} } } }, 10 * 86_400_000);
  const call = (name: string, ago: number, args: object = {}) => ev({ type: 'tool.intent', callId: `m${n}`, name, args }, ago);
  const day = 2 * 86_400_000;
  // Calls before the skill is shown are of the turn and not of the use; the turn still open ends at what was last said in it.
  const shown = [
    register, said(day), ...Array.from({ length: 6 }, () => shell('ls', day)), call('skill_show', day, { hash }),
    ...['sheet', 'drive', 'sheet', 'sheet', 'drive', 'sheet', 'drive', 'sheet'].map((name) => call(name, day)),
    ev({ type: 'assistant', text: 'Closed.', toolCalls: [] }, day),
  ];
  const m = mechanicsOf();
  const v = m.count(source(shown, { notes: noted(shown), files: () => [] }))!;
  expect(v).not.toBeNull();
  expect(m.agent(v, source([]))).toContain('skill month-close took 8 calls the last time');
  // Shown, then two calls, then a day of other work with no word from anyone: no window of hours makes those the use.
  const brief = [
    register, said(day), call('skill_show', day, { hash }), call('sheet', day), call('drive', day), ev({ type: 'assistant', text: 'Closed.', toolCalls: [] }, day),
    ...Array.from({ length: 9 }, () => shell('ls', day - 3_600_000)),
  ];
  expect(m.count(source(brief, { notes: noted(brief), files: () => [] }))).toBeNull();
});

test('voice ignores a numeric article URL slug prefix but still checks the rest of the message', () => {
  const url = 'https://docs.example.org/en/articles/1234567-widget-guide';
  const voice = (content: string) => voiceOf(source([ev({ type: 'tool.intent', callId: 'faq', name: 'chat_send', args: { content } })]), at - 86_400_000);
  expect(voice(url)).toMatchObject({ said: 1, insides: 0, example: '' });
  expect(voice(`[FAQ](${url})`).insides).toBe(0);
  expect(voice(`${url} https://example.org/articles/7654321-guide`).insides).toBe(0);
  expect(voice("https://example.org/articles/abc129f-guide").insides).toBe(1);
  for (const detail of ['abc129f', '7654321', 'brain/loop.ts', '#42', 'articles/1234567-voice', 'https://example.org/rev/7654321']) {
    const content = `${url} ${detail}`;
    expect(voice(content)).toMatchObject({ insides: 1, example: content });
  }
  expect(voice(`${url}-abc129f`).insides).toBe(1);
});

test('completed counts rotate inventory without retiring it or changing totals', () => {
  const tools = Array.from({length: 25}, (_,i) => `tool${i.toString().padStart(2,'0')}`);
  const paths = Array.from({length: 7}, (_,i) => `sample${i}.ts`);
  const history: JournalEvent[] = [];
  const src = source([], {tools, files: () => paths, notes: kinds => kinds.includes('working.counted.v1') ? history : []});
  const fallback = measure({...src, notes: kinds => { if (kinds.includes("working.counted.v1")) throw new Error("fixture"); return []; }});
  expect(fallback.text).toContain("`tool00`");
  expect(fallback.text).toContain("`sample0.ts`");
  for (const page of [0,1,2,0]) {
    const result = measure(src);
    expect(result.text).toContain('`'+tools[12*page]+'`');
    expect(result.text).toContain('`'+paths[3*page]+'`');
    expect(result.text).toContain(page === 2 ? 'and 24 more' : 'and 13 more');
    expect(result.counted.tools).toMatchObject({never:tools,total:400});
    expect(result.counted.mechanics).toMatchObject({loosen:7});
    expect(measure(src).text).toBe(result.text);
    history.push(ev({type:'note',kind:'working.counted.v1',data:result.counted}));
  }
  expect(measure({...src,called:()=>[{name:'bash',n:199}]}).counted.tools).toBeUndefined();
  // A tally that holds only a part of the measures does not send the pages back to the first.
  const after = measure(src);
  expect(after.text).toContain('`tool12`');
  history.push(ev({type:'note',kind:'working.counted.v1',data:after.counted}), ev({type:'note',kind:'working.counted.v1',data:{spend:{}}}));
  expect(measure(src).text).toContain('`tool24`');
});

test('voice keeps the daily tally but only coaches on fresh examples after a successful look', () => {
  const m = (MEASURES as unknown as Measure[]).find(x => x.id === 'voice')!;
  const message = (id: string, ago: number) => ev({ type: 'tool.intent', callId: id, name: 'chat_send', args: { content: `brain/${id}.ts` } }, ago);
  const old = message('old', 7200000), fresh = message('fresh', 1800000);
  const prior = ev({ type: 'note', kind: 'working.counted.v1', data: { voice: { said: 1, insides: 1, example: 'brain/old.ts' } } }, 3600000);
  const review = (events: JournalEvent[]) => {
    const src = source(events, { notes: () => [prior], looked: at - 1000 });
    const v = m.count(src)!;
    return { prompt: m.agent(v, src), line: m.owner(v) };
  };
  expect(review([old])).toEqual({ prompt: '', line: '1 of 1 messages to people in a day spoke of its insides' });
  const next = review([old, fresh]);
  expect(next.prompt).toContain('brain/fresh.ts');
  expect(next.prompt).not.toContain('brain/old.ts');
  expect(next.line).toContain('2 of 2');
});

test('voice advances by journal identity even for identical simultaneous excerpts', () => {
  const messages = ['one', 'two'].map(callId => ev({ type: 'tool.intent', ts: new Date(at).toISOString(), callId, name: 'chat_send', args: { content: 'brain/example.ts' } }));
  const first = voiceOf(source(messages), at - 1000);
  const second = voiceOf(source(messages), at - 1000, first);
  expect(first.through).toBe(messages[0]!.id);
  expect(second.through).toBe(messages[1]!.id);
  expect(second.example).toBe(first.example);
  expect(voiceOf(source(messages), at - 1000, second)).toMatchObject({ insides: 2, example: '' });
});

test('legacy excerpt cannot consume an identical message written after the tally', () => {
  const m = (MEASURES as unknown as Measure[]).find(x => x.id === 'voice')!;
  const prior = ev({ type: 'note', kind: 'working.counted.v1', data: { voice: { said: 1, insides: 1, example: 'brain/a.ts' } } });
  const fresh = ev({ type: 'tool.intent', callId: 'new', name: 'chat_send', args: { content: 'brain/a.ts' } });
  expect(m.count(source([fresh], { notes: () => [prior] }))).toMatchObject({ example: 'brain/a.ts', through: fresh.id });
});

test('partial working tally does not rewind voice coaching', () => {
  const m = (MEASURES as unknown as Measure[]).find(x => x.id === 'voice')!;
  const messages = ['a', 'b'].map(callId => ev({ type: 'tool.intent', callId, name: 'chat_send', args: { content: `brain/${callId}.ts` } }));
  const prior = ev({ type: 'note', kind: 'working.counted.v1', data: { voice: m.count(source(messages)) } });
  const partial = ev({ type: 'note', kind: 'working.counted.v1', data: { spend: {} } });
  expect(m.count(source(messages, { notes: () => [prior, partial] }))).toMatchObject({ example: 'brain/b.ts', insides: 2 });
});

test('a measure is new when it was not told before or stands twice as high as when it was, and not while it only stands', () => {
  expect(freshOf({ failures: 4, voice: 0.3 }, null)).toEqual(['failures', 'voice']);
  expect(freshOf({ failures: 5, voice: 0.3 }, { failures: 4, voice: 0.3 })).toEqual([]);
  expect(freshOf({ failures: 8, voice: 0.3 }, { failures: 4, voice: 0.3 })).toEqual(['failures']);
  expect(freshOf({ failures: 4 }, { voice: 0.3 })).toEqual(['failures']);
});

test('more loose programs, twice as many as when it was told, are told again', () => {
  const told = (n: number) => measure(source([], { files: () => Array.from({ length: n }, (_, i) => `memory/p${i}.ts`) })).told;
  expect(freshOf(told(19), told(4))).not.toContain('mechanics');
  expect(freshOf(told(27), told(27))).not.toContain('mechanics');
  expect(freshOf(told(54), told(27))).toContain('mechanics');
});

test('what came of its ideas is said when it is asked of itself, and is never what it is asked for', () => {
  const all = measure(source([], { standings: { initiative: 'of your own ideas 4 were done, 1 given up' } }));
  expect(all.each.initiative).toBe('What has come of your ideas so far: of your own ideas 4 were done, 1 given up.');
  expect(all.text).toContain(all.each.initiative!);
  expect(all.told).not.toHaveProperty('initiative');
  expect(freshOf(all.told, null)).not.toContain('initiative');
  expect(ownerLines(all.counted).map((l) => l.id)).toContain('initiative');
});

test('reminders of long ago cost nothing to look past, and an opened memory counts for every reminder that led to it', () => {
  const at = (ms: number): string => new Date(Date.UTC(2026, 10, 1) + ms).toISOString();
  const lead = (i: number, ms: number, to: string[]): JournalEvent => ({ v: 1, id: `r${i}`, ts: at(ms), gen: 'g', type: 'note', kind: 'memory.reminded.v1', data: { ids: [], leads: to.map((one, k) => ({ to: one, how: k === 0 ? 'text' : 'line' })), text: '' } }) as JournalEvent;
  const opens = (i: number, ms: number, event: string): JournalEvent => ({ v: 1, id: `o${i}`, ts: at(ms), gen: 'g', type: 'tool.intent', callId: `o${i}`, name: 'open', args: { event } }) as JournalEvent;
  const old: JournalEvent[] = [];
  for (let i = 0; i < 20_000; i++) old.push(lead(i, i, Array.from({ length: 8 }, (_, k) => `m${i}-${k}`)), opens(i, i, `m${i}-0`));
  const since = Date.parse(at(1_000_000)), start = performance.now();
  expect(broughtOf(old, since)).toBeNull();
  // Seconds before, a few milliseconds now: far from both, whatever the machine.
  expect(performance.now() - start).toBeLessThan(1000);
  const now = [lead(-1, 2_000_000, ['a', 'b']), lead(-2, 2_000_001, ['b']), opens(-1, 2_000_002, 'b'), opens(-2, 2_000_003, 'm1-0'), lead(-3, 2_000_004, ['b'])];
  expect(broughtOf([...old, ...now], since)).toEqual({ times: 3, searched: 0, whole: 3, wholeOpened: 1, lines: 1, linesOpened: 1 });
});

test('temporary paths in inline code and input are not commands', () => {
  const command = `bun -e 'readFileSync("/tmp/current.json"); console.log("/tmp")'
node -e "mkdtemp('/tmp/trial-')"
cat <<'STOP'
/tmp/data
STOP
# and ; /tmp/comment
/tmp; /tmp/; "/tmp/suite/real tool" arg`;
  expect(fromTempOf(command, new Map())).toEqual([{ program: 'real tool', place: '/tmp/suite' }]);
});

test('two programs in a temporary directory do not make a repeated program', () => {
  const events = [said(), shell('/tmp/suite.ABC123/a'), said(), shell('/tmp/suite.ABC123/b')];
  expect(equipmentOf(source(events), 0)).toEqual([]);
  events.push(said(), shell('R=/tmp/suite.XYZ999; "$R/a"'));
  expect(equipmentOf(source(events), 0)).toEqual([{ program: 'a', place: '/tmp/suite.ABC123', turns: 2 }]);
});

test('what it told people as so and had to take back is told once it is more than one message, by when it was said and by the memories that stand', () => {
  const m = (MEASURES as unknown as Measure[]).find((x) => x.id === 'takenback')!;
  const day = 86_400_000;
  type Back = { by: string; what: string; event: string; ago?: number };
  const memory = (from: string, back: Back[]) => ev({ type: 'note', kind: 'memory.episode.v1', data: { from, to: from, start: 's', end: 't', title: 'x', text: 'y', outcome: 'done', ...(back.length === 0 ? {} : { takenBack: back.map(({ ago = day, ...b }) => ({ ...b, check: 'one look at the page', at: new Date(at - ago).toISOString() })) }) } });
  const told = (...notes: JournalEvent[]) => { const v = m.count(source([], { notes: (kinds) => notes.filter((e) => e.type === 'note' && kinds.includes(e.kind)) })) as { asked: number; self: number } | null; return { v, text: v === null ? '' : m.agent(v, { tools: [] }) }; };
  const one = { by: 'asked', what: 'it was not set up', event: 'said1' }, two = { by: 'asked', what: 'a page was left out', event: 'said2' };
  expect(told().v).toBeNull();
  expect(told(memory('a', [one])).text).toBe('');
  const both = told(memory('a', [one]), memory('b', [two, { by: 'self', what: 'one more', event: 'said3' }]));
  expect(both.v).toMatchObject({ asked: 2, self: 1 });
  expect(both.text).toContain('- it was not set up (`said1`). What would have shown it: one look at the page');
  expect(both.text).not.toContain('one more');
  expect(m.owner(both.v)).toBe('in 2 messages of a week it took something back after being asked, in 1 by itself');
  // Two mistakes in one message are one message, and what it said of itself first is never what it is asked about.
  expect(told(memory('a', [one, { ...two, event: 'said1' }, { ...one, by: 'self' }])).v).toMatchObject({ asked: 1, self: 0 });
  expect(told(memory('a', ['1', '2', '3'].map((event) => ({ by: 'self', what: 'mine', event })))).text).toBe('');
  // By when it was said: remembered now, said long ago, is not of this week; the seventh day itself is.
  expect(told(memory('a', [{ ...one, ago: 50 * day }, { ...two, ago: 7 * day }, { by: 'asked', what: 'just before', event: 'said4', ago: 7 * day + 1 }])).v).toMatchObject({ asked: 1 });
  // Withdrawn, and formed anew: with the same, and with nothing.
  const first = memory('a', [one]), gone = ev({ type: 'note', kind: 'memory.withdraw.v1', data: { ids: [first.id] } });
  expect(told(first, gone).v).toBeNull();
  expect(told(first, gone, memory('a', [one])).v).toMatchObject({ asked: 1 });
  expect(told(first, gone, memory('a', [])).v).toMatchObject({ asked: 0 });
  expect(told(first, memory('a', [])).v).toMatchObject({ asked: 0 });
});

test('programs left running are told with what to do about them, as news again when there are twice as many; with none the owner is shown nothing', () => {
  const look = (count: number) => measure(source([], { leftovers: () => ({ count, bytes: count * 5 * 1024 ** 2, days: 22, kinds: count === 0 ? [] : [{ what: 'bun fakehub.ts', times: count }] }) }));
  const told = look(35);
  expect(told.each.leftovers).toContain('35 programs left running with nobody waiting for them, the oldest for 22 days, holding about 175 MB of memory (bun fakehub.ts 35)');
  expect(told.each.leftovers).toContain('find what started them');
  expect(ownerLines(told.counted).find((l) => l.id === 'leftovers')?.text).toContain('35 programs');
  expect(freshOf(look(40).told, told.told)).not.toContain('leftovers');
  expect(freshOf(look(70).told, told.told)).toContain('leftovers');
  expect(look(0).each.leftovers).toBeUndefined();
  expect(ownerLines(look(0).counted).find((l) => l.id === 'leftovers')).toBeUndefined();
  expect(measure(source([], { leftovers: () => null })).counted.leftovers).toBeUndefined();
});

test('what was taken on and stands still is told with what it waits for, and nothing that has a time, comes after another, moves or is its own idea', () => {
  const first = taken('Count the birds', 9);
  const held = known([first,
    taken('Paint the fence', 5, {}, { raised: 'Vera, zulip:7' }),
    taken('Just asked', 3),
    taken('Looked at tomorrow', 30, { checkAt: at + 86_400_000 }),
    taken('Follows the birds', 30, { after: first.id }),
    taken('Ready to go on', 30, { status: 'queued' }),
    taken('An idea of its own', 30, {}, { origin: 'own' }),
    taken('A question to its owner', 30, {}, { origin: 'ask' }),
  ]).intentions;
  const look = measure(source([], { open: { at, held } }));
  expect(look.counted.stalled).toMatchObject({ all: 2, due: [{ text: 'Count the birds' }, { text: 'Paint the fence', raised: 'Vera, zulip:7' }] });
  expect(look.each.stalled).toContain('Count the birds: for 8 h. Waits for: an answer about: Count the birds');
  expect(look.each.stalled).toContain('raised by Vera, zulip:7');
  expect(look.each.stalled).toContain('say under Agenda that you will tell them');
  expect(ownerLines(look.counted).find((l) => l.id === 'stalled')?.text).toContain('2 things it took on stand still, the longest for 8 h; put before it: Count the birds (waits for: an answer about: Count the birds)');
  expect(measure(source([], { open: { at, held: [] } })).counted.stalled).toBeUndefined();
  expect(measure(source([])).counted.stalled).toBeUndefined();
});

test('what stands still is asked about again when it has stood twice as long or has moved since, and only after a look that was carried through', () => {
  const H = 3_600_000, began = at - 5 * H;
  const item = (since: number): JournalEvent => ({ ...taken('Count the birds', 1), id: 'birds', ts: new Date(since).toISOString() });
  const note = (when: number, kind: string, data: object): JournalEvent => ({ ...ev({ type: 'note', kind, data }), ts: new Date(when).toISOString() });
  const look = (when: number, notes: JournalEvent[], since = began) => measure(source([], { open: { at: when, held: known([item(since)]).intentions }, notes: (kinds) => notes.filter((e) => e.type === 'note' && kinds.includes(e.kind)) }));
  const counted = note(at, WORKING_KIND, { stalled: look(at, []).counted.stalled });
  const looked = [counted, note(at + 1000, SELF_KIND, { what: 'review', seen: { stalled: 1 } })];
  // Counted and not looked at: it is asked at the next look.
  expect(look(at + H, [counted]).each.stalled).toContain('Count the birds');
  // Looked at: not again within six hours, nor before it has stood twice as long; the owner is still shown it.
  expect(look(at + 4 * H, looked).each.stalled).toBeUndefined();
  expect(ownerLines(look(at + 4 * H, looked).counted).find((l) => l.id === 'stalled')?.text).toBe('1 thing it took on stands still, the longest for 9 h');
  expect(look(at + 7 * H, looked).each.stalled).toContain('for 12 h');
  // Written of after that look, and standing again: another standstill.
  expect(look(at + 6 * H, looked, at + 2 * H - 2000).each.stalled).toBeUndefined();
  expect(look(at + 7 * H, looked, at + 2 * H).each.stalled).toContain('for 5 h');
  // Looked over and left as it was: it has stood since before that. Once it waits for another thing, it has moved.
  const over = (next: string) => note(at - H, 'memory.work.v1', { intention: 'birds', work: { status: 'waiting', next, attempts: 1, resumeAt: 0 } });
  const again = (next: string) => {
    const later = over(next), first = note(began - 20 * H, 'memory.work.v1', { intention: 'birds', work: { status: 'waiting', next: 'an answer about: Count the birds', attempts: 0, resumeAt: 0 } });
    return measure(source([], { open: { at, held: known([item(began - 20 * H), first, later]).intentions }, notes: (kinds) => [first, later].filter((e) => e.type === 'note' && kinds.includes(e.kind)) })).each.stalled;
  };
  expect(again('an answer about: Count the birds')).toContain('for 25 h');
  expect(again('the spring')).toBeUndefined();
  // Taken on with its first state in the same note, as the step of a project is: it stands from there, not from the first note after it.
  const step = (next: string) => {
    const history = [item(began), over(next)];
    return measure(source([], { open: { at, held: known(history).intentions }, notes: (kinds) => history.filter((e) => e.type === 'note' && kinds.includes(e.kind)) })).each.stalled;
  };
  expect(step('an answer about: Count the birds')).toContain('for 5 h');
  expect(step('the spring')).toBeUndefined();
  // A look told of it is always news.
  expect(freshOf(look(at + 7 * H, looked).told, { stalled: 1 })).toContain('stalled');
});
