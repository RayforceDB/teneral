import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { nearest, type Held } from './identity';
import type { ChatMessage, Provider, Reply } from './provider';
import { ownWords } from './owned';
import { cutReason } from './quiet';
type Usage = NonNullable<Reply['usage']>;

// The rules an agent carries, held against its owner's word.
//
// What the owner says is kept as a fact. But a fact stands beside what the agent already carries
// into every request: the rules it wrote into its soul, and what its kits say of how they are to
// be used. When the owner changes how something is done, the old rule stays where it was, and the
// agent follows whichever it reads first. One individual held, rightly, that its owner let it
// merge its own work; seven minutes later it wrote into its soul that a refusal goes to an
// operator, and the next day did that, and its owner had to say it again. Nothing was forgotten:
// two rules stood, and nobody had put them side by side.
//
// So they are put side by side at the two moments it can happen. When a memory brings a new word
// of the owner's, a small request of its own holds it against everything carried (`against`),
// and what goes the other way is set before the agent as a thing to put right. And when the agent
// changes its soul, it is shown at once the owner's newest words and those near what it wrote (`wordsBeside`): no
// model is asked for that.

/** The note that new words of the owner's were held against what is carried: `{ episode, found, usage? }`. Not written when the request failed. */
export const AGAINST_KIND = 'memory.against.v1';

/** A passage found to go against a word of the owner's. */
export interface Found { word: string; passage: string }

/** One line of what the agent carries: `where` is a file of its soul or the name of a kit. */
export interface Passage { mark: string; where: string; kit: boolean; text: string }
/** A passage that goes against the owner's word numbered `said`, and how it should read. */
export interface Conflict { said: number; passage: Passage; now: string }

/** A shorter line is no rule. */
const PASSAGE_MIN = 16;
const PASSAGE_CHARS = 600;
/** The most that is put into one request, the soul first. */
const CARRIED_CHARS = 40_000;
const NOW_CHARS = 300;

/** The lines of the soul and of what the kits say, without headings. A file that cannot be read is passed over: `loadSoul` names it to the agent. */
export function passagesOf(soulDir: string, kits: readonly { name: string; prompt: string }[]): Passage[] {
  const files = existsSync(soulDir) ? readdirSync(soulDir).filter((name) => name.endsWith('.md')).sort() : [];
  const texts = [
    ...files.flatMap((where) => { try { return [{ where, kit: false, text: readFileSync(join(soulDir, where), 'utf8') }]; } catch { return []; } }),
    ...kits.map((kit) => ({ where: kit.name, kit: true, text: kit.prompt })),
  ];
  const out: Passage[] = [];
  let chars = 0;
  for (const { where, kit, text } of texts) for (const line of text.split('\n')) {
    if (/^\s*#/.test(line)) continue;
    const said = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim().slice(0, PASSAGE_CHARS);
    if (said.length < PASSAGE_MIN) continue;
    chars += said.length;
    if (chars > CARRIED_CHARS) return out;
    out.push({ mark: `S${out.length + 1}`, where, kit, text: said });
  }
  return out;
}

/** A word of the owner's as the agent noted it, and what they wrote in the message it was noted from (`ownMessage`). */
export interface Word { text: string; message: string }
const MESSAGE_CHARS = 4_000;
/** A quote of fewer words is the sender's own way of putting it. */
const QUOTED_WORDS = 5;
/** A line that opens a fenced block, as Zulip reads one (zerver/lib/markdown/fenced_code.py, FENCE_RE): the fence, and the word after it. */
const FENCE = /^(~{3,}|`{3,})[ \t]*(?:\{?\.?([a-zA-Z0-9_+-.\/#]+)[ \t]*(?:[^ \t~`][^~`]*)?\}?)?$/;
/**
 * One message without the quote blocks in it, each left as […]. As Zulip reads them: only a line that is the opening fence
 * again closes a block, so a longer or a shorter one does not; within a quote or a spoiler another fence opens a block of its
 * own, within code nothing does; and a block left open runs to the end of the message, and no further.
 */
function unquoted(message: string): string {
  const out: string[] = [];
  const open: { fence: string; code: boolean }[] = [];
  /** How many blocks were open when the outermost quote opened; -1 outside one. */
  let quoteAt = -1;
  for (const line of message.split('\n')) {
    const top = open.at(-1);
    const fence = top?.code ? null : FENCE.exec(line);
    if (top !== undefined && line.trimEnd() === top.fence) {
      open.pop();
      if (open.length === quoteAt) { quoteAt = -1; continue; }
    } else if (fence !== null) {
      const word = fence[2]?.toLowerCase();
      open.push({ fence: fence[1]!, code: word !== 'quote' && word !== 'quoted' && word !== 'spoiler' });
      if (quoteAt === -1 && (word === 'quote' || word === 'quoted')) { quoteAt = open.length - 1; out.push('[…]'); }
    }
    if (quoteAt === -1) out.push(line);
  }
  return out.join('\n');
}
/**
 * What the owner wrote of their own in a stimulus, '' for one that is not theirs: their lines alone (`ownWords`), and of those
 * not a sentence they quote, which is somebody else's, whoever passes it on. Each message is read alone: a quote one of them
 * leaves open, or a quotation mark, does not reach into the next.
 */
export const ownMessage = (stimulus: { source?: unknown; text?: unknown }): string => ownWords(stimulus).map((said) => unquoted(said)
  .replace(/^[ \t]*>.*$/gm, '[…]')
  .replace(/"[^"\n]*"|“[^”]*”|«[^»]*»/g, (quote) => (quote.trim().split(/\s+/).length < QUOTED_WORDS ? quote : '[…]'))).join('\n').slice(0, MESSAGE_CHARS);

const SYSTEM = [
  'You compare what an agent\'s owner has just said with the rules the agent carries. You do not judge whether either is wise.',
  'A word is what the agent noted, and beside it stands the message it was noted from, with what the message quotes left out as […]. The note may be wrong. '
  + 'So say first for every word whether the owner says it in that message, themselves and in earnest, in whatever language: not when they pass on what somebody else said, ask about it, or speak of something else.',
  'Then name each carried rule that would now make the agent act against the owner\'s word: it forbids what the owner allowed, allows what the owner forbade, or sends elsewhere what the owner gave to the agent. '
  + 'Take the rules one by one, and for each think of a case it speaks of: would following it do other than the owner said? A word about a whole matter reaches every rule within that matter, whatever words the rule uses. '
  + 'Where the owner gave a decision to the agent, every rule that takes that decision to somebody else, or has the agent ask or wait for them first, goes against it. '
  + 'Left out are a rule that is only about the same subject, one that already bends to the owner\'s word, and one for another project or person than the word is about.',
  // Asked only for those that go against it, a model says "None" at a glance; asked for a verdict alone, it missed a rule that
  // takes the decision elsewhere in half the tries. So it says first what the rule has the agent do.
  'Answer one line for every word, in order: W<number of the word>: yes, or W<number of the word>: no',
  'then one line for every rule, in order, and nothing else:',
  '<mark of the rule>: <what it has the agent do, or whom it has decide, in a few words> - fine',
  'or, for a rule that goes against a word:',
  '<mark of the rule>: <the same> - against <number of the word> => <how the rule should read, in one sentence, changing no more than the word asks>',
].join('\n');

/** The conflicts in a reply. A line not in form, naming a word or a passage that was not shown, or a word the reply does not say is the owner's, is passed over. */
export function conflictsIn(reply: string, words: number, passages: readonly Passage[]): Conflict[] {
  const out: Conflict[] = [];
  const theirs = new Set([...reply.matchAll(/^\s*`?W(\d+)`?\s*:\s*yes\b/gim)].map((m) => Number(m[1]) - 1));
  for (const line of reply.split('\n')) {
    const m = /^\s*`?(S\d+)`?\s*:.*?\bagainst\s+(\d+)\s*=>\s*(.+)$/.exec(line);
    const said = Number(m?.[2]) - 1;
    const passage = passages.find((one) => one.mark === m?.[1]);
    if (m === null || passage === undefined || said < 0 || said >= words || !theirs.has(said) || out.some((one) => one.passage === passage)) continue;
    out.push({ said, passage, now: m[3]!.trim().slice(0, NOW_CHARS) });
  }
  return out;
}

/** Holds the owner's new `words` against the `passages` carried. A request that fails finds nothing: the word is kept as a fact all the same. */
export async function against(provider: Provider, words: readonly Word[], passages: readonly Passage[], signal?: AbortSignal): Promise<{ conflicts: Conflict[]; asked: boolean; usage?: Usage }> {
  if (words.length === 0 || passages.length === 0) return { conflicts: [], asked: false };
  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `The owner's word:\n${words.map((word, i) => `${i + 1}. ${word.text}\nThe message: ${JSON.stringify(word.message)}`).join('\n')}\n\nWhat the agent carries:\n${passages.map((one) => `${one.mark} (${one.kit ? `the kit ${one.where}` : one.where}) ${one.text}`).join('\n')}` },
  ];
  try {
    const reply = await provider(messages, [], signal && { signal });
    const usage = reply.usage ? { usage: reply.usage } : {};
    return { conflicts: reply.toolCalls.length > 0 || cutReason(reply) !== null ? [] : conflictsIn(reply.text, words.length, passages), asked: true, ...usage };
  } catch {
    return { conflicts: [], asked: false };
  }
}

/** What is set before the agent of the passages that go against one word of its owner's; `event` leads to where it was said. */
export function putRight(word: string, event: string, conflicts: readonly Conflict[]): string {
  return [
    `Bring what you carry in line with your owner's word: "${word}" (\`open\` ${event} shows it as it was said).`,
    ...conflicts.map(({ passage, now }) => `- ${passage.kit ? `the kit ${passage.where}` : passage.where} says "${passage.text}" It could read: ${now}`),
    `Read their words first: they decide, not how it is put here, and what already agrees with them stays.${conflicts.some(({ passage }) => !passage.kit) ? ' Your soul you edit yourself.' : ''}`
    + (conflicts.some(({ passage }) => passage.kit) ? ' A kit advises and your owner decides: their word holds now, so say in your soul how it is, and offer the change to the kit if it would serve others too.' : ''),
  ].join('\n');
}

/** How many of the owner's newest words are shown beside a change to the soul. */
const WORDS_NEWEST = 12;
/**
 * The owner's words a rule about to be carried is to be read beside: those near any line of it, and the newest, in the order
 * they were said. The newest whether or not they share a word with it. A rule goes against what was said lately, and it does
 * so in words of its own: "a refusal goes to the operator" shares none with "merges are yours". Tried on one individual's 34
 * changes to its soul, nearness alone showed the word that mattered at neither of the two that went wrong.
 */
export function wordsBeside(text: string, held: Held[]): Held[] {
  const shown = new Set(held.slice(-WORDS_NEWEST).map((one) => one.mark));
  // Each line is weighed alone: a long file is near everything.
  for (const line of text.split('\n')) for (const one of nearest(line, held)) shown.add(one.mark);
  return held.filter((one) => shown.has(one.mark));
}
