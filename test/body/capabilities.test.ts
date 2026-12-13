import { expect, test } from 'bun:test';
import { CAPABILITIES, CORE, ORDINARY, having, type Kind } from '../../body/capabilities';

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
