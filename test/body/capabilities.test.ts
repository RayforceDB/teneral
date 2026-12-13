import { expect, test } from 'bun:test';
import { CAPABILITIES, CORE, ORDINARY, assembled, having, type Kind } from '../../body/capabilities';

const tools = (...names: string[]) => names.map((name) => ({ spec: { name } }));
const names = (list: { spec: { name: string } }[]) => list.map((t) => t.spec.name);

test('an ordinary individual has every tool, in the order given, one it gave itself included', () => {
  const all = tools('read', 'bash', 'mutate', 'withdraw_reminder', 'kit', 'script');
  expect(having(all, ORDINARY)).toEqual(all);
});

test('an open kind lacks the tools of what is off and keeps a tool nobody named', () => {
  const steady: Kind = { closed: false, off: new Set(['self-change']) };
  expect(names(having(tools('read', 'bash', 'mutate', 'update', 'measure', 'withdraw_reminder'), steady))).toEqual(['read', 'bash', 'withdraw_reminder']);
});

test('a closed kind has the core and what is on, and no tool nobody named', () => {
  const tutor: Kind = { closed: true, off: new Set(Object.keys(CAPABILITIES)) };
  expect(names(having(tools('read', 'chat_reply', 'bash', 'script', 'kit', 'mutate', 'withdraw_reminder'), tutor))).toEqual(['read', 'chat_reply']);
});

test('no tool is named twice, by two capabilities or by one and the core', () => {
  const named = [...CORE, ...Object.values(CAPABILITIES).flatMap((c) => c.tools)];
  expect(named.filter((name, i) => named.indexOf(name) !== i)).toEqual([]);
});

const marked = ['A', '', '<!-- capability: commands -->', 'B', '', 'B2', '<!-- /capability -->', '', 'C', ''].join('\n');

test('for an ordinary individual the marks vanish and nothing else changes', () => {
  expect(assembled(marked, ORDINARY)).toBe('A\n\nB\n\nB2\n\nC\n');
});

test('a block of what is off goes with the blank line after it', () => {
  expect(assembled(marked, { closed: false, off: new Set(['commands']) })).toBe('A\n\nC\n');
});

test('an ordinary individual that broke its marks still has a prompt', () => {
  // Its prompt is its own to edit, and a turn cannot run without one.
  expect(assembled('A\n<!-- capability: commands -->\nB', ORDINARY)).toBe('A\nB');
});

test('a kind with something off refuses marks that do not pair', () => {
  const steady = { closed: false, off: new Set(['self-change']) };
  expect(() => assembled('A\n<!-- capability: commands -->\nB', steady)).toThrow('is not closed');
  expect(() => assembled('<!-- capability: commands -->\n<!-- capability: kits -->\n<!-- /capability -->', steady)).toThrow('opens inside');
});

test('a block of a capability the species does not know is kept by an open kind and dropped by a closed one', () => {
  const text = 'A\n\n<!-- capability: telepathy -->\nB\n<!-- /capability -->\n\nC';
  expect(assembled(text, { closed: false, off: new Set(['kits']) })).toBe('A\n\nB\n\nC');
  expect(assembled(text, { closed: true, off: new Set() })).toBe('A\n\nC');
});
