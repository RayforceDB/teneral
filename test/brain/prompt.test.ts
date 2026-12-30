import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HELD, INERT } from '../../immune/protected';
import { SECTIONS } from '../../species/offer';
import { TOOLS } from '../../body/tools';
import { CAPABILITIES, ORDINARY, assembled } from '../../body/capabilities';

const root = join(import.meta.dir, '..', '..');
const core = readFileSync(join(root, 'brain/prompt.md'), 'utf8');
const manual = readFileSync(join(root, 'brain/manual.md'), 'utf8');

// Check references and machine contracts, not a particular literary rendering of the rules.
// Behaviour (birth, agenda, permissions, lessons) is exercised by its own tests.
test('the prompt and manual point to existing source files', () => {
  const paths = [...`${core}\n${manual}`.matchAll(/`((?:brain|body|heart|stem|immune|species|keeper)\/[a-zA-Z0-9_./-]+\.(?:ts|md))`/g)].map(m => m[1]!);
  expect(paths.length).toBeGreaterThan(10);
  for (const path of new Set(paths)) expect(existsSync(join(root, path)), path).toBe(true);
});

test('the documentation names the protected exception, inert paths and offer fields from code', () => {
  for (const path of [...HELD, ...INERT]) expect(`${core}\n${manual}`).toContain(`\`${path}\``);
  for (const section of SECTIONS) expect(manual).toContain(`\`${section}\``);
});

test('the manual documents the environment supplied at startup', () => {
  for (const name of ['GEN', 'JOURNAL', 'WORKSPACE', 'SOUL', 'PEERS', 'INBOX', 'OWNER', 'ID', 'BASE_URL', 'API_KEY', 'MODEL', 'PROVIDER', 'AUTH']) {
    expect(manual).toContain(`\`TENERAL_${name}\``);
  }
});

test('every request stays within the reviewed instruction and tool description budgets', () => {
  expect(TOOLS.filter(tool => JSON.stringify(tool.spec).length > 2_000).map(tool => tool.spec.name)).toEqual([]);
  // Revisit this budget when adding capabilities, without pinning the prose itself.
  // What is sent, not the file: the lines that mark the blocks of a capability are no part of a request.
  expect(assembled(core, ORDINARY).length).toBeLessThanOrEqual(20_000);
  expect(JSON.stringify(TOOLS.map(tool => tool.spec)).length).toBeLessThanOrEqual(Math.floor(33_400 * 1.05));
});

test('the prompt says what makes a tool rather than a skill, that equipment belongs in a kit, and that a kit others would use is offered unasked', () => {
  // The sign for a tool of one's own, and not a list of kinds a model would take for a limit.
  expect(core).toContain('whose result you could write down before you see the data');
  expect(core).toContain('write its tool first');
  expect(core).toContain('it belongs in a kit, not in a temporary place');
  expect(core).toContain("you offer to the species' kit repository as soon as it works, without waiting to be asked");
  expect(manual).toContain('## Kits of your own');
});

test('the prompt keeps the agent\'s measures in its sight: where to see them, when they are told, how one is made and tied to a task', () => {
  expect(core).toContain('`measure` with `list` shows them all');
  expect(core).toContain('counted from your journal at every look ahead, told to you when one turns bad or grows much worse');
  expect(core).toContain('`measure` with `add` makes one');
  expect(core).toContain('it is done when the measure says so, not when you close it');
  expect(TOOLS.map(tool => tool.spec.name)).toContain('measure');
  // That everything of its own working goes through them was said nowhere, and was forgotten by whoever changed the body.
  expect(core).toContain('are the one place where you hear how you work');
  expect(manual).toContain('## How you hear how you work');
});

test('every tool the agent would not find by its work alone is named in the prompt', () => {
  // A tool's description says how to call it; the prompt is where the agent learns that it has one and when it serves.
  for (const name of ['measure', 'lesson', 'skill', 'skill_search', 'schedule', 'subagent', 'script', 'kit', 'update', 'mutate', 'jobs', 'recall', 'open', 'events', 'timeline', 'work', 'intend', 'done', 'allowed',
    'know', 'contact', 'community', 'about', 'outdated', 'forget', 'chat_reply', 'chat_send', 'chat_react', 'chat_edit', 'chat_history', 'chat_lookup', 'chat_fetch', 'chat_places', 'chat_attention', 'send', 'look']) {
    expect([name, core.includes(`\`${name}\``)]).toEqual([name, true]);
  }
});

test('the prompt asks for no account of what was done, and says the reasons to speak that are not a result', () => {
  // A line told of each thing done, asked for here from 11 to 23 December 2026, became 97 messages to one owner in a day, one of them a question.
  expect(core).toContain('You owe nobody an account of your day');
  expect(core).not.toContain('you tell them when it is done');
  // "Would be caught unaware" stood here first: a model took every change somebody could see for that, six times in six.
  expect(core).toContain('is done, merged or live is not by itself a reason to write');
  expect(core).toContain('your silence would cost someone');
  expect(core).toContain('What you were asked for is another matter: that you answer when it is done');
  expect(core).toContain('none of it needs a mention or a result to bring');
});

test('the prompt says once that what is the agent\'s own waits for no permission', () => {
  expect(core).toContain('Your body, your equipment and what you offer wait for nobody\'s leave.');
});

test('mending itself does not take the place of the work the agent took on', () => {
  expect(core).toContain('What you took on for your owner and for others comes first');
  // Nor of what its own time is for: one measure or another is always bad, and mending came first in every look.
  expect(core).toContain('mend it where it keeps you from a goal, somebody felt it or it grew worse');
});

test('the prompt says what a worker of another kind is for, and what becomes of workers after a restart and after a promotion', () => {
  expect(core).toContain('a worker of another kind, a coding agent somebody else makes');
  expect(core).toContain('a second opinion');
  expect(manual).toContain('After a restart on the same generation your own workers go on or wait for a place; after a promotion they have stopped');
});

test('what is missing from a kit that exists is a new version of that kit, and a kit of its own is for what no kit is about', () => {
  expect(core).toContain('What is missing from a kit that is about the same thing is a new version of that kit, not a kit beside it.');
  expect(core).toContain('Where no kit is about it, build it as a kit of your own, and offer it when others would use it too.');
});

test('the prompt of an ordinary individual is the file without its mark lines, and each block is of a known capability', () => {
  const marks = core.split('\n').filter((line) => line.startsWith('<!--'));
  expect(marks.length).toBeGreaterThan(0);
  for (const mark of marks) expect(mark === '<!-- /capability -->' || Object.keys(CAPABILITIES).some((name) => mark === `<!-- capability: ${name} -->`), mark).toBe(true);
  expect(assembled(core, ORDINARY)).toBe(core.split('\n').filter((line) => !line.startsWith('<!--')).join('\n'));
});

test('the prompt of an individual that lacks a capability is without the blocks that were that capability\'s own', () => {
  // The sentences that still name its tools lie in paragraphs that speak of two things at once: those are untangled one at a time, each with the owner's word.
  const without = assembled(core, { closed: false, off: new Set(['self-change', 'commands', 'kits']) });
  expect(without).not.toContain('## Changing yourself');
  expect(without).not.toContain('`bash` has no deadline');
  expect(without).not.toContain('`subagent` starts a worker');
  expect(without).not.toContain('teneral-kits');
  expect(without).toContain('## Memory and continuing work');
  expect(without).toContain('## People and chats');
});
