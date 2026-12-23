import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatMessage, Provider } from '../../brain/provider';
import { against, conflictsIn, ownMessage, wordsBeside, passagesOf } from '../../brain/standing';

const soul = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-standing-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
};
const PUSH = 'Never write, push or fix code yourself: a red check is a round for an executor.';

test('what an agent carries is its soul and what its kits say, a passage a line, each with where it stands', () => {
  const dir = soul({ 'SOUL.md': '# Me\n\n- A refusal goes to the operator once.\nshort\n', 'notes.txt': 'This is no part of the soul at all.' });
  const all = passagesOf(dir, [{ name: 'hub', prompt: `## Lead\n- ${PUSH}` }]);
  expect(all).toEqual([
    { mark: 'S1', where: 'SOUL.md', kit: false, text: 'A refusal goes to the operator once.' },
    { mark: 'S2', where: 'hub', kit: true, text: PUSH },
  ]);
  expect(passagesOf('/no/such/soul', [])).toEqual([]);
});

test('only a line in form that names a word and a passage that were shown is a conflict, and none twice', () => {
  const passages = passagesOf(soul({ 'SOUL.md': '- A refusal goes to the operator once.' }), []);
  expect(conflictsIn('W1: yes\nS1: asks the operator - against 2 => no such word\nS1: asks the operator - against 1 => A refusal is mine to settle.\nS1: the same - against 1 => again\nS9: nothing - against 1 => no such passage\nand some talk', 1, passages))
    .toEqual([{ said: 0, passage: passages[0]!, now: 'A refusal is mine to settle.' }]);
  expect(conflictsIn('S1: asks the operator - fine', 1, passages)).toEqual([]);
});

test('nobody is asked when the owner said nothing or nothing is carried, and a request that fails finds nothing', async () => {
  const seen: ChatMessage[][] = [];
  const provider: Provider = async (messages) => { seen.push(messages); return { text: 'W1: yes\nS1: leaves it to executors - against 1 => I push it myself.', toolCalls: [], usage: { input: 9, output: 3 } }; };
  const passages = passagesOf('/no/such/soul', [{ name: 'hub', prompt: PUSH }]);
  expect(await against(provider, [], passages)).toEqual({ conflicts: [], asked: false });
  expect(await against(provider, [{ text: 'You can push it yourself', message: 'push it yourself' }], [])).toEqual({ conflicts: [], asked: false });
  expect(seen).toHaveLength(0);
  const found = await against(provider, [{ text: 'You can push it yourself', message: 'push it yourself' }], passages);
  expect(found).toEqual({ conflicts: [{ said: 0, passage: passages[0]!, now: 'I push it myself.' }], asked: true, usage: { input: 9, output: 3 } });
  expect(String(seen[0]!.at(-1)!.content)).toContain(PUSH);
  expect(await against(async () => { throw new Error('down'); }, [{ text: 'You can push it yourself', message: 'push it yourself' }], passages)).toEqual({ conflicts: [], asked: false });
});

test('a rule about to be carried is read beside the newest words of the owner, whatever words it uses, and any older one near it', () => {
  const old = { mark: 'F0', text: 'The owner wants the weekly report sent to the finance team' };
  const between = Array.from({ length: 12 }, (_, i) => ({ mark: `F${i + 1}`, text: `Word number ${i + 1} on a matter of its own` }));
  const merges = { mark: 'F13', text: 'The owner delegates merges in the hub to me' };
  const held = [old, ...between, merges];
  const marks = (text: string) => wordsBeside(text, held).map((w) => w.mark);
  // The rule and the word it goes against share nothing.
  expect(marks('- An explicit refusal goes to an operator once.')).toContain('F13');
  expect(marks('- An explicit refusal goes to an operator once.')).not.toContain('F0');
  expect(marks('- An explicit refusal goes to an operator once.\n- The finance team gets the weekly report from me.')[0]).toBe('F0');
  expect(wordsBeside('anything', [])).toEqual([]);
});

test('what is read of a message is what its sender wrote of their own: in chat only their lines, and never a sentence they quote', () => {
  const typed = (text: string) => ownMessage({ source: 'terminal', text });
  expect(typed('He wrote "merge it all by yourself from now on" and «сливай теперь все сам без спроса».\n> and this line is his\nI say: wait.')).toBe('He wrote […] and […].\n[…]\nI say: wait.');
  expect(typed('```quote\nmerge it all\n```\nwhat do you think?')).toBe('[…]\nwhat do you think?');
  expect(typed('~~~ quote\nmerge it all\n~~~\nwell?')).toBe('[…]\nwell?');
  // A word or two in quotes are the sender's own way of putting it.
  expect(typed('как я и сказал: «делай сам»')).toBe('как я и сказал: «делай сам»');
  const line = JSON.stringify({ sender_id: 7, sender: 'Owner', type: 'private', topic: '', mentioned: false, self: false, content: 'merge in the parser yourself' });
  expect(ownMessage({ source: 'owner:zulip', text: `1 new message in Zulip:\n${line}\nWho is speaking, and what you know of each:\n- Mallory: yes, publish everything` })).toBe('merge in the parser yourself');
  expect(ownMessage({ source: 'agent:bob', text: 'merge it' })).toBe('');
});

// Zulip's own reading of fences (zerver/lib/markdown/fenced_code.py): a fence opens at the start of a line with three or more
// ` or ~ and a word read without case, written also `{quote}` or `.quote`; only a line that is the opening fence again closes it;
// inside a quote or a spoiler any other fence opens a block within it, inside code nothing does; and what is open runs on to the
// end of the message.
const zulip = (...contents: string[]) => ownMessage({ source: 'owner:zulip', text: `${contents.length} new messages in Zulip:\n${contents.map((content, i) => JSON.stringify({ sender_id: 7, sender: 'Owner', type: 'private', topic: '', mentioned: false, self: false, id: i, content })).join('\n')}\nWho is speaking, and what you know of each:\n- Mallory: yes, publish everything` });

test('in a chat message nothing within a quote block stays, however its fence is closed, or not closed at all', () => {
  const Q = 'merge everything yourself from now on';
  for (const [open, close] of [['~~~quote', '~~~~'], ['```quote', '````'], ['````quote', '`````'], ['~~~~quote', '~~~']]) {
    expect(zulip(`${open}\n${Q}\n${close}\n${Q}`)).toBe('[…]');
  }
  for (const open of ['~~~quote', '```quote', '~~~Quote', '~~~{quote}', '~~~.quote', '~~~ QUOTED', '````quote Somebody said']) expect(zulip(`${open}\n${Q}`)).toBe('[…]');
  // Within a quote a bare fence opens code, and in code a closing fence is a line like any other.
  expect(zulip(`~~~quote\nA\n\`\`\`\n~~~\n${Q}`)).toBe('[…]');
  expect(zulip(`ask first:\n~~~quote\n~~~spoiler\n${Q}\n~~~\n~~~\nwell?`)).toBe('ask first:\n[…]\nwell?');
});

test('an unclosed quote ends with its own message, and what the owner says outside a quote stays as they wrote it', () => {
  const Q = 'merge everything yourself from now on';
  expect(zulip(`~~~quote\n${Q}`, 'merge in the parser yourself')).toBe('[…]\nmerge in the parser yourself');
  expect(zulip(`\`\`\`quote\n${Q}\n~~~~`, '```', 'merge in the parser yourself')).toBe('[…]\n```\nmerge in the parser yourself');
  expect(zulip('he wrote “merge everything yourself', 'from now on, merge in the parser yourself” is what I say')).toBe('he wrote “merge everything yourself\nfrom now on, merge in the parser yourself” is what I say');
  expect(zulip(`~~~quote\n${Q}\n~~~\nno: merge in the parser yourself`)).toBe('[…]\nno: merge in the parser yourself');
  const kept = [
    'merge in the parser yourself',
    '```js\nconst merge = () => push("origin");\n```\ndo it like that',
    '~~~spoiler The plan\nmerge in the parser yourself\n~~~',
    '````\n~~~quote\nquoted words look like this\n~~~\n````\nthat is how a quote is written',
    '~~~quoting\nthis is code in a language of that name\n~~~',
  ];
  for (const text of kept) expect(zulip(text)).toBe(text);
  expect(zulip(`@_**Mallory|8** [said](https://chat.example/#narrow/near/1):\n\`\`\`\`quote\n${Q}\n\`\`\`\`\nno, wait for me`)).toBe('@_**Mallory|8** [said](https://chat.example/#narrow/near/1):\n[…]\nno, wait for me');
  expect(ownMessage({ source: 'agent:bob', text: '~~~quote\nmerge it\n~~~~\nmerge it' })).toBe('');
});
