import { putAll } from './agenda';
import { policyRefusal } from './formation';
import type { EventBody, Usage } from './journal';
import { LESSON_MERGE_KIND, type Lesson } from './lessons';
import { MEMORY_MARK } from './logbook';
import type { ChatMessage } from './provider';
import { unfinished } from './quiet';
import type { SleepDeps } from './sleep';

// The same lesson is learned again and again: each stretch is asked what it taught with no thought
// of the others, and says it in new words. Of one individual's first 64 lessons about a fifth told
// it how to speak to its owner. Side by side they take the room of others and hide that this one
// was taught many times. So at rest, whenever enough new ones are kept, the agent is shown all it
// keeps and asked which say the same. Each such group becomes one lesson in their place.
//
// Nothing is lost by it: the lessons it was made of stay in the journal, and the note names them.
// And nothing is learned by it: the new one lasts no longer than the longest of its own.

/** The note that lessons were looked over: `asked`, the ids of those that were shown. */
export const LOOKED_KIND = 'memory.lesson.looked.v1';
/** They are looked over when this many are kept that were not there the last time. */
export const LESSONS_AGAIN = 12;
/** The most of them that is shown at once, the newest. */
const SHOWN_CHARS = 60_000;
const TEXT_MIN = 20;
const TEXT_MAX = 600;

export interface LessonGroup { marks: string[]; topic: string; text: string }

function mergeAsk(shown: Lesson[]): string {
  return [
    `${MEMORY_MARK} These are lessons you keep, each with its mark:`,
    shown.map((l) => `${l.mark} ${l.topic}: ${l.text}`).join('\n'),
    'Some may say the same in other words. Find the groups in which to follow one lesson is to follow the others, and write one lesson for each group, to stand in their place. '
    + 'Being about the same person, project or tool is not enough: two lessons that ask you to do different things stay two. When in doubt, leave them apart. '
    + 'Keep what makes the lesson usable, a condition, a check, the best one of the examples, and add nothing that none of them says. Say it as what you will do, in English; quoted words stay as they are.',
    `Call no tool. Reply with one line for each group and nothing else, ${TEXT_MAX} characters at the most for a lesson:\n- <mark> <mark> ... => <a few words naming what it is about>: <the lesson>\nIf no two say the same, reply: None`,
  ].join('\n\n');
}

/** The groups an answer names, among the marks that were `shown`; or what is wrong with it. It is taken whole or not at all. */
export function parseMerges(reply: string, shown: ReadonlySet<string>): LessonGroup[] | { problem: string } {
  const lines = reply.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  if (lines.length === 1 && /^none\.?$/i.test(lines[0]!)) return [];
  const groups: LessonGroup[] = [];
  const used = new Set<string>();
  for (const line of lines) {
    const m = /^-\s*(L[^=]*?)\s*=>\s*([^:]{3,120}?)\s*:\s*(.+)$/.exec(line);
    if (m === null) return { problem: `this line is not in the form asked for: ${line.slice(0, 120)}` };
    const marks = m[1]!.split(/[\s,]+/).filter((mark) => mark !== '');
    const text = m[3]!.trim();
    if (marks.length < 2) return { problem: 'a group needs at least two lessons' };
    for (const mark of marks) {
      if (!shown.has(mark)) return { problem: `no lesson above has the mark ${mark.slice(0, 20)}` };
      if (used.has(mark)) return { problem: `${mark} is named twice` };
      used.add(mark);
    }
    if (text.length < TEXT_MIN || text.length > TEXT_MAX) return { problem: `a lesson has ${TEXT_MIN} to ${TEXT_MAX} characters, and one has ${text.length}` };
    groups.push({ marks, topic: m[2]!.trim(), text });
  }
  return groups.length === 0 ? { problem: 'it is empty' } : groups;
}

/** Looks over the kept lessons when enough of them are new, and makes one of each group that says the same. */
export async function mergeLessons(d: SleepDeps): Promise<'nothing' | 'sorted' | 'woken'> {
  if (process.env.TENERAL_LESSONS === '0') return 'nothing';
  // One whose expected effect is still to be seen is checked by its own mark, and stays as it is.
  const kept = d.asked.lessons().held.filter((l) => l.accepted && (l.expected === undefined || l.checks.length > 0));
  const before = d.asked.notes([LOOKED_KIND]).at(-1);
  const asked = new Set(before?.type === 'note' ? (before.data as { asked?: string[] } | null)?.asked ?? [] : []);
  if (kept.filter((l) => l.taught === undefined && !asked.has(l.id)).length < LESSONS_AGAIN) return 'nothing';
  const shown: Lesson[] = [];
  let chars = 0;
  for (const l of [...kept].reverse()) {
    chars += l.topic.length + l.text.length + 16;
    if (chars > SHOWN_CHARS) break;
    shown.unshift(l);
  }
  const looked = (groups: LessonGroup[], usage?: Usage): 'sorted' => {
    const ids = new Map(shown.map((l) => [l.mark, l.id]));
    putAll(d, [
      ...groups.map((g): EventBody => ({ type: 'note', kind: LESSON_MERGE_KIND, data: { of: g.marks.map((mark) => ids.get(mark)!), topic: g.topic, text: g.text } })),
      { type: 'note', kind: LOOKED_KIND, data: { asked: kept.map((l) => l.id), ...(usage ? { usage } : {}) } },
    ]);
    return 'sorted';
  };
  let messages: ChatMessage[] = [{ role: 'system', content: d.system().toWellFormed() }, { role: 'user', content: mergeAsk(shown) }];
  for (let attempt = 1; attempt <= 2; attempt++) {
    let reply;
    try {
      reply = await d.provider(messages, d.specs, d.signal && { signal: d.signal });
    } catch (err) {
      if (d.signal?.aborted) return 'woken';
      // A provider that will not read them is not asked again until there are more.
      if (policyRefusal(err)) return looked([]);
      throw err;
    }
    if (d.signal?.aborted) return 'woken';
    const groups = unfinished(reply) ?? (reply.toolCalls.length > 0 ? { problem: 'a tool was called' } : parseMerges(reply.text, new Set(shown.map((l) => l.mark))));
    if (!('problem' in groups)) return looked(groups, reply.usage);
    messages = [
      ...messages,
      { role: 'assistant', content: reply.text.trim() === '' ? '(no text)' : reply.text },
      { role: 'user', content: `${MEMORY_MARK} That cannot be used: ${groups.problem}. Reply again in exactly the form asked for, and call no tool.` },
    ];
  }
  return looked([]);
}
