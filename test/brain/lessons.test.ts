import { afterEach, expect, test } from 'bun:test';
import { openCommunity } from '../../body/community';
import { appendEvent, readEvents, type EventBody, type JournalEvent } from '../../brain/journal';
import { episodes } from '../../brain/episodes';
import { buildMessages } from '../../brain/memory';
import { lessonStart, lessonStep, lessonsOf, lessons, lessonText, lessonsShown, LESSON_RETIRE_KIND, LESSON_AGAIN_KIND, LESSON_KIND, LESSON_ACCEPT_KIND, LESSON_MERGE_KIND } from '../../brain/lessons';
import { TOOLS, type ToolContext } from '../../body/tools';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { journalPast } from '../../brain/past';

let serial = 0;
function ev(body: EventBody, at: string, gen = 'g1'): JournalEvent {
  return { ...body, id: `event-${++serial}`, v: 1, ts: at, gen } as JournalEvent;
}
const start = Date.parse('2026-11-16T00:00:00Z');
const at = (minutes = 0) => new Date(start + minutes * 60_000).toISOString();
function proposal(events: JournalEvent[], patch: Record<string, unknown> = {}): JournalEvent[] {
  const source = events.find(e => e.type === 'stimulus')!;
  return [...events, ev({ type: 'note', kind: LESSON_KIND, data: {
    text: 'Abort a running foreground turn before handing off.', topic: 'foreground mutation',
    conversation: source.id, evidence: [source.id], expected: 'The next late terminal line receives an answer.', version: 1, ...patch,
  } }, at(1), source.gen)];
}

afterEach(() => { delete process.env.TENERAL_LESSONS; });

test('a proposal is local and provenance-linked, never automatically permanent', () => {
  const source = ev({ type: 'stimulus', source: 'terminal', text: 'fix foreground mutation' }, at());
  const reply = ev({ type: 'assistant', text: 'done', toolCalls: [] }, at(1));
  const events = proposal([source, reply]);
  expect(lessons(events)).toHaveLength(1);
  expect(lessonText(events)).toContain('local to');
  expect(lessonText(events)).toContain(source.id);
  // A later conversation sees the proposal without a code change.
  const same = [...events, ev({ type: 'stimulus', source: 'terminal', text: 'something else entirely' }, at(600))];
  expect(lessonText(same)).toContain('action accept');
  // A later conversation in another generation is the one that can: it is shown the proposal, with how to keep it, until it runs out.
  const later = [...events, ev({ type: 'generation.promoted', commit: 'b', previous: 'a' }, at(600), 'g2'), ev({ type: 'stimulus', source: 'terminal', text: 'something else entirely' }, at(601), 'g2')];
  const shown = lessonText(later)!;
  expect(shown).toContain('Abort a running foreground turn');
  expect(shown).toContain('waits until 2026-11-23');
  expect(shown).toMatch(/action accept and lesson L\w+/);
  expect(shown).not.toContain('local to');
  const late = [...later, ev({ type: 'stimulus', source: 'terminal', text: 'a week on' }, at(8 * 24 * 60), 'g2')];
  expect(lessonText(late)).toBeNull();
});

test('only a later conversation in another generation can accept; optimistic versions are enforced', () => {
  const source = ev({ type: 'stimulus', source: 'terminal', text: 'fix foreground mutation' }, at());
  const reply = ev({ type: 'assistant', text: 'done', toolCalls: [] }, at(1));
  const proposed = proposal([source, reply]);
  const note = proposed.at(-1)!;
  const same = [...proposed, ev({ type: 'note', kind: LESSON_ACCEPT_KIND, data: { lesson: note.id, basedOn: 1, evidence: [source.id] } }, at(2))];
  expect(lessons(same)[0]!.accepted).toBeUndefined();
  const accepted = [...same, ev({ type: 'generation.promoted', commit: 'b', previous: 'a' }, at(3), 'g2'), ev({ type: 'stimulus', source: 'terminal', text: 'review the foreground lesson' }, at(4), 'g2'), ev({ type: 'note', kind: LESSON_ACCEPT_KIND, data: { lesson: note.id, basedOn: 1, evidence: [source.id] } }, at(5), 'g2')];
  expect(lessons(accepted)[0]!.accepted?.gen).toBe('g2');
  expect(lessons(accepted)[0]!.version).toBe(1);
  expect(lessonText(accepted)).toContain('accepted; v1');
});

test('expiry and malformed provenance remove notes without rewriting the journal', () => {
  const source = ev({ type: 'stimulus', source: 'terminal', text: 'a tool failed' }, at());
  const proposed = proposal([source]);
  expect(lessons(proposed, Date.parse(at(8 * 24 * 60)))).toHaveLength(0);
  expect(proposal([source], { evidence: ['not-in-journal'] }).filter(e => e.type === 'note')).toHaveLength(1);
  expect(lessons(proposal([source], { evidence: ['not-in-journal'] }))).toHaveLength(0);
  expect(lessons(proposal([source], { conversation: 'not-an-episode-start' }))).toHaveLength(0);
});

test('one switch disables both loading and writing', () => {
  const source = ev({ type: 'stimulus', source: 'terminal', text: 'fix foreground mutation' }, at());
  const events = proposal([source]);
  process.env.TENERAL_LESSONS = '0';
  expect(lessonText(events)).toBeNull();
  expect(buildMessages(events, 'S', 200_000).map(m => m.content).join('\n')).not.toContain('Abort a running');
});

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'lesson-tool-'));
  const journal = join(dir, 'journal');
  const ctx: ToolContext = { workspace: dir, soul: dir, journal, past: journalPast(journal), gen: 'g1', mutationCommit: null, community: openCommunity(null, []), toolNames: ['bash'], id: 'test', inbox: dir, peers: join(dir, 'peers') };
  const tool = TOOLS.find(t => t.spec.name === 'lesson')!;
  const add = (body: EventBody, gen = 'g1') => appendEvent(journal, gen, body);
  return { dir, ctx, tool, add };
}

test('lesson tool validates evidence, separate acceptance, stale writes and effect checks', async () => {
  const f = await fixture();
  try {
    const source = f.add({ type: 'stimulus', source: 'terminal', text: 'repair foreground mutation' });
    f.add({ type: 'assistant', text: '', toolCalls: [{ id: 'bad', name: 'edit', args: {} }] });    f.add({ type: 'tool.result', callId: 'bad', ok: false, output: 'failed' });
    f.add({ type: 'assistant', text: '', toolCalls: [{ id: 'good', name: 'edit', args: {} }] });
    f.add({ type: 'tool.result', callId: 'good', ok: true, output: 'passed' });
    await expect(f.tool.run({ action: 'propose', basedOn: 0, topic: 'foreground mutation', text: 'Abort before generation hand-off.', conversation: source.id, evidence: ['missing'] }, f.ctx)).rejects.toThrow('must exist');
    expect(f.tool.spec.strict).toBe(false);
    expect(f.tool.spec.parameters).toMatchObject({ required: ['action'], properties: { evidence: { minItems: 1, maxItems: 16 } } });
    for (const evidence of [[], Array(17).fill(source.id)]) {
      await expect(f.tool.run({ action: 'propose', topic: 'reports', text: 'Check the source.', evidence }, f.ctx)).rejects.toThrow('1–16');
    }
    const proposed = await f.tool.run({ action: 'propose', basedOn: 0, topic: 'foreground mutation', text: 'Abort before generation hand-off.', conversation: source.id, evidence: [source.id], expected: 'A late terminal line is answered.' }, f.ctx);
    const mark = proposed.match(/L\w+/)![0];
    await expect(f.tool.run({ action: 'accept', lesson: mark, basedOn: 1, evidence: [source.id] }, f.ctx)).rejects.toThrow(); // same generation/conversation
    const proposedNote = readEvents(f.ctx.journal).at(-1)!;
    f.add({ type: 'assistant', text: '', toolCalls: [{ id: 'propose', name: 'lesson', args: {} }] });
    f.add({ type: 'tool.result', callId: 'propose', ok: true, output: proposed });
    f.add({ type: 'assistant', text: 'Proposal recorded.', toolCalls: [] });
    expect(proposedNote.type).toBe('note');
    expect(episodes(readEvents(f.ctx.journal)).at(-1)?.closed).toBe(false);
    f.add({ type: 'generation.promoted', commit: 'b', previous: 'a' }, 'g2');
    f.add({ type: 'stimulus', source: 'terminal', text: 'review foreground mutation lesson' }, 'g2');
    f.ctx.gen = 'g2';
    await expect(f.tool.run({ action: 'propose', topic: 'reports', text: 'Check the source.', evidence: [source.id] }, f.ctx)).rejects.toThrow('current conversation');
    expect(await f.tool.run({ action: 'accept', lesson: mark, basedOn: 1, evidence: [source.id] }, f.ctx)).toContain('Accepted');
    const observed = f.add({ type: 'stimulus', source: 'terminal', text: 'late terminal line answered' }, 'g2');
    expect(await f.tool.run({ action: 'check', lesson: mark, basedOn: 1, evidence: [observed.id], outcome: 'observed' }, f.ctx)).toContain('version is now 2');
    await expect(f.tool.run({ action: 'check', lesson: mark, basedOn: 1, evidence: [observed.id], outcome: 'observed' }, f.ctx)).rejects.toThrow('stale lesson version');
    expect(lessonText(readEvents(f.ctx.journal))).toContain('checked');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('the same switch refuses new lesson tool writes', async () => {
  const f = await fixture();
  try {
    const source = f.add({ type: 'stimulus', source: 'terminal', text: 'repair foreground mutation' });
    process.env.TENERAL_LESSONS = '0';
    await expect(f.tool.run({ action: 'propose', basedOn: 0, topic: 'foreground', text: 'A lesson.', conversation: source.id, evidence: [source.id] }, f.ctx)).rejects.toThrow('disabled');
    expect(readEvents(f.ctx.journal)).toHaveLength(1);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});


test('a lesson is proposed with a topic and its text alone, and kept by its mark alone: the body knows the conversation and the version', async () => {
  const f = await fixture();
  try {
    const source = f.add({ type: 'stimulus', source: 'terminal', text: 'you sent the report before checking the figures' });
    const proposed = await f.tool.run({ action: 'propose', topic: 'reports', text: 'Check every figure against its source before sending a report.' }, f.ctx);
    const mark = proposed.match(/L\w+/)![0];
    const note = readEvents(f.ctx.journal).at(-1)!;
    expect(note).toMatchObject({ type: 'note', kind: LESSON_KIND, data: { conversation: source.id, evidence: [source.id], version: 1 } });
    await expect(f.tool.run({ action: 'accept', lesson: mark }, f.ctx)).rejects.toThrow('later, separate conversation');
    f.add({ type: 'assistant', text: 'Noted.', toolCalls: [] });
    f.add({ type: 'generation.promoted', commit: 'b', previous: 'a' }, 'g2');
    f.add({ type: 'stimulus', source: 'terminal', text: 'another day, another report' }, 'g2');
    f.ctx.gen = 'g2';
    expect(lessonText(readEvents(f.ctx.journal))).toContain(mark);
    expect(await f.tool.run({ action: 'accept', lesson: mark }, f.ctx)).toContain('Accepted');
    expect(lessons(readEvents(f.ctx.journal))[0]!.accepted?.gen).toBe('g2');
    // A check still says which version it read, and names what it saw.
    await expect(f.tool.run({ action: 'check', lesson: mark, outcome: 'observed' }, f.ctx)).rejects.toThrow();
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

/** A journal in which `count` lessons were proposed in one conversation and kept in a later one, each of about `chars` characters. */
function keptLessons(count: number, chars = 60): JournalEvent[] {
  const first = ev({ type: 'stimulus', source: 'terminal', text: 'begin' }, at());
  const proposed = Array.from({ length: count }, (_, i) => ev({ type: 'note', kind: LESSON_KIND, data: { text: `Lesson number ${i}. ${'x'.repeat(Math.max(0, chars - 20))}`, topic: `topic ${i}`, conversation: first.id, evidence: [first.id], version: 1 } }, at(1)));
  const later = ev({ type: 'stimulus', source: 'terminal', text: 'keep them' }, at(601));
  return [first, ...proposed, ev({ type: 'assistant', text: 'noted', toolCalls: [] }, at(2)), later, ...proposed.map((p) => ev({ type: 'note', kind: LESSON_ACCEPT_KIND, data: { lesson: p.id, basedOn: 1 } }, at(602)))];
}

test('every kept lesson is shown, whatever is being talked of, and the text does not change with what is said', () => {
  const kept = keptLessons(64);
  const shown = lessonText(kept)!;
  expect(lessonsShown(shown)).toHaveLength(64);
  const talk = [ev({ type: 'assistant', text: 'kept', toolCalls: [] }, at(603)), ev({ type: 'stimulus', source: 'terminal', text: 'now topic 7, and the docs directory' }, at(604))];
  expect(lessonText([...kept, ...talk])).toBe(shown);
});

test('a lesson kept last is shown last, however long ago it was proposed', () => {
  const kept = keptLessons(3);
  const accepts = kept.splice(-3);
  const shown = lessonText([...kept, accepts[1]!, accepts[2]!, { ...accepts[0]!, ts: at(700) }])!;
  expect(shown.indexOf('Lesson number 0.')).toBeGreaterThan(shown.indexOf('Lesson number 2.'));
});

test('when kept lessons outgrow their room the oldest are left out, never a proposal that waits', () => {
  const kept = keptLessons(200, 400);
  const waits = ev({ type: 'note', kind: LESSON_KIND, data: { text: 'Look twice.', topic: 'waits', conversation: kept[202]!.id, evidence: [kept[202]!.id], version: 1 } }, at(603));
  const shown = lessonText([...kept, waits])!;
  expect(shown.length).toBeLessThanOrEqual(24_000);
  expect(shown).toContain('Lesson number 199.');
  expect(shown).not.toContain('Lesson number 0.');
  expect(shown).toContain('Look twice.');
});

test('the lesson tool accepts evidence from a later conversation without any mutation', async () => {
  const f = await fixture();
  try {
    f.add({ type: 'stimulus', source: 'terminal', text: 'Check the figures before sending.' });
    const result = await f.tool.run({ action: 'propose', topic: 'reports', text: 'Compare figures with their source.' }, f.ctx);
    const mark = result.match(/L\w+/)![0];
    f.add({ type: 'assistant', text: 'Noted.', toolCalls: [] });
    const earlier = readEvents(f.ctx.journal).map(e => ({ ...e, ts: new Date(Date.parse(e.ts) - 12 * 3_600_000).toISOString() }));
    writeFileSync(f.ctx.journal, earlier.map(e => JSON.stringify(e) + '\n').join(''));
    f.add({ type: 'stimulus', source: 'terminal', text: 'Checking the source caught a wrong figure again.' });
    f.ctx.past = journalPast(f.ctx.journal);
    expect(lessonText(readEvents(f.ctx.journal))).toContain(mark);
    expect(await f.tool.run({ action: 'accept', lesson: mark }, f.ctx)).toContain('Accepted');
    expect(lessons(readEvents(f.ctx.journal))[0]!.accepted?.gen).toBe('g1');
    expect(readEvents(f.ctx.journal).some(e => e.type === 'generation.promoted')).toBe(false);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('a lesson is taken however many are held', async () => {
  const f = await fixture();
  try {
    const source = f.add({ type: 'stimulus', source: 'terminal', text: 'learn much' });
    for (let i = 0; i < 100; i++) f.add({ type: 'note', kind: LESSON_KIND, data: { text: `Lesson number ${i}.`, topic: `topic ${i}`, conversation: source.id, evidence: [source.id], version: 1 } });
    expect(await f.tool.run({ action: 'propose', topic: 'one more', text: 'There is room for this one too.' }, f.ctx)).toContain('Proposed lesson');
    // The notes' own time is the moment they were written, so they are read as of a little later.
    const held = lessons(readEvents(f.ctx.journal), Date.now() + 60_000);
    expect(held).toHaveLength(101);
    expect(held.at(-1)!.topic).toBe('one more');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('a lesson learned again counts the times and is held anew from then; the same conversation counts once, and the count goes into what it is merged into', () => {
  const events = keptLessons(2);
  const [one, two] = lessons(events);
  const again = (conversation: string, minutes: number, put?: true) => ev({ type: 'note', kind: LESSON_AGAIN_KIND, data: { lesson: one!.id, conversation, evidence: [conversation], ...(put ? { put } : {}) } }, at(minutes));
  const day = 24 * 60;
  // Said again in the conversation it was proposed in, it was not learned again.
  expect(lessons([...events, again(one!.conversation, 700)])[0]!.again).toBeUndefined();
  const twice = [...events, again('c1', 10 * day, true), again('c1', 10 * day + 1), again('c2', 20 * day)];
  const held = lessons(twice).find((l) => l.id === one!.id)!;
  expect(held).toMatchObject({ again: ['c1', 'c2'], put: true });
  expect(held.expiresAt).toBe(new Date(start + (20 + 90) * day * 60_000).toISOString());
  expect(lessonText(twice)).toContain('learned 3 times');
  expect(lessonText(twice)).toContain('the words alone did not help');
  const merged = lessons([...twice, ev({ type: 'note', kind: LESSON_MERGE_KIND, data: { of: [one!.id, two!.id], topic: 'both', text: 'One lesson in place of the two.' } }, at(21 * day))]);
  expect(merged).toHaveLength(1);
  expect(merged[0]).toMatchObject({ taught: 4, put: true });
});

test('the lesson tool sets down that a kept lesson was learned again, and a new one is answered with those near it', async () => {
  const f = await fixture();
  try {
    f.add({ type: 'stimulus', source: 'terminal', text: 'you sent the report before checking the figures' });
    const mark = (await f.tool.run({ action: 'propose', topic: 'reports', text: 'Check every figure against its source before sending a report.' }, f.ctx)).match(/L\w+/)![0];
    await expect(f.tool.run({ action: 'again', lesson: mark }, f.ctx)).rejects.toThrow('this conversation');
    f.add({ type: 'assistant', text: 'Noted.', toolCalls: [] });
    f.add({ type: 'generation.promoted', commit: 'b', previous: 'a' }, 'g2');
    f.add({ type: 'stimulus', source: 'terminal', text: 'another report with wrong figures' }, 'g2');
    f.ctx.gen = 'g2';
    await f.tool.run({ action: 'accept', lesson: mark }, f.ctx);
    const near = await f.tool.run({ action: 'propose', topic: 'figures', text: 'Before sending a report, check every figure in it.' }, f.ctx);
    expect(near).toContain(mark);
    expect(near).toContain('action again');
    f.add({ type: 'assistant', text: 'Sent.', toolCalls: [] });
    f.add({ type: 'generation.promoted', commit: 'c', previous: 'b' }, 'g3');
    f.add({ type: 'stimulus', source: 'terminal', text: 'the figures are wrong once more' }, 'g3');
    f.ctx.gen = 'g3';
    const said = await f.tool.run({ action: 'again', lesson: mark }, f.ctx);
    expect(said).toContain('learned 2 times');
    expect(said).toContain('a check');
    expect(lessons(readEvents(f.ctx.journal)).find((l) => l.mark === mark)!.again).toHaveLength(1);
    await expect(f.tool.run({ action: 'again', lesson: mark }, f.ctx)).rejects.toThrow('this conversation');
    const generated = f.ctx.past.known().intentions.find(i => i.text.includes(mark))!;
    f.add({ type: 'note', kind: 'memory.intention.v1', data: { origin: 'own', text: generated.text } });
    await f.tool.run({ action: 'retire', lesson: mark, basedOn: 1, why: 'Superseded' }, f.ctx);
    const open = f.ctx.past.known().intentions.filter(i => i.text === generated.text);
    expect(open.map(i => i.id)).not.toContain(generated.id);
    expect(open).toHaveLength(1);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('retire requires an accepted lesson, a reason and the version read; only the active view loses it', async () => {
  const f = await fixture();
  try {
    f.add({ type: 'stimulus', source: 'terminal', text: 'review the report format' });
    await f.tool.run({ action: 'propose', topic: 'reports', text: 'Add a cover sheet.', expected: 'Reports have covers.' }, f.ctx);
    const [proposal] = f.ctx.past.lessons().held;
    const retire = { action: 'retire', lesson: proposal!.mark, why: 'The template adds a cover automatically.' };
    await expect(f.tool.run({ ...retire, basedOn: 1 }, f.ctx)).rejects.toThrow('accepted');
    f.add({ type: 'assistant', text: 'Noted.', toolCalls: [] });
    f.add({ type: 'generation.promoted', commit: 'b', previous: 'a' }, 'g2');
    f.add({ type: 'stimulus', source: 'terminal', text: 'review another report' }, 'g2');
    f.ctx.gen = 'g2';
    await f.tool.run({ action: 'accept', lesson: retire.lesson }, f.ctx);
    const seen = f.add({ type: 'stimulus', source: 'terminal', text: 'the cover appears twice' }, 'g2');
    await f.tool.run({ action: 'check', lesson: retire.lesson, basedOn: 1, outcome: 'observed', evidence: [seen.id] }, f.ctx);
    const before = readEvents(f.ctx.journal);
    await expect(f.tool.run(retire, f.ctx)).rejects.toThrow();
    await expect(f.tool.run({ ...retire, basedOn: 1 }, f.ctx)).rejects.toThrow('stale lesson version');
    await expect(f.tool.run({ ...retire, basedOn: 2, why: '  ' }, f.ctx)).rejects.toThrow('why');
    expect(readEvents(f.ctx.journal)).toEqual(before);
    expect(lessonText(before)).toContain('accepted; v2');
    expect(await f.tool.run({ ...retire, basedOn: 2 }, f.ctx)).toContain('Retired');
    const after = readEvents(f.ctx.journal);
    expect(after.slice(0, -1)).toEqual(before);
    expect(after.at(-1)).toMatchObject({ type: 'note', kind: 'memory.lesson.retire.v1', data: { lesson: proposal!.id, basedOn: 2, why: retire.why } });
    expect(lessonText(after)).toBeNull();
    expect(f.ctx.past.lessons().held).toEqual([]);
    await expect(f.tool.run({ action: 'again', lesson: retire.lesson }, f.ctx)).rejects.toThrow('no current lesson');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('incremental replay ignores invalid retirements and cannot relearn or merge a retired id', () => {
  const events = keptLessons(2);
  const [first, other] = lessons(events);
  const lesson = first!.id;
  const retire = (basedOn: number, why = 'No longer needed.') => ev({ type: 'note', kind: LESSON_RETIRE_KIND, data: { lesson, basedOn, why } }, at(603));
  const state = lessonStart();
  const prefix: JournalEvent[] = [];
  const step = (e: JournalEvent) => {
    prefix.push(e);
    lessonStep(state, e);
    const held = lessonsOf(state.records, id => prefix.findIndex(event => event.id === id), Date.parse(e.ts));
    expect(held).toEqual(lessons(prefix));
    return held;
  };
  events.forEach(step);
  expect(step(retire(2))).toEqual([first, other]);
  expect(step(retire(1, '  '))).toEqual([first, other]);
  expect(step(retire(1))).toEqual([other]);
  expect(step(ev({ type: 'note', kind: LESSON_AGAIN_KIND, data: { lesson, conversation: 'later' } }, at(604)))).toEqual([other]);
  expect(step(ev({ type: 'note', kind: LESSON_MERGE_KIND, data: { of: [lesson, other!.id], topic: 'both', text: 'Combined.' } }, at(605)))).toEqual([other]);
});
