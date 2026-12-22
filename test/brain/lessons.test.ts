import { afterEach, expect, test } from 'bun:test';
import { openCommunity } from '../../body/community';
import { appendEvent, readEvents, type EventBody, type JournalEvent } from '../../brain/journal';
import { episodes } from '../../brain/episodes';
import { buildMessages } from '../../brain/memory';
import { lessons, lessonText, LESSON_KIND, LESSON_ACCEPT_KIND } from '../../brain/lessons';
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

test('the lessons a turn is shown are chosen by what was said, and stay the same through its steps', () => {
  // A lesson about the foreground, kept by a later conversation in another generation.
  const first = ev({ type: 'stimulus', source: 'terminal', text: 'fix foreground mutation' }, at());
  const proposed = proposal([first, ev({ type: 'assistant', text: 'done', toolCalls: [] }, at(1))]);
  const lesson = proposed.at(-1)!;
  const kept = [
    ...proposed,
    ev({ type: 'generation.promoted', commit: 'b', previous: 'a' }, at(600), 'g2'),
    ev({ type: 'stimulus', source: 'terminal', text: 'keep it' }, at(601), 'g2'),
    ev({ type: 'note', kind: LESSON_ACCEPT_KIND, data: { lesson: lesson.id, basedOn: 1 } }, at(602), 'g2'),
    ev({ type: 'assistant', text: 'kept', toolCalls: [] }, at(603), 'g2'),
    // Enough of other things since, that the word is no longer among what the agent was lately at.
    ...Array.from({ length: 40 }, (_, i) => ev({ type: 'assistant', text: `other work ${i}`, toolCalls: [] }, at(700 + i), 'g2')),
  ];
  expect(lessons(kept)[0]!.accepted).toBeDefined();
  // A turn about something else, in which a step happens to name the lesson's topic.
  const said = ev({ type: 'stimulus', source: 'terminal', text: 'please tidy the docs directory' }, at(2000), 'g2');
  const step = (n: number, command: string): JournalEvent[] => [
    ev({ type: 'assistant', text: '', toolCalls: [{ id: `c${n}`, name: 'bash', args: { command } }] }, at(2000 + n), 'g2'),
    ev({ type: 'tool.intent', callId: `c${n}`, name: 'bash', args: { command } }, at(2000 + n), 'g2'),
    ev({ type: 'tool.result', callId: `c${n}`, ok: true, output: 'ok' }, at(2000 + n), 'g2'),
  ];
  const rounds = [[...kept, said], [...kept, said, ...step(1, 'ls docs')], [...kept, said, ...step(1, 'ls docs'), ...step(2, 'grep -r foreground docs')]];
  const shown = rounds.map((events) => lessonText(events));
  // What stands before the conversation in a request does not change from one step to the next: a provider keeps what it read.
  expect(shown[1]).toBe(shown[0]);
  expect(shown[2]).toBe(shown[0]);
  expect(shown[0]).toBeNull();
  // Said to the agent, the same word brings the lesson, and it stays while the turn goes on.
  const asked = ev({ type: 'stimulus', source: 'terminal', text: 'now the foreground handling' }, at(2100), 'g2');
  const next = [...rounds[2]!, ev({ type: 'assistant', text: 'tidied', toolCalls: [] }, at(2003), 'g2'), asked];
  expect(lessonText(next)).toContain('Abort a running foreground turn');
  expect(lessonText([...next, ...step(3, 'ls')])).toBe(lessonText(next));
  // And what the steps before it were about still counts: the turn begins where the work stood.
  const after = [...rounds[2]!, ev({ type: 'assistant', text: 'tidied', toolCalls: [] }, at(2003), 'g2'), ev({ type: 'stimulus', source: 'terminal', text: 'go on' }, at(2004), 'g2')];
  expect(lessonText(after)).toContain('Abort a running foreground turn');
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
