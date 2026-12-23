import type { EventBody } from './journal';
import { INTENTION_KIND, type IntentionData } from './known';
import { LESSON_AGAIN_KIND, timesLearned, type Lesson } from './lessons';
import type { Provider, Reply } from './provider';
import { cutReason } from './quiet';
type Usage = NonNullable<Reply['usage']>;

// A lesson learned again.
//
// Each stretch says what it taught in words of its own, and a lesson was new unless its topic was
// that of a held one, letter for letter. One individual set down eleven lessons in five days on
// one mistake, kept nearly all of them, and made it again with all of them before it. A twelfth
// tells it nothing. What the eleventh shows is that telling itself does not help here.
//
// So a new lesson is first held against those there are, by a small request of its own that is not
// shown the stretch: would following one of them have done? Then that one is counted instead, and
// if the agent had already kept it when it went wrong again, it is given, once, the thing to do
// that words are not: a check, a tool that refuses, a change to its body.

/** The note of that request: `{ episode, same, usage? }`. */
export const LESSON_WEIGHED_KIND = 'memory.lesson.weighed.v1';

const SYSTEM = [
  'An agent writes down lessons: what it will do differently next time. You are given one new lesson and those it holds, each with its mark.',
  'Say whether the new one warns of a mistake that one it holds already warns of: had the agent followed the held one, it would not have made this mistake. '
  + 'Other words, another example, another occasion, or a further word on what to do instead make no difference. '
  + 'Being about the same person, project or tool is not enough: where the mistake is another, it is new.',
  'Answer one line and nothing else:\n1: <mark>\nor\n1: new',
].join('\n');

/** The held lesson that already asks for what the new one does, if there is one. A request that fails finds none: a lesson kept twice costs little. */
export async function heldAlready(provider: Provider, lesson: { topic: string; text: string }, held: readonly Lesson[], signal?: AbortSignal): Promise<{ lesson?: Lesson; asked: boolean; usage?: Usage }> {
  if (held.length === 0) return { asked: false };
  try {
    const reply = await provider([
      { role: 'system', content: SYSTEM },
      { role: 'user', content: `The new lesson:\n1. ${lesson.topic}: ${lesson.text}\n\nThose it holds:\n${held.map((l) => `${l.mark} ${l.topic}: ${l.text}`).join('\n')}` },
    ], [], signal && { signal });
    const mark = reply.toolCalls.length > 0 || cutReason(reply) !== null ? undefined : /^\s*1\s*[:.)-]\s*`?(L[0-9a-zA-Z]+)/m.exec(reply.text)?.[1];
    const found = held.find((l) => l.mark === mark);
    return { asked: true, ...(found ? { lesson: found } : {}), ...(reply.usage ? { usage: reply.usage } : {}) };
  } catch {
    return { asked: true };
  }
}

/** What is set down when `lesson` was learned again in `conversation`, which began at `since`. */
export function learnedAgain(lesson: Lesson, said: { text?: string; conversation: string; since: string; evidence: string[]; by?: 'sleep' }): EventBody[] {
  // The conversation that taught it, told a second time, is not a second time.
  if (said.conversation === lesson.conversation || lesson.again?.includes(said.conversation)) return [];
  // Words did not help only where they were already kept when it went wrong.
  const put = lesson.accepted !== undefined && lesson.accepted.at <= said.since && lesson.put !== true;
  const { since: _, ...data } = said;
  const out: EventBody[] = [{ type: 'note', kind: LESSON_AGAIN_KIND, data: { lesson: lesson.id, ...data, ...(put ? { put } : {}) } }];
  if (put) out.push({ type: 'note', kind: INTENTION_KIND, data: { text: instead(lesson, said.evidence[0]!), origin: 'own' } satisfies IntentionData });
  return out;
}

const instead = (lesson: Lesson, event: string): string =>
  `Put something in place of a lesson that words did not teach me: "${lesson.text}" (${lesson.mark}). I have learned it ${timesLearned(lesson) + 1} times, the last with it already before me (\`open\` ${event} shows it). `
  + 'Find what lets it happen, and change that: a check that runs before the act, a tool that refuses or does it right, a wake or a message that should not come, a change to my body offered to my species if others would go wrong the same way. '
  + 'Another lesson or another rule in my soul is not it. If nothing but words can do it, say why and call this done.';
