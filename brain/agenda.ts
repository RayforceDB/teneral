import { DECISION, quotaView } from './quota-view';
import { requestBudget } from './budget';
import { WORKING_KIND } from './working';
import { MEASURES, measure, workedOf, type Source, freshOf, type Told } from './measures';
import { MEASURE_NOTES, heldToAccount, ownList } from './own-measures';
import { type EventBody, type JournalEvent, type Usage, appendEvents, DAY_MS } from './journal';
import { DONE_KIND, INTENTION_KIND, WORK_KIND, affected, agenda, known, knownText, type Intention, type IntentionData, type Known, type WorkState } from './known';
import { DECISION_KIND, formationAnswer, formationQuestion, type Evidence } from './formation';
import { MEMORY_MARK } from './logbook';
import { requestFrom } from './frame';
import type { ChatMessage } from './provider';
import { EPISODE_KIND } from './remembered';
import { QUIET_REPLY, ROUND_LIMIT_REPLY, unfinished } from './quiet';
import type { SleepDeps, Slept } from './sleep';

// A memory that only looks back gives its agent nothing to do. Forming a memory answers "what
// happened"; nothing in that asks what follows from it. So, now and then, when there is nothing
// to remember, the agent is shown what a turn would show it (its memories, what it knows, what it
// means to do, the latest of the conversation) and asked to think ahead: what is left unfinished
// that nobody holds, what keeps coming back, what its owner would be glad to find done, what it
// needs to ask. What it sets down are intentions of its own (brain/known.ts), and with what it
// took on for others they are its agenda. A clock tick offers ready work (body/sensors.ts),
// which may continue through several commitments. The owner sees and can strike
// every line of it (`/memory`).
//
// No idea is lost. Whatever the agent sets down in form is kept; when many of its own are open it
// is told so and asked to close what no longer matters, and what it closes stays in the journal
// with the reason. An idea it is not sure its owner allows is kept as one that waits for the
// owner's word, and a question is kept for whoever the agent says can answer it. To whom each
// goes, and by what way, is the agent's choice: nothing here names a channel (brain/known.ts).
// What got no answer is put again after a while, to the same people.
//
// It is asked rarely, after several new memories, and with the request a turn would send, so that
// most of it is still in the provider's cache. An answer that is not in form sets down nothing.

/** Journals what a request of the agent's own formed: at once, or through the body when the request goes on beside a turn (`append` in brain/sleep.ts). */
export function put(d: Pick<SleepDeps, 'journal' | 'gen' | 'append'>, body: EventBody): void {
  putAll(d, [body]);
}

/** The same for notes that belong together: all of them are journaled, or none (`appendEvents` in brain/journal.ts). */
export function putAll(d: Pick<SleepDeps, 'journal' | 'gen' | 'append'>, bodies: EventBody[]): void {
  if (bodies.length === 0) return;
  if (d.append) d.append(bodies);
  else appendEvents(d.journal, d.gen, bodies);
}

/** Reuse a journaled question, or one just buffered in this settle pass. */
export function ownerDecisions(d: Pick<SleepDeps, 'journal' | 'gen' | 'append'>, held: Known) {
  const open = new Map(held.intentions.flatMap(i => i.decision ? [[i.text, i.decision] as const] : []));
  return (action: string): string => {
    const text = action.trim().replace(/\s+/g, ' ');
    const existing = open.get(text);
    if (existing) return existing;
    const decision = crypto.randomUUID();
    put(d, { type: 'note', kind: INTENTION_KIND, data: { origin: 'ask', text, decision } });
    open.set(text, decision);
    return decision;
  };
}

export const REFLECTION_KIND = 'memory.reflection.v1';
/** The agent looks over what it is doing once this many memories of episodes have been formed since it last did. */
export const REFLECT_EVERY = 6;
/**
 * That the agent looked at itself: `{ what, seen }`, `review` for the look at its own working, and what stood
 * there then, by name and height. The next such look is taken when enough was lived since and a day has passed
 * (`livedSinceSelf`), or when something is new against `seen`, which each
 * look ahead carries on (REFLECTION_KIND) without what has passed, so that what comes again is new again.
 * A journal from before holds `outward` too, for a look of its own once a week, and no `seen`.
 */
export const SELF_KIND = 'agenda.self.v1';

/** The most lines of one list that a look may set down: a longer list is not a list of what matters. */
const LIST_MAX = 12;
/** With this many of its own already open, the agent is told so, and asked to close what no longer matters before adding. */
export const OWN_OPEN_MANY = 7;
/** How many lines of the agenda a clock tick offers, and how much of each. */
const OFFERED = 5;
const OFFERED_CHARS = 240;
/**
 * What was asked and not answered is asked again this many days after the first asking, then this many after the
 * second, and so on. After the last it is asked no more: it stays where the owner sees it (`/memory`), and nobody is nagged.
 */
export const REMIND_DAYS = [1, 3, 7];

/**
 * What waits for an answer and is to be put now: never asked, or asked long enough ago with no answer while work of the
 * agent's stands still for it. A question nothing waits on is put once, and then stays where the owner sees it: asked
 * again on a schedule, it was a reminder owed to the clock.
 */
export function toAsk(held: Known, now: number): Intention[] {
  return held.intentions.filter((i) => {
    if (!i.waits) return false;
    if (!i.put) return true;
    if (affected(i, held) === '') return false;
    const days = REMIND_DAYS[i.puts - 1];
    return days !== undefined && now - Date.parse(i.putAt ?? '') >= days * DAY_MS;
  });
}

/** A line of the agenda shown by this many ticks with no step of it recorded gives way to those shown less. So many ticks in a row in which nothing was done make the next ones rarer (`tickDueOf`), and a look ahead due. */
export const PASSED_TICKS = 3;
/** A line shown this many times with no step of it recorded, two whole turns, is put as a question. */
export const DECIDE_AFTER = PASSED_TICKS * 2;

/** Whether a wake is time of the agent's own: a clock tick, or a reminder of a commitment the agent itself proposed. */
export function ownWake(source: string, text: string, held: Pick<Known, 'intentions' | 'closed'>): boolean {
  if (source === 'clock') return true;
  if (source !== 'work') return false;
  const mark = /^Resume (I[0-9a-zA-Z]{4,12})\b/.exec(text)?.[1];
  const item = mark === undefined ? undefined : [...held.intentions, ...held.closed].find((i) => i.mark === mark);
  return item?.origin === 'own' && (item.unsure !== true || item.allowed !== undefined);
}

import { GOALS_KIND, OWNER_LATELY_MS, goalsKept, goalsOf, ownerLately, standingWaits, standsQuestion, towardQuestion, type Standing } from './direction';
export { idleOf, idleStart, idleStep, idleTicks, type IdleState } from './idle';
import { LOOK_ATTEMPT_KIND, REPORT_MARK, SUBAGENT_KIND, idleTicks, usageOf } from './idle';

/**
 * What the agent's initiative has come to, counted from the journal with no model asked. A memory
 * has its exam; this is the agenda's: without it the agent cannot know that it keeps proposing
 * what is never done, or asking for what is always refused.
 */
export interface Initiative {
  /** Ideas of its own that needed no word: carried out, given up, still open. `undone` is the subset of `dropped` whose done record was written by a generation the stem later rolled back. */
  own: { done: number; dropped: number; open: number; undone: number };
  /** Ideas it was not sure of: the owner said yes, said no, has not answered. */
  asked: { yes: number; no: number; waiting: number };
  /** Questions: answered, still waiting. */
  questions: { answered: number; waiting: number };
  /** The latest ticks in a row that ended with nothing done. */
  idle: number;
}

/** The same from what is known, the records of generations rolled back, and the idle ticks in a row, wherever they are read. */
export function initiativeOf(held: Known, rolled: JournalEvent[], idle: number): Initiative {
  const all = [...held.intentions, ...held.closed];
  const count = (of: (i: Intention) => boolean): number => all.filter(of).length;
  const sure = (i: Intention): boolean => i.origin === 'own' && (i.unsure !== true || i.allowed !== undefined);
  const rolledBack = new Map<string, string>();
  for (const e of rolled) if (e.type === 'generation.rolledback') rolledBack.set(e.commit, e.ts);
  // Only an actual done record can be undone; a dropped idea must not become a fresh cancellation on every later rollback.
  const undone = (i: Intention): boolean => i.ended === 'done' && i.endedGen !== undefined && (rolledBack.get(i.endedGen) ?? '') > (i.endedAt ?? '');
  const wasDone = (i: Intention): boolean => sure(i) && i.ended === 'done' && !undone(i);
  const wasDropped = (i: Intention): boolean => sure(i) && (i.ended === 'dropped' || undone(i));
  return {
    own: {
      done: count(wasDone), dropped: count(wasDropped),
      open: count((i) => sure(i) && i.ended === undefined), undone: count((i) => sure(i) && undone(i)),
    },
    asked: { yes: count((i) => i.unsure === true && i.allowed !== undefined), no: count((i) => i.ended === 'refused'), waiting: count((i) => i.unsure === true && i.waits && i.ended === undefined) },
    questions: { answered: count((i) => i.ended === 'answered'), waiting: count((i) => i.origin === 'ask' && i.ended === undefined) },
    idle,
  };
}

/** The same in a line or two of words, for the owner's page and for the agent when it looks ahead; empty when there is nothing to count yet. */
export function initiativeText(m: Initiative): string {
  const parts: string[] = [];
  if (m.own.done + m.own.dropped + m.own.open > 0) {
    parts.push(`of your own ideas ${m.own.done} were done, ${m.own.dropped} given up${m.own.undone > 0 ? ` (${m.own.undone} because their generation was rolled back)` : ''}, ${m.own.open} are open`);
  }
  if (m.asked.yes + m.asked.no + m.asked.waiting > 0) parts.push(`of the offers you made your owner, ${m.asked.yes} were taken up, ${m.asked.no} declined, ${m.asked.waiting} wait`);
  if (m.questions.answered + m.questions.waiting > 0) parts.push(`of your questions ${m.questions.answered} were answered, ${m.questions.waiting} wait`);
  if (m.idle >= PASSED_TICKS) parts.push(`the last ${m.idle} ticks of time of your own ended with nothing done`);
  return parts.join('; ');
}

/** The notes of a subagent's life in the agent's journal (body/subagents.ts): queued, running, ended, told. */
export { SUBAGENT_KIND };

/**
 * Whether it is time to look ahead: enough memories, or an idle agenda with no own idea to carry it. Not the passing
 * of time alone: a look every day, whatever happened, was a request a day of an agent to which nothing had happened. From the notes of the looks ahead and of the memories (`REFLECTION_KIND`, the kind of a
 * memory of an episode; other events among them are passed over), what is known, and the idle
 * ticks in a row since a time, asked for only when it is needed.
 */
export function reflectionDueOf(notes: JournalEvent[], held: Known, idleSince: (last: string) => number, now = Date.now()): boolean {
  let since = 0;
  let last = '';
  for (let i = notes.length - 1; i >= 0; i--) {
    const e = notes[i]!;
    if (e.type !== 'note') continue;
    if (e.kind === REFLECTION_KIND) {
      last = e.ts;
      break;
    }
    if (e.kind === EPISODE_KIND && (e.data as { outcome?: unknown } | null)?.outcome !== 'quiet') since += 1;
  }
  if (since >= REFLECT_EVERY) return true;
  // An idea that waits for something carries nothing now: four such kept Morsel from ever looking ahead, however many ticks came to nothing (22 Dec 2026).
  if (held.intentions.some((i) => i.origin === 'own' && !i.waits && i.work?.status !== 'waiting')) return false;
  // Only idle ticks since the last look can make another one due. That look itself, or a reflection
  // reached through new memories, is a fresh boundary: three new idle ticks are needed, not a loop.
  return idleSince(last) >= PASSED_TICKS;
}

/**
 * Where the agent stands with its species: what the species holds that it has not taken, said so that it asks a
 * decision. It was counted for the owner's screen alone (`/update`), and the agent took the species only when reminded.
 */
export function standingText(s: { name: string; behind: number }): string {
  return s.behind === 0 ? '' : `${s.name} holds ${s.behind} ${s.behind === 1 ? 'commit' : 'commits'} you have not taken. Take the species now, with \`update\`, or say what holds it up and put that on your agenda.`;
}

/** The most files of its own a look names, and the characters of a commit's subject shown with each. */
const OWN_SHOWN = 8;
const OWN_SUBJECT = 80;

/**
 * The agent's own changes that the species does not have and that have lain a day or more, named file by file with
 * the last commit that changed each, and said so that each asks a decision. They were told only on the day a measure
 * was bad, and only as a number of files: an agent with twenty-eight such files was never told which, or that some
 * had waited for days, and went on changing itself without offering. A file changed within the day is still being
 * worked on, and is not named.
 */
export function ownText(name: string, own: { path: string; at: number; subject: string }[], now = Date.now()): string {
  const lain = own.filter((c) => now - c.at >= DAY_MS).sort((a, b) => a.at - b.at);
  if (lain.length === 0) return '';
  const days = (c: { at: number }): string => { const n = Math.floor((now - c.at) / DAY_MS); return `${n} ${n === 1 ? 'day' : 'days'}`; };
  const cut = (text: string): string => (text.length > OWN_SUBJECT ? `${text.slice(0, OWN_SUBJECT - 1)}…` : text);
  return [
    `Changes of your own that ${name} does not have, each untouched for a day or more${lain.length > OWN_SHOWN ? ` (${OWN_SHOWN} of ${lain.length}, the longest first)` : ''}:`,
    ...lain.slice(0, OWN_SHOWN).map((c) => `${c.path}, ${days(c)}, last changed by "${cut(c.subject)}"`),
    'Leave aside what an open offer of yours already holds. Of each change that is left, decide: one that would serve any individual you offer, and put the offer on your agenda; '
      + 'one that is yours and your owner\'s alone you set down as a fact that says why, and pass over here from then on.',
  ].join('\n');
}

/**
 * Which of the agent's kits are not what their repository publishes now, said so that it asks a decision. A kit is
 * equipment the agent took once: nothing told it that the kit had been mended since, and it went on with the old one.
 */
export function kitsText(behind: { name: string; yours: string; published: string; source: string }[]): string {
  if (behind.length === 0) return '';
  const each = behind.map((k) => `${k.name} (yours is ${k.yours}, ${k.source} publishes ${k.published === k.yours ? 'another under the same version' : k.published})`);
  return `${each.join('; ')}. Take each now with \`kit\` (\`take\`), or say what holds it up and put that on your agenda.`;
}

const SET_DOWN = 'Set each down so that it can be understood on its own, weeks from now, with what it came from. What adds to a line already in your list is a step of that one, not a new line.';
const DONE_LINES = 'Done:\n- I1a2b3c4 [done] <how it ended>\n- I1a2b3c4 [dropped] <why it is given up>';

/** What the agent is asked when it looks ahead, after everything a turn would show it: of the world it lives in, and nothing of itself. */
export function reflectQuestion(held: Known, toward = '', stands = false): string {
  const own = held.intentions.filter((i) => i.origin === 'own').length;
  return [
    `${MEMORY_MARK} Nothing is asked of you at this moment. Look over your memories, what you know and what you mean to do, all above. Think ahead, not back: what follows from it?`,
    ...(toward === '' ? [] : [toward]),
    'What was left unfinished that nobody is holding? What keeps coming back for those you live among, the same failure, the same request, the same detour, and could be dealt with once? '
    + 'What would your owner be glad to find done without having asked?',
    SET_DOWN + (own >= OWN_OPEN_MANY ? ` You already hold ${own} ideas of your own that are open: close under Done those that no longer matter.` : ''),
    'Agenda is for what you carry out yourself, in your owner\'s world as in your own: everything that does not speak for your owner, write in private to people they did not ask you to reach or open what is theirs. A channel you are a member of is yours to speak in. '
    + 'Offer is for what needs their word, put so that they can take it up or leave it in a word: you put it to them where you judge they will see it, and go on with the rest. Ask is for what only someone else can tell you.',
    'Call no tool. Reply with these lists and nothing else, each only when there is something for it:',
    ...(stands ? ['Yours:\n- I1a2b3c4 <the step you take now, of something that stands>'] : []),
    'Goals:\n- <what is to be true>',
    'Under Agenda put what leads to a goal first, with the number of that goal; what leads to none goes after, without a number.',
    'Agenda:\n- [] (goal 1) <a thing you mean to do, that nobody asked for>\n- [YYYY-MM-DD] (goal 2) <the same, when it has a day>\n- [] <a thing that leads to no goal>',
    'Offer:\n- <what you would do for your owner, said so that they can take it up or leave it in a word>',
    'Ask:\n- [whom it is for, and where you will reach them] <what you want to know of them and what makes you want to: a note to yourself, the words come when you talk>\n- [] <a question for your owner, put so that it can be answered in a line>',
    `${DONE_LINES}\n`
    + 'A question your work waits on for your owner\'s word is answered only by them: when their answer has come, close it in a turn with `done` and their own words. '
    + 'When it no longer matters, because the thing was settled another way or is not wanted any more, it is yours to give up here as [dropped], and what waited for it is put before you again.',
    'If there is nothing for any of them, reply with the one word: Nothing',
  ].join('\n\n');
}

/** What the agent is shown of itself when something there is new: `fresh` says what, the rest is everything that stands. */
export interface Inward { fresh: string[]; working?: string; species?: string; kits?: string; lain?: string; measured?: string; /** Memories formed since it last looked at itself, when nothing is new and it is asked for what it lived. */ lived?: number }

/**
 * What the agent is asked of itself, apart from the look ahead and only when something in it is new. The two were one
 * question, and with one measure or another always bad all of Morsel's looks turned to itself (17 to 23 Dec 2026).
 */
export function inwardQuestion(held: Known, about: Inward): string {
  const own = held.intentions.filter((i) => i.origin === 'own').length;
  const { fresh, working = '', species = '', kits = '', lain = '', measured = '', lived = 0 } = about;
  return [
    fresh.length > 0
      ? `${MEMORY_MARK} This is about you yourself, and is asked because something here has changed. What is new or much worse since you last looked at yourself:\n${fresh.join('\n')}`
      : `${MEMORY_MARK} This is about you yourself. No count of how you work is new, but you have formed ${lived} memories since you last looked at yourself, and most of what stands in your way no count shows.`,
    'In what you did since then, where did how you are made stand in your way, or could serve you better? A step you take by hand every time, a tool that hid what you needed, a thing you looked up twice, something your owner had to say again. '
    + 'What you would change goes under Agenda as a change to your body, and is yours to carry out. A way of doing something that you worked out, and would have to work out again next time, is worth setting down as a skill of your own.',
    'And what do you hold as true only because you wrote it before: how a setting stands, what is not allowed, what is broken, what somebody waits for? A state passed from note to note is no surer for it. '
    + 'What you act on, or refrain from because of, and have not seen for yourself lately, goes under Agenda as a thing to check where it can be seen, and to set right in your notes if it is otherwise.',
    ...(working === '' ? [] : [`How you work, counted from your journal, for you to know: ${working} `
      + 'Mend one only where it keeps you from a goal, or somebody has felt it, or it has grown worse; where the fault is in how you are made, the description of a tool, a word of your prompt, a share fixed in your code, mending it is work of your own. '
      + 'Others may have met it before you: while you mend it, look how they solve it. Otherwise leave it: the measure goes on counting.']),
    ...(species === '' ? [] : [`Where you stand with your species: ${species}`]),
    ...(kits === '' ? [] : [`Kits of yours that are behind: ${kits}`]),
    ...(lain === '' ? [] : [lain]),
    ...(measured === '' ? [] : [`What has come of your ideas so far: ${measured}.`]),
    SET_DOWN + (own >= OWN_OPEN_MANY ? ` You already hold ${own} ideas of your own that are open: close under Done those that no longer matter.` : ''),
    'Call no tool. Reply with these lists and nothing else, each only when there is something for it:',
    'Agenda:\n- [] <a thing you mean to change in yourself>\n- [YYYY-MM-DD] <the same, when it has a day>',
    DONE_LINES,
    'If nothing here is worth your time, reply with the one word: Nothing',
  ].join('\n\n');
}

export interface Looked {
  /** The whole list of goals, when the look said one. */
  goals: string[];
  /** The look said that it holds no goals now. */
  noGoals?: true;
  /** `goal` is the number of the goal it leads to, as the look gave it. */
  own: { text: string; due?: string; goal?: number }[];
  /** Ideas that wait for the owner's word. */
  unsure: string[];
  asks: { text: string; to?: string }[];
  done: { mark: string; how: string; ended?: 'dropped' }[];
  /** Of what stood as waiting: the step the agent takes itself. */
  yours: { mark: string; step: string }[];
}

/** The look at itself is taken for what was lived alone at most this often. */
const SELF_EVERY_MS = DAY_MS;
/**
 * The memories formed since the agent last looked at itself, when they are enough to look for them alone; 0 otherwise.
 * Taken only when a count was new, the look stopped once each count had been told: Kocia had none from 26 to 30 Dec 2026,
 * through 51 memories and 28 looks ahead, though of 65 things its looks at itself had set down 60 were done.
 */
export function livedSinceSelf(notes: JournalEvent[], now: number): number {
  const at = notes.findLastIndex((e) => e.type === 'note' && e.kind === SELF_KIND);
  // One that never looked at itself has a day from its first memory.
  const from = notes[Math.max(at, 0)];
  if (from === undefined || now - Date.parse(from.ts) < SELF_EVERY_MS) return 0;
  const lived = notes.slice(at + 1).filter((e) => e.type === 'note' && e.kind === EPISODE_KIND && (e.data as { outcome?: unknown } | null)?.outcome !== 'quiet').length;
  return lived >= REFLECT_EVERY ? lived : 0;
}

const plain = (line: string): string => line.replace(/^[\s#*_>-]+/, '').replace(/[*_]+/g, '').trim();
// `unsure:` is the older name of `offer:`, still read from a look written for it.
const HEADINGS: Record<string, keyof Looked> = { 'goals:': 'goals', 'agenda:': 'own', 'offer:': 'unsure', 'unsure:': 'unsure', 'ask:': 'asks', 'done:': 'done', 'yours:': 'yours' };
const OWN_LINE = /^-\s*\[\s*(\d{4}-\d{2}-\d{2})?\s*\]\s*(.+)$/;
const ASK_LINE = /^-\s*(.+)$/;
const TO_LINE = /^-\s*\[([^\]]*)\]\s*(.+)$/;
const DONE_LINE = /^-\s*(I[0-9a-zA-Z]{4,12})\b[\s:,-]*(.*)$/;

/** What a reply sets down, or the reason it is not in form. A line that is not in form is left out. */
export function parseLook(reply: string): Looked | { problem: string } {
  const lines = reply.replaceAll('\r', '').split('\n');
  const found: Looked = { goals: [], own: [], unsure: [], asks: [], done: [], yours: [] };
  if (/^nothing\.?$/i.test(plain(reply.trim()))) return found;
  let list: keyof Looked | null = null;
  let headed = false;
  for (const line of lines) {
    const heading = HEADINGS[plain(line).toLowerCase()];
    if (heading !== undefined) {
      list = heading;
      headed = true;
      continue;
    }
    const item = line.trim();
    if (list === 'goals' && found.goals.length < LIST_MAX) {
      const m = ASK_LINE.exec(item.replace(/^-\s*\[[^\]]*\]\s*/, '- '));
      if (m && m[1]!.trim().length >= 8) found.goals.push(m[1]!.trim());
      else if (m && /^none\.?$/i.test(m[1]!.trim())) found.noGoals = true;
    } else if (list === 'own' && found.own.length < LIST_MAX) {
      const m = OWN_LINE.exec(item);
      const to = /^\(goal\s+(\d+)\)\s*(.*)$/i.exec(m?.[2]?.trim() ?? '');
      const text = to?.[2] ?? m?.[2]?.trim() ?? '';
      if (m && text.length >= 8) found.own.push({ text, ...(m[1] ? { due: m[1] } : {}), ...(to ? { goal: Number(to[1]) } : {}) });
    } else if (list === 'unsure' && found.unsure.length < LIST_MAX) {
      // A model may bracket these as it does the others; the brackets are no part of the idea.
      const m = ASK_LINE.exec(item.replace(/^-\s*\[[^\]]*\]\s*/, '- '));
      if (m && m[1]!.trim().length >= 8) found.unsure.push(m[1]!.trim());
    } else if (list === 'asks' && found.asks.length < LIST_MAX) {
      const m = TO_LINE.exec(item) ?? ASK_LINE.exec(item);
      const [to, text] = m === null ? ['', ''] : m.length === 3 ? [m[1]!.trim(), m[2]!.trim()] : ['', m[1]!.trim()];
      if (text.length >= 8) found.asks.push({ text, ...(to !== '' && !/^(your |my |the )?owner$/i.test(to) ? { to } : {}) });
    } else if (list === 'yours' && found.yours.length < LIST_MAX) {
      const m = DONE_LINE.exec(item.replace(/^-\s*\[\s*(I[0-9a-zA-Z]{4,12})\s*\]/, '- $1'));
      if (m && m[2]!.trim().length >= 8) found.yours.push({ mark: m[1]!, step: m[2]!.trim() });
    } else if (list === 'done' && found.done.length < 24) {
      const m = DONE_LINE.exec(item);
      const how = /^\[\s*(done|dropped)\s*\]\s*(.*)$/i.exec(m?.[2]?.trim() ?? '');
      if (m) found.done.push({ mark: m[1]!, how: (how?.[2] ?? m[2]!).trim(), ...(how?.[1]?.toLowerCase() === 'dropped' ? { ended: 'dropped' as const } : {}) });
    }
  }
  return headed ? found : { problem: 'it had none of the lists "Goals:", "Agenda:", "Offer:", "Ask:", "Done:" and was not the one word "Nothing"' };
}

/** The most events one measure is handed of its own kinds over its stretch: a busy week of calls and their results is under this. */
const MEASURED_MOST = 200_000;

/** What the agent has looked at in itself that still stood at its last look, by name and height; null when it never was noted. */
function seenLast(notes: readonly JournalEvent[]): Told | null {
  for (const e of [...notes].reverse()) {
    const seen = e.type === 'note' ? (e.data as { seen?: unknown } | null)?.seen : undefined;
    if (typeof seen === 'object' && seen !== null) return seen as Told;
  }
  return null;
}

// A billed failure alone must not advance the reflection cooldown or mark anything seen.
function failedAttempt(d: SleepDeps, what: 'outward' | 'inward', usage?: Usage, attemptId?: string): void {
  if (usage) put(d, { type: 'note', kind: LOOK_ATTEMPT_KIND, data: { what, failed: true, usage, ...(attemptId ? { attemptId } : {}) } });
}

/** Asks the agent of itself, once: an answer that is not in form, or a request that failed, leaves it to the next look, for nothing is noted as seen. */
async function lookInward(d: SleepDeps, snapshot: Known, messages: ChatMessage[], told: Told, said: Set<string>, ended: Set<string>): Promise<void> {
  try {
    const reply = await d.provider(messages, d.specs, d.signal && { signal: d.signal });
    if (d.signal?.aborted) return;
    const looked = unfinished(reply) ?? (reply.toolCalls.length > 0 ? { problem: 'a tool was called' } : parseLook(reply.text));
    if ('problem' in looked) return failedAttempt(d, 'inward', reply.usage);
    // The journal can change while the provider answers; outward writes may also still be buffered.
    const held = d.asked.known();
    for (const i of held.intentions) said.add(i.text);
    for (const { goal: _goal, ...i } of looked.own) {
      if (said.has(i.text) || held.intentions.some((open) => i.text.includes(open.mark))) continue;
      said.add(i.text);
      put(d, { type: 'note', kind: INTENTION_KIND, data: { ...i, origin: 'own' } satisfies IntentionData });
    }
    for (const settled of looked.done) {
      const open = held.intentions.find((i) => i.mark === settled.mark);
      if (!open || ended.has(open.id) || JSON.stringify(snapshot.intentions.find(i => i.id === open.id)) !== JSON.stringify(open)) continue;
      ended.add(open.id);
      put(d, { type: 'note', kind: DONE_KIND, data: { intention: open.id, how: settled.how, ...(settled.ended === undefined ? {} : { ended: settled.ended }) } });
    }
    put(d, { type: 'note', kind: SELF_KIND, data: { what: 'review', seen: told, ...(reply.usage ? { usage: reply.usage } : {}) } });
  } catch (err) {
    if (!d.signal?.aborted) console.error(`[memory] the agent did not look at itself: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Looks ahead once, when it is time: asks the agent what follows from what it remembers, and
 * journals what it sets down. Whatever comes of it, a record that it looked is journaled, so that
 * a model that will not answer in form is not asked again and again. `now` is used once when the
 * last ready commitment closes; its reflection record is still the cooldown boundary.
 */
export async function reflect(d: SleepDeps, events: JournalEvent[], now = false, formation?: { skipped: boolean; evidence?: Evidence }): Promise<Slept> {
  requestBudget(d.budgetChars);
  // `events` need be only the journal's last event: everything else is asked of the past.
  const asked = d.asked;
  const idleOf = (last: string): number => {
    if (last === '') return asked.stands().idle;
    const at = asked.notesAt([REFLECTION_KIND]).at(-1)!.seq;
    return idleTicks(asked.standingFrom(at + 1).filter((e) => e.ts > last));
  };
  const due = reflectionDueOf(asked.notes([REFLECTION_KIND, EPISODE_KIND]), asked.known(), (last) => {
    const idle = idleOf(last);
    if (idle === 0 || !d.tickMs) return idle;
    // Ticks that would have asked the same again are held back, and it is ticks that came to nothing that bring a look ahead: those held back count as well.
    const stands = asked.stands(), at = d.now?.() ?? Date.now();
    return silentSince(stands, asked.latest('stimulus'), asked.latest('assistant'), at) ? idle + Math.floor((at - Date.parse(stands.clock)) / d.tickMs) : idle;
  }, d.now?.() ?? Date.now());
  if (!now && !due) return 'nothing';
  const when = d.now?.() ?? Date.now();
  const spend = { tokens: asked.ownSpent(when - DAY_MS), cap: d.ownTokensDay ?? null };
  if (spend.cap !== null && spend.tokens >= spend.cap) return 'nothing';
  // Check before writing the current reply. A previous failed attempt may still be
  // buffered, or may have reached the journal while the retry was in flight.
  let pending: { id: string; tokens: number } | undefined;
  const atCap = (usage?: Usage) => {
    if (spend.cap === null) return false;
    const prior = pending;
    const buffered = prior && !asked.notes([LOOK_ATTEMPT_KIND]).some(e =>
      e.type === 'note' && (e.data as { attemptId?: string } | null)?.attemptId === prior.id);
    return asked.ownSpent((d.now?.() ?? Date.now()) - DAY_MS) + usageOf(usage) + (buffered ? prior.tokens : 0) >= spend.cap;
  };
  const held = asked.known();
  const budget = d.budgetChars - JSON.stringify(d.specs).length;
  const at = Date.parse(events.at(-1)?.ts ?? '') || when;
  let src: Source = { at, spend, events: () => [], tallied: (_q, by) => (by === null ? [{ key: '', n: 0 }] : []), worked: workedOf([]), tools: [], lessons: [], called: () => [], notes: () => [] };
  let list = MEASURES.filter(m => m.id === 'spend');
  try {
    src = {
      spend,
      at, tools: d.specs.map((spec) => spec.name).filter((name) => process.env.TENERAL_LESSONS !== '0' || name !== 'lesson'), lessons: process.env.TENERAL_LESSONS === '0' ? [] : asked.lessons().held,
      // Each measure asks for its own events over its own stretch of time, and the database chooses and counts them.
      events: (q) => asked.chosen(q, false, MEASURED_MOST), tallied: (q, by) => asked.tallied(q, by), worked: asked.worked(),
      called: (since) => asked.called(since), notes: (kinds) => asked.notes(kinds),
      looked: Date.parse(asked.notes([REFLECTION_KIND]).at(-1)?.ts ?? '') || undefined, files: d.files, room: d.room,
    };
    // The species' measures, and the ones the agent set itself: counted in one pass, told the same way.
    list = [...MEASURES, ...ownList(asked.notes(MEASURE_NOTES))];
  } catch (err) {
    console.error(`[memory] how the agent works was not counted for the look ahead: ${err instanceof Error ? err.message : String(err)}`);
  }
  const all = measure(src, list);
  const tally = all.counted;
  // What it dropped while bad, and what it closed as done that its measure says is not: said beside the counts.
  let account = '';
  try {
    account = heldToAccount(asked.notes(MEASURE_NOTES), held.closed, src, asked.notes([WORKING_KIND]).at(-1)?.ts ?? '');
  } catch (err) {
    console.error(`[memory] the agent's own measures were not held to account: ${err instanceof Error ? err.message : String(err)}`);
  }
  let evidence = formation?.skipped ? formation.evidence : undefined;
  // What the kinds of worker this body has say of their plans: none of them, and nothing is read or said of it.
  let quotas: ReturnType<NonNullable<SleepDeps['quotas']>> = [];
  try { quotas = d.quotas?.() ?? []; } catch { /* a kind that cannot say is not asked about */ }
  const quota = quotaView(quotas, quotas.length === 0 ? [] : asked.notes([DECISION, 'memory.withdraw.v1']), when);
  // Worker status is context, not a measure asking for action. Only quotaView asks for a quota choice.
  // Of itself it is asked apart, and only when something of all this is new.
  let species = '';
  try { species = d.species?.() ?? ''; } catch { /* asked another day */ }
  let kits = '';
  try { kits = await d.kits?.() ?? ''; } catch { /* asked another day */ }
  let lain = '';
  try { lain = d.own?.() ?? ''; } catch { /* asked at the next look */ }
  const facts: Record<string, string> = { ...all.each, ...(account === '' ? {} : { account }), ...(species === '' ? {} : { species }), ...(kits === '' ? {} : { kits }), ...(lain === '' ? {} : { lain }) };
  const told: Told = { ...Object.fromEntries(Object.keys(facts).map((id) => [id, 1])), ...all.told };
  const seen = seenLast(asked.notes([REFLECTION_KIND, SELF_KIND]));
  const news = freshOf(told, seen);
  const lived = livedSinceSelf(asked.notes([SELF_KIND, EPISODE_KIND]), when);
  // What the owner said and where people talk come first. Dialogue the writer of memories refused is not put before it here either.
  const goals = goalsOf(asked.notes([GOALS_KIND]));
  let toward = '';
  let stands: Standing[] = [];
  try {
    const before = asked.notes([REFLECTION_KIND]).map((e) => (e.type === 'note' ? (e.data as { stood?: unknown } | null)?.stood : undefined));
    stands = standingWaits(held, asked.notes([WORK_KIND]), before.map((ids) => (Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [])), when);
  } catch (err) {
    console.error(`[memory] what stands was not read for the look ahead: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const since = new Date(when - OWNER_LATELY_MS).toISOString();
    toward = towardQuestion(goals, formation?.skipped ? '' : ownerLately(asked.chosen({ type: 'stimulus', since }, true, MEASURED_MOST), when), d.places?.(formation?.skipped !== true) ?? '', standsQuestion(stands));
  } catch (err) {
    console.error(`[memory] what the owner said and where people talk was not read for the look ahead: ${err instanceof Error ? err.message : String(err)}`);
  }
  const question = [reflectQuestion(held, toward, stands.length > 0), quota.text].filter(Boolean).join('\n\n');
  // The ordinary frame can contain the very dialogue (or component memories) the writer refused.
  // When anything is skipped, send the agenda and measured metadata, not that frame.
  const system = d.system();
  const messagesFor = (question: string): ChatMessage[] => {
    if (formation?.skipped) {
      const heldText = knownText(held, new Date(at).toISOString().slice(0, 10), MEMORY_MARK);
      return [{ role: 'system', content: system.toWellFormed() }, { role: 'user', content: heldText && heldText.length + question.length + 2 <= budget - system.length ? heldText + '\n\n' + question : question }];
    }
    return requestFrom(d.asked, events, system, budget, undefined, { ask: question, ...(d.tailChars === undefined ? {} : { tailChars: d.tailChars }) });
  };
  let first = question;
  if (formation?.skipped) {
    const extra = evidence && formationQuestion(evidence);
    if (extra && question.length + 2 + extra.length <= budget - system.length) first = question + '\n\n' + extra;
    else evidence = undefined; // Never acknowledge evidence that did not fit.
  }
  let messages = messagesFor(first);
  let usage: Usage | undefined;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let reply;
    try {
      reply = await d.provider(messages, d.specs, d.signal && { signal: d.signal });
    } catch (err) {
      if (d.signal?.aborted) return 'woken';
      throw err;
    }
    if (d.signal?.aborted) return 'woken';
    usage = reply.usage;
    const quotaLine = /^Quota choice: (defer|offline)$/m;
    const choice = reply.text.match(quotaLine);
    // Ignore unsolicited quota metadata without letting it hide a valid formation line.
    const rest = choice ? reply.text.replace(quotaLine, '').trim() || (quota.pending ? 'Nothing' : '') : reply.text;
    const answer = evidence && formationAnswer(rest);
    const looked = unfinished(reply) ?? (reply.toolCalls.length > 0 ? { problem: 'a tool was called' } : parseLook(answer ? answer.rest || 'Nothing' : rest));
    if (!('problem' in looked)) {
      if (quota.pending && choice) put(d, { type: 'note', kind: DECISION, data: { key: quota.key, choice: choice[1] } });
      if (answer && evidence) put(d, { type: 'note', kind: DECISION_KIND, data: { ...evidence, decision: answer.decision, reason: answer.reason } });
      // Everything set down is kept; only what it already holds, word for word, is not set down twice.
      const said = new Set(held.intentions.map((i) => i.text));
      // A line that names an open commitment's mark adds to that one: set down apart, it is the same work twice, and a later tick closes it as a duplicate.
      const marks = held.intentions.map((i) => i.mark);
      const fresh = (text: string): boolean => !said.has(text) && !marks.some((mark) => text.includes(mark)) && said.add(text) !== undefined;
      const own = looked.own.filter((i) => fresh(i.text));
      const unsure = looked.unsure.filter(fresh);
      const asks = looked.asks.filter((ask) => fresh(ask.text));
      const aims = goalsKept(looked.goals);
      if ((aims.length > 0 || looked.noGoals) && aims.join('\n') !== goals.join('\n')) put(d, { type: 'note', kind: GOALS_KIND, data: { goals: aims } });
      // A goal is held by its words: its number is only its place in the list this look went by.
      const by = aims.length > 0 ? aims : goals;
      for (const { goal, ...i } of own) {
        const leads = goal === undefined ? undefined : by[goal - 1];
        put(d, { type: 'note', kind: INTENTION_KIND, data: { ...i, origin: 'own', ...(leads === undefined ? {} : { goal: leads }) } satisfies IntentionData });
      }
      for (const text of unsure) put(d, { type: 'note', kind: INTENTION_KIND, data: { text, origin: 'own', unsure: true } satisfies IntentionData });
      for (const ask of asks) put(d, { type: 'note', kind: INTENTION_KIND, data: { ...ask, origin: 'ask' } satisfies IntentionData });
      const latest = new Map(asked.known().intentions.map((i) => [i.id, i]));
      const ended = new Set<string>();
      for (const settled of looked.done) {
        const open = held.intentions.find((i) => i.mark === settled.mark);
        if (open === undefined || ended.has(open.id) || JSON.stringify(latest.get(open.id)) !== JSON.stringify(open)) continue;
        put(d, { type: 'note', kind: DONE_KIND, data: { intention: open.id, how: settled.how, ...(settled.ended === undefined ? {} : { ended: settled.ended }) } });
        ended.add(open.id);
      }
      // Only of what it was asked about, as it stands now: what came to it, or was closed, while the model answered is left alone.
      const still = new Map(asked.known().intentions.map((i) => [i.id, i]));
      let taken = 0;
      // A step written under Agenda with the mark of what stands is the same word in another list. Such a line was dropped as a
      // repetition, and nothing said so: asked of invented work, 9 of 10 looks named the right step there, and it was lost.
      const today = new Date(when).toISOString().slice(0, 10);
      // One that has a later day is a wait still, and not a step to take now.
      const named = looked.own.flatMap(({ text, due }) => {
        if (due !== undefined && due > today) return [];
        const match = DONE_LINE.exec('- ' + text);
        if (!match || !/[\p{L}\p{N}]/u.test(match[2]!) || /\bI[0-9a-f]{8}\b/.test(match[2]!) || held.intentions.some(i => match[2]!.includes(i.mark))) return [];
        return [{ mark: match[1]!, step: text }];
      });
      for (const { mark, step } of [...looked.yours, ...named]) {
        const item = stands.find((s) => s.item.mark === mark)?.item;
        const now = item && still.get(item.id);
        if (!item || !now || ended.has(item.id) || now.work?.status !== 'waiting' || JSON.stringify(now.work) !== JSON.stringify(item.work)) continue;
        ended.add(item.id);
        taken += 1;
        const { at: _at, checkAt: _checkAt, ...kept } = now.work;
        put(d, { type: 'note', kind: WORK_KIND, data: { intention: item.id, work: { ...kept, status: 'queued', attempts: 0, resumeAt: when + 15_000, next: `${step.slice(0, 2000)} (It stood waiting for: ${now.work.next.slice(0, 1500)})` } satisfies WorkState } });
      }
      // The counts, for the owner's status line and for `measure`.
      put(d, { type: 'note', kind: WORKING_KIND, data: tally });
      const review = (news.length > 0 || lived > 0) && !formation?.skipped && !atCap(usage);
      // Of what it has looked at in itself, what still stands: what has passed is new when it comes again.
      put(d, { type: 'note', kind: REFLECTION_KIND, data: { own: own.length, unsure: unsure.length, asks: asks.length, closed: ended.size - taken, ...(stands.length === 0 ? {} : { stood: stands.map((s) => s.item.id), taken }), ...(seen === null ? {} : { seen: Object.fromEntries(Object.entries(seen).filter(([id]) => told[id] !== undefined)) }), ...(usage ? { usage } : {}) } });
      // Refused dialogue is not put before it in this question either: it waits for a look that holds the ordinary frame.
      if (review) {
        const current = asked.known();
        const counted = initiativeOf(current, asked.ofType('generation.rolledback'), asked.stands().idle);
        const question = inwardQuestion(current, {
          fresh: news.map((id) => {
            if (id === 'species') return 'Where you stand with your species: ' + species;
            if (id === 'kits') return 'Kits of yours that are behind: ' + kits;
            return facts[id]!;
          }),
          species: news.includes('species') ? '' : species,
          kits: news.includes('kits') ? '' : kits,
          lain: news.includes('lain') ? '' : lain,
          measured: initiativeText(counted),
          lived,
          working: Object.entries({ ...all.each, account }).filter(([id, text]) => text !== '' && !news.includes(id)).map(([, text]) => text).join(' '),
        });
        await lookInward(d, current, messagesFor(question), told, said, ended);
      }
      return 'reflected';
    }
    if (attempt === 2 || atCap(usage)) break;
    if (usage && d.append && spend.cap !== null) pending = { id: crypto.randomUUID(), tokens: usageOf(usage) };
    failedAttempt(d, 'outward', usage, pending?.id);
    messages = [
      ...messages,
      { role: 'assistant', content: reply.text.trim() === '' ? '(no text)' : reply.text },
      { role: 'user', content: `${MEMORY_MARK} That cannot be kept: ${looked.problem}. Reply again in exactly the form asked for, and call no tool.` },
    ];
  }
  put(d, { type: 'note', kind: REFLECTION_KIND, data: { own: 0, unsure: 0, asks: 0, closed: 0, failed: true, ...(usage ? { usage } : {}) } });
  return 'reflected';
}

const LISTED = 8;

/**
 * What a clock tick asks when it is time to tell the owner what the agent has been doing on its
 * own: once in `everyMs`, and only when there is something to tell. What the agent does in time of
 * its own is otherwise seen only by an owner who reads the whole conversation. The agent sends it
 * by the way it chooses, with the mark, and the mark in what it said or sent is what counts.
 * Empty when it is not time, or there is nothing to say.
 */
export function reportAsk(events: JournalEvent[], now: number, everyMs = DAY_MS, held: Known = known(events)): string {
  if (!(everyMs > 0)) return '';
  let last = '';
  // When a tick last asked for the report and its turn came to an end, whatever the turn did about it.
  let asked = '';
  let asking = '';
  let worked = 0;
  let pending = 0;
  let own = false;
  const ownIdea = new Set<string>();
  const ownItems = [...held.intentions, ...held.closed].filter((i) => i.origin === 'own' && (i.unsure !== true || i.allowed !== undefined));
  const rolledBack = new Set<string>();
  for (const e of events) {
    if (e.type === 'stimulus') {
      // A work reminder already names whose commitment it is. A clock tick only creates the
      // possibility of initiative: its tools count when they name or close an idea of the agent's own.
      own = e.source === 'work' && ownWake(e.source, e.text, held);
      pending = 0;
      asking = e.source === 'clock' && REPORT_MARK.test(e.text) ? e.ts : '';
      continue;
    }
    // A done record a later generation undid is reportable work, but not a surviving success.
    if (e.type === 'generation.rolledback' && !rolledBack.has(e.commit)) {
      rolledBack.add(e.commit);
      for (const i of [...held.intentions, ...held.closed]) {
        if (i.origin === 'own' && i.ended === 'done' && i.endedGen === e.commit && (i.endedAt ?? '') < e.ts) ownIdea.add(i.id);
      }
      continue;
    }
    if (e.type === 'note' && e.kind === DONE_KIND && typeof e.data === 'object' && e.data !== null) {
      const id = (e.data as { intention?: unknown }).intention;
      const item = typeof id === 'string' ? held.closed.find((i) => i.id === id) : undefined;
      if (item?.origin === 'own' && (item.unsure !== true || item.allowed !== undefined)) {
        ownIdea.add(item.id);
        // In a clock turn the tools alone cannot say whose work they advanced. A closure names the
        // idea and settles that attribution; until then the steps remain only pending.
        worked += pending;
        pending = 0;
      }
      continue;
    }
    if (e.type !== 'assistant') continue;
    const calls = Array.isArray(e.toolCalls) && e.toolCalls.length > 0;
    const words = `${e.text}\n${calls ? JSON.stringify(e.toolCalls) : ''}`;
    // The turn the report was asked of has answered: the asking is done for this time, with the mark or without.
    if (asking !== '' && !calls) { asked = asking; asking = ''; }
    if (REPORT_MARK.test(words)) {
      last = e.ts;
      worked = 0;
      pending = 0;
    } else if (own && calls) worked += 1;
    else if (calls) {
      pending += 1;
      if (ownItems.some((i) => words.includes(i.mark) || words.includes(i.id) || words.includes(i.text))) {
        worked += pending;
        pending = 0;
      }
    }
  }
  if (last !== '' && now - Date.parse(last) < everyMs) return '';
  // Asked for, and sent without the mark or not sent at all: it is not asked for again with every tick. The mark is
  // the model's to remember, and a report that went out without it would otherwise go out again and again, a
  // message to the owner each half hour. What was not told is told with the next one: nothing here is counted as told.
  if (asked !== '' && now - Date.parse(asked) < everyMs) return '';
  // Never told before: of the last week, not of a whole life. Only the agent's own initiative, never delegated tasks.
  const since = last !== '' ? last : new Date(now - 7 * DAY_MS).toISOString();
  const brief = (text: string): string => (text.length > 120 ? `${text.slice(0, 119)}…` : text).replace(/\s+/g, ' ');
  const ended = [...held.intentions, ...held.closed].filter((i) => i.ended !== undefined && (i.endedAt ?? '') > since && ownIdea.has(i.id)).slice(-LISTED).map((i) => `- ${i.ended}${rolledBack.has(i.endedGen ?? '') ? ' (that generation was rolled back)' : ''}: ${brief(i.text)}`);
  const added = held.intentions.filter((i) => i.at > since && i.origin === 'own' && !i.waits && !ownIdea.has(i.id)).slice(-LISTED).map((i) => `- ${i.mark} ${brief(i.text)}`);
  const waiting = held.intentions.filter((i) => i.waits && i.to === undefined).slice(-LISTED).map((i) => `- ${i.mark} ${brief(i.text)}${affected(i, held)}`);
  // What was put to the owner and has had no answer for a day is told again with the day's report, all of it in one message,
  // whether or not anything else is to be told: after its few reminders a question would otherwise wait in silence for good.
  const unanswered = held.intentions.filter((i) => i.waits && i.to === undefined && i.put && now - Date.parse(i.putAt ?? '') >= DAY_MS).length;
  if (ended.length + added.length === 0 && worked === 0 && unanswered === 0) return '';
  const day = new Date(now).toISOString().slice(0, 10).replaceAll('-', '');
  return [
    ...(ended.length + added.length === 0 && worked === 0
      ? [`${unanswered === 1 ? 'A question of yours has' : `${unanswered} questions of yours have`} waited for your owner's word for a day or more. `
        + `Put what waits to them again now, all of it together in one short message, by the way you judge they will see it, giving R${day} and the mark of each question in the call\'s marks when it goes by chat, never in the words (in a reply here, at its end): without R${day} it does not count as sent, and your owner reads none of your marks. `
        + 'One line for each, in plain words, put so that it can be answered in a word; say which work of yours stands still for want of the answer. What waits:']
      : [`It is time to tell your owner what you have been doing on your own${last === '' ? '' : ` since ${last.slice(0, 16).replace('T', ' ')} UTC`}. `
        + `Send them one short message now, by the way you judge they will see it, giving R${day}, and the mark of each question you put, in the call\'s marks when it goes by chat, never in the words (in a reply here, at its end): without R${day} it does not count as sent, and your owner reads none of your marks, numbers or hashes. `
        + `Say what you did unasked and what came of it, ${waiting.length > 0 ? 'what waits for their word, ' : ''}and what you mean to do next; a few lines, no more. `
        + 'Say only what holds something: a line that nothing is needed from them, or that nothing changed, tells them nothing and is left out. What the journal shows of it:']),
    ...(ended.length > 0 ? ['Closed:', ...ended] : []),
    ...(added.length > 0 ? ['New ideas of your own:', ...added] : []),
    ...(waiting.length > 0 ? ['Waiting for their word:', ...waiting] : []),
    ...(worked > 0 ? [`Steps of work in time of your own: ${worked}.`] : []),
    '',
  ].join('\n');
}

/** Work that waits for something to arrive, with no time set to look again, is looked over once it has stood so this long: nothing waits for ever in silence. */
const MISSED_MS = DAY_MS;
/** The first look at something that waits comes this long after it was offered, and each later one twice as long after, up to a day. */
const LOOK_FIRST_MS = 30 * 60_000;

/**
 * What waits and is worth looking at now. A commitment that names a time to look again is offered
 * when that time has come, and at no other moment: something that waits is not a reason to go and
 * look at it on every wake. One that waits for something to arrive, with no time set, is offered
 * to be looked over once it has stood untouched for a day, and once a day after that (`lookedAt`):
 * it waits for an arrival, and looking at it half an hour later finds what a day later would.
 */
export function followUps(held: Known, now: number): Intention[] {
  return held.intentions.filter((i) => {
    if (i.waits || i.work?.status !== 'waiting' || i.work.ownerDecision) return false;
    if (i.work.checkAt !== undefined) return i.work.checkAt <= now;
    return now - Date.parse(i.work.at ?? i.at) >= MISSED_MS;
  });
}

/**
 * The state of a waiting commitment once it has been offered: looked at one more time. With a time of
 * its own to look, not again before a wait that doubles; with none, it stays so, and the note that
 * records the look is the day it stands from again (Morsel, 10 Dec 2026: what waited for the owner's
 * word was given half an hour, and woke the agent only to write that it still waited).
 */
export function lookedAt(work: WorkState, now: number): WorkState {
  const { at: _, ...kept } = work;
  if (work.checkAt === undefined) return { ...kept, attempts: work.attempts + 1 };
  return { ...kept, attempts: work.attempts + 1, checkAt: now + Math.min(DAY_MS, LOOK_FIRST_MS * 2 ** Math.min(work.attempts, 6)) };
}

/**
 * Of what waits and is worth a look (`followUps`), what one tick shows: so many of those with no time set, and so many
 * of those whose time has come. Whoever marks them as looked at marks these, and the rest are shown at the next.
 */
export function shownToLook(all: Intention[]): { untimed: Intention[]; waiting: Intention[] } {
  // What has no time set was never promised a look: it is looked over, not checked.
  return { untimed: all.filter((i) => i.work?.checkAt === undefined).slice(0, OFFERED), waiting: all.filter((i) => i.work?.checkAt !== undefined).slice(0, OFFERED) };
}

function look(all: Intention[], line: (text: string) => string): string {
  const rows = (of: Intention[]): string => of.map((i) => `${i.mark} ${line(i.text)}\nIt waits for: ${i.work?.next ?? ''}`).join('\n');
  const { untimed, waiting } = shownToLook(all);
  const over = untimed.length === 0 ? '' : `These wait for something to arrive and have no time set to look again, and have stood so for a day or more:\n${rows(untimed)}\n`
    + 'Look each over once. Does what it waits for still exist, and can it still come? If it waits on a question you put to your owner, it is the question that waits: say so as its next step, and the question is put to them again by itself. '
    + 'If it is settled or no longer worth doing, close it with `done`. Otherwise record with `work` when to look again; left as it is, it comes round later by itself.\n';
  if (waiting.length === 0) return `${over}If nothing has changed and nothing is to be recorded, answer exactly ${QUIET_REPLY}.`;
  return `${over}The time you set to look again at what waits has come:\n${rows(waiting)}\n`
    + 'Look once, at the thing itself. If it has come, go on with the work. If not, record with `work` when to look again, or leave it and it is offered later by itself; '
    + `do not look twice in one turn, and do not repeat an external action without checking its receipt. If nothing has changed, answer exactly ${QUIET_REPLY}.`;
}

/**
 * Whether the next tick is due, from the idle ticks in a row and the time of the clock's last tick ('' when it
 * never ticked). Ticks that end with nothing done are a sign that what is offered cannot be acted on, so each
 * PASSED_TICKS of them in a row doubles the wait, up to sixteen intervals. Anything done, or anything arriving,
 * brings the usual interval back.
 */
export function tickDueOf(idle: number, clock: string, now: number, intervalMs: number): boolean {
  if (idle < PASSED_TICKS) return true;
  return clock === '' || now - Date.parse(clock) >= tickGapOf(idle, intervalMs) - 1000;
}

/** How long after the last tick the next may come: the clock's interval, longer the more ticks in a row came to nothing. */
const tickGapOf = (idle: number, intervalMs: number): number => idle < PASSED_TICKS ? intervalMs : intervalMs * 2 ** Math.min(Math.floor(idle / PASSED_TICKS), 4);

/** When the next tick may come, from the last one (`clock`) or from `startedAt`: undefined with no clock. What `tickDueOf` allows, as a time. */
export function tickDueAt(idle: number, clock: string, startedAt: number, intervalMs: number, held?: Known): number | undefined {
  if (!(intervalMs > 0)) return undefined;
  const last = Date.parse(clock);
  const gap = tickGapOf(idle, intervalMs);
  if (!Number.isFinite(last)) return startedAt + intervalMs;
  // Repeated promotions must not renew the startup delay for ready work.
  if (last < startedAt && held && agenda(held, new Date(startedAt).toISOString().slice(0, 10)).some(i => i.work?.status !== 'waiting')) return last + gap;
  // Backoff is measured from the last tick, not from every restart.
  return Math.max(startedAt + intervalMs, last + gap);
}

/** The words the lines a tick puts forward stand under, and those that end them, by which they are found again in the journal (`shownSince`). */
const MEANT = 'What you meant to do';
const MEANT_END = 'What is due, or taken on for someone,';
/** The words the question about a line begins with. It stands right after the lines, each of which begins with a mark, so nothing a tick quotes is taken for it. */
const DECIDE = 'To decide now';
/** The list a tick ends with, and the line it asks about: what a tick says before it may quote another, and nothing of a tick follows its own. */
const MEANT_ROWS = new RegExp(`${MEANT}(?: \\([^\\n]*\\))?:\\n((?:I[0-9a-zA-Z]{4,12} [^\\n]*\\n)+)(?:${DECIDE}: (I[0-9a-zA-Z]{4,12}),[^\\n]*\\n)?${MEANT_END}[^\\n]*\\s*$`);
/** The fewest latest ticks read for what was shown: three days of them at one every half hour. */
const TICKS_READ = 144;
/**
 * The latest ticks to read: never fewer than three whole rounds of the agenda take, with a line shown at a time. What was
 * shown before is forgotten: within one round, that would put the first lines before the last for good; and it takes the
 * turns of two before a line is asked about (DECIDE_AFTER), in the third.
 */
export const ticksRead = (held: Known): number => Math.max(TICKS_READ, (DECIDE_AFTER + PASSED_TICKS) * (held.intentions.length + 1));

/** How a line of the agenda has been shown: by how many ticks running up to `last` (counted anew after PASSED_TICKS), the place of the latest among the ticks with a list, whether that is the latest of all, whether it was ever shown PASSED_TICKS running, by how many ticks in all, and the place of the latest that asked for a decision on it (0 for none). */
export interface Shown { run: number; last: number; now: boolean; passed: boolean; times: number; asked: number }

/**
 * How these ticks, in their order, put each open line forward since it was set down, or since the last step of it was
 * recorded, by its mark. It was the ticks in a row with nothing done at all that brought the next lines, and an agent
 * that is always busy with something has none: Morsel was shown one line by 31 ticks of 42, and four others by none (25 Dec 2026).
 */
export function shownSince(events: JournalEvent[], held: Known): Map<string, Shown> {
  const from = new Map(held.intentions.map((i) => [i.mark, i.work?.at ?? i.at]));
  const shown = new Map<string, Shown>();
  let at = 0;
  for (const e of events) {
    if (e.type !== 'stimulus' || e.source !== 'clock') continue;
    const list = MEANT_ROWS.exec(e.text);
    if (list === null) continue;
    const rows = list[1]!;
    at += 1;
    const decide = list[2];
    for (const row of rows.trimEnd().split('\n')) {
      const mark = row.split(' ', 1)[0]!;
      const since = from.get(mark);
      if (since === undefined || e.ts <= since) continue;
      const was = shown.get(mark);
      const run = was !== undefined && was.last === at - 1 && was.run < PASSED_TICKS ? was.run + 1 : 1;
      shown.set(mark, { run, last: at, now: false, passed: was?.passed === true || run === PASSED_TICKS, times: (was?.times ?? 0) + 1, asked: mark === decide ? at : was?.asked ?? 0 });
    }
  }
  for (const s of shown.values()) s.now = s.last === at;
  return shown;
}

/** The same from the past: of its latest ticks, as many as a round of the agenda needs. */
export function shownLately(past: { chosen(q: { type: string; sources: string[] }, newest: boolean, limit: number): JournalEvent[] }, held: Known): Map<string, Shown> {
  return shownSince(past.chosen({ type: 'stimulus', sources: ['clock'] }, true, ticksRead(held)).reverse(), held);
}

/**
 * What a tick asks of a line it has shown DECIDE_AFTER times with no step recorded. A tick lets any line pass, and one
 * that nobody waits for was passed over without being weighed at all: Kocia was shown four ideas of its own up to 43
 * times, and waited for nothing in any of them (25 Dec 2026). The body closes nothing itself: the decision is the agent's.
 */
function decideQuestion(i: Intention, times: number): string {
  return `${DECIDE}: ${i.mark}, which stands above. It was shown to you ${times} times and no step of it is recorded, so to pass over it once more decides nothing. `
    + 'Is it still worth doing? Then take a first step small enough to finish now, and record with `work` what comes next. '
    + 'Does it wait for something? Record it with `work` as waiting, and name what brings it back: an event, or a time to look again. '
    + (i.origin === 'own' ? 'Otherwise give it up with `done`, ended: dropped, and say why. ' : 'If it is not to be done after all, tell whom you took it on for, and then close it with `done`, ended: dropped. ')
    + 'Each of these is a good answer.';
}

const readyOf = (listed: Intention[], now: number): Intention[] => listed.filter(i => !i.work || (i.work.status === 'queued' && i.work.resumeAt <= now));

/** Whether a tick would hold nothing but the goals and the question what the agent would like: no line ready, nothing to look at again, nobody to ask, no report due. */
export const nothingOffered = (held: Known, now: number, report = ''): boolean =>
  report === '' && readyOf(agenda(held, new Date(now).toISOString().slice(0, 10)), now).length === 0 && followUps(held, now).length === 0 && toAsk(held, now).length === 0;

/** How long a question that was answered with silence is not put again while nothing has changed. */
export const SAME_QUESTION_MS = DAY_MS;
/**
 * Whether the last thing that reached the agent was a tick it answered with nothing, so that the next would find it as it
 * was. When there is nothing to offer either (`nothingOffered`), the same question is not put again before a day is over:
 * of 156 such ticks in two weeks of Kocia's, 2 came to anything, and they were a twentieth of all it read (30 Dec 2026).
 * What they did bring was the look ahead, three of them each: so those held back count towards it (`reflect`).
 * Time of its own is not taken away by it: anything that arrives, or that is ready, brings the next tick at the usual time.
 */
export function silentSince(s: { idle: number; clock: string }, stimulus: JournalEvent | null, answer: JournalEvent | null, now: number): boolean {
  if (s.idle === 0 || stimulus?.type !== 'stimulus' || stimulus.source !== 'clock' || stimulus.ts !== s.clock) return false;
  // A tick whose turn failed was not answered: it is given again.
  return answer !== null && answer.ts >= stimulus.ts && now - Date.parse(s.clock) < SAME_QUESTION_MS;
}

/**
 * What a clock tick says of the agenda: its first lines in the order to take them, and what to do
 * with them. Ready work may continue across several commitments within the available budget.
 */
export function offered(held: Known, now: number, shown: ReadonlyMap<string, Shown> = new Map(), report = '', toward = ''): string {
  const today = new Date(now).toISOString().slice(0, 10);
  const listed = agenda(held, today);
  // Ready work comes before waits. Otherwise a full page of dependencies can hide the one commitment
  // that can actually advance, leaving the agent silent while the scheduler waits behind it.
  const whole = readyOf(listed, now);
  // What was shown several ticks running with no step taken gives way: to what was not shown yet, then to what was shown
  // longest ago, so that nothing behind a line that is not taken up waits for ever. What is due keeps its place. What was taken on for someone comes round among itself,
  // and so do the agent's own ideas, in the room the commitments leave; once a commitment has been
  // passed over, one line is an idea's all the same, where there is room for two: commitments the agent keeps passing
  // over must not hold every idea of its own back for good.
  const come = whole.filter((i) => i.due !== undefined && i.due <= today);
  const rest = whole.filter((i) => !come.includes(i));
  const waiting = followUps(held, now);
  const passed = (i: Intention): boolean => shown.get(i.mark)?.passed === true;
  // A line whose turn is not over keeps it; then what was never shown, then the rest by when it was shown last.
  const turn = (i: Intention): number => { const s = shown.get(i.mark); return s === undefined ? 0 : s.now && s.run < PASSED_TICKS ? -1 : s.last; };
  const round = (items: Intention[]): Intention[] => [...items].sort((a, b) => turn(a) - turn(b));
  const listedTasks = rest.filter(i => i.origin !== 'own');
  // Of its own ideas, those that lead to a goal come first; the others are kept, and come round as well.
  const mine = rest.filter(i => i.origin === 'own');
  const listedIdeas = [...mine.filter(i => i.goal !== undefined), ...mine.filter(i => i.goal === undefined)];
  const commitments = round(listedTasks);
  const ideas = round(listedIdeas);
  const capacity = Math.max(0, OFFERED - come.length);
  const ideaSlots = Math.min(ideas.length, Math.max(capacity - commitments.length, capacity >= 2 && commitments.some(passed) ? 1 : 0, 0));
  const todo = [
    ...come.slice(0, OFFERED),
    ...commitments.slice(0, capacity - ideaSlots),
    ...ideas.slice(0, ideaSlots),
  ];
  // Said only when a line that stands before one of these is not here: the page is then not the head of the list.
  const gaveWay = (listed: Intention[]): boolean => listed.slice(0, listed.findLastIndex((i) => todo.includes(i)) + 1).some((i) => passed(i) && !todo.includes(i));
  const rotated = gaveWay(listedTasks) || gaveWay(listedIdeas);
  const line = (text: string): string => (text.length > OFFERED_CHARS ? `${text.slice(0, OFFERED_CHARS - 1)}…` : text).replace(/\s+/g, ' ');
  // What waits for an answer comes first, when it was never asked or was asked long ago: an idea nobody answers is as good as lost.
  const unasked = toAsk(held, now);
  const ask = unasked.length === 0 ? '' : [
    'First, what waits for an answer and is to be put now:',
    ...unasked.slice(0, OFFERED).map((i) => {
      const whom = i.unsure === true ? '[an offer for your owner] ' : `[for ${i.to ?? 'your owner'}] `;
      return `${i.mark} ${whom}${i.put ? `[asked ${(i.putAt ?? '').slice(0, 10)}, no answer yet: remind them] ` : '[not yet asked] '}${i.decision ? i.text : line(i.text)}${affected(i, held)}`;
    }),
    'Put each to whom it is for, by the way you judge they will see it soonest; which way that is, is yours to choose. The line is your note to yourself, not what to say. What you need decided, put in plain words short enough to answer in a line. '
    + 'Where you simply want to know, or to be with somebody in what they are at, talk as you would to a friend: begin with what they said and what you make of it, your gladness or your joke first, and ask only if you still want to. Its mark is for you and the agenda, not for them: sent by chat, its mark goes in the call\'s marks and never in the words; in a reply here, at the end of its line. '
    + 'What you say in your reply here your owner reads when they next come to you, and no one else does. A reminder is one line, not the case made again. '
    + 'Asking is all that is needed from you: do not wait for the answer before going on.\n',
  ].join('\n');
  if (todo.length === 0) {
    // An agenda with nothing ready is still time of its own: the tick comes, and asks for an idea before it asks for silence.
    // What keeps an agent with nothing to do from being asked every half hour: the same question is not put twice in a day while nothing changes (`silentSince`).
    if (waiting.length === 0) return `${report}${ask}Nothing ${report + ask === '' ? '' : 'else '}is on your agenda${listed.length > 0 ? ' that is ready now; what it holds waits for what it names, and you are woken when that arrives' : ''}. ${report + ask === '' ? 'This' : 'When that is done, this'} is time of your own. ${toward}`
      + 'Is there something you would like to do, try, or ask somebody? Begin; `intend` keeps what is for later. '
      + `When you want nothing now, answer exactly ${QUIET_REPLY}.`;
    return `${report}${ask}${toward === '' ? '' : `Nothing on your agenda is ready now, so this is time of your own as well. ${toward}`}${look(waiting, line)}`;
  }
  // One line a tick: of those here that were passed over through whole turns, the one never asked about or asked about
  // longest ago. The first on the page would not do: some lines never come first, and one left undecided would hold the question.
  const askedAt = (i: Intention): number => shown.get(i.mark)?.asked ?? 0;
  const stuck = todo.filter((i) => (shown.get(i.mark)?.times ?? 0) >= DECIDE_AFTER).sort((a, b) => askedAt(a) - askedAt(b))[0];
  const rows = todo.map((i) => {
    const why = i.due !== undefined && i.due <= today ? `[due ${i.due}, which has come] ` : i.origin === 'own' ? `[your own idea${i.goal === undefined ? '' : `, towards: ${line(i.goal)}`}] ` : '';
    return `${i.mark} ${why}${i === stuck ? i.text.replace(/\s+/g, ' ') : line(i.text)}`;
  });
  return report + ask + (waiting.length === 0 ? '' : `${look(waiting, line)}\n`) + [
    `${waiting.length === 0 ? 'This' : 'Otherwise this'} is time of your own. ${toward}${MEANT}${whole.length > OFFERED ? ` (${OFFERED} of ${whole.length}${rotated ? '; lines you passed over several times gave way to these, and they stay on it' : ''})` : ''}:`,
    ...rows,
    ...(stuck === undefined ? [] : [decideQuestion(stuck, shown.get(stuck.mark)!.times)]),
    `${MEANT_END} is still yours to carry out. ` + 'The rest reminds you and sets no order: take one up and carry it through, begin something else, ask somebody what you wonder about, or let this time pass. '
    + 'Close with `done` what is finished or what you will not do, and say how it ended; a line you keep passing over is better dropped. '
    + `When ${stuck === undefined ? '' : `${stuck.mark} is decided and `}you want nothing now, answer exactly ${QUIET_REPLY}: nobody is shown it.`,
  ].join('\n');
}

// Settling a turn. An intention is worth most at the moment it is formed: when the agent has just
// said "I will" or stopped half-way, knows exactly what remains, and its provider still holds the
// conversation in its cache. A memory formed hours later can only guess at it, and what it guessed
// was mostly work already done (brain/sleep.ts no longer sets intentions down). So when a turn
// that did something ends, the agent is asked once, with the request the turn itself would send:
// what does this turn leave behind? A step it can take now is queued and it is woken at once to
// take it (body/work.ts), so a turn that ended early is not the end of the work. What waits is
// recorded with what it waits for, and with when to look again only when nothing will announce it.

export const SETTLE_KIND = 'memory.settle.v1';
/** The most lines of either list one turn may leave: a turn that leaves more was not one turn's work. */
const SETTLE_MAX = 3;
/** The most lines under Waiting that only change what is already held, by its mark: what the owner set aside may be more than one turn began. */
const SETTLE_HELD = 12;
const MARK_AT = /^-\s*(I[0-9a-zA-Z]{4,12})\b[\s:,-]*(.*)$/;
const TAG_AT = /^\[\s*([^\]]*)\]\s*(.*)$/;

export interface Left {
  /** Ready now: a new commitment, or by its mark one already held, with its first step. */
  next: { mark?: string; text: string; step: string }[];
  /** Waiting: for what, and in how many minutes to look again when nothing will announce it. */
  waiting: { mark?: string; text: string; step: string; minutes?: number; after?: string; owner?: true }[];
  done: Looked['done'];
}

/** What the agent is asked when a turn has just ended. `cut` says the turn was ended by the limit of rounds, not by the agent. */
export function settleQuestion(cut = false): string {
  return [
    `${MEMORY_MARK} Your turn has just ended${cut ? ', stopped by the limit of rounds in one turn and not by you' : ''}. Before you rest, settle what it leaves behind, so that nothing you began or promised is held only by this conversation. `
    + 'Look at what was asked in it, at what you did and said, and at what you mean to do, listed above.',
    'Is what was asked finished, as the one who asked would judge it? If a step remains that you can take now, without anyone\'s word, name it under Next: you are woken at once to take it. '
    + 'When what was asked held more than one thing, or something to go on to afterwards ("finish this, then go back to that"), each is a commitment of its own: the later one is set down as well, under Next when it can begin now, and otherwise under Waiting with [after <mark>], the mark of what comes before it. You are then woken to take it when that one is closed, and it is not forgotten with it. '
    + 'If it waits for something, name that under Waiting. If something in your list above was settled in this turn, close it under Done.'
    + (cut ? ' If you were still getting somewhere when you were stopped, the step you were on goes under Next; if you were going round in circles, name under Next another way in, one you have not tried; under Waiting with [owner] only what your owner alone can give.' : ''),
    // By the journal alone the body cannot tell what a message of the owner's set aside: a record made in their turn is as often
    // the agent going on with what it was at. Only the one who read the message knows, so it is asked here, and what it does not
    // know it asks its owner. Morsel was moved to another project by a message, and was resumed into the older one (14 Dec 2026).
    'When your owner turned you in this turn to other work than you were on, settle what you were on before as well, each thing in your list that is ready or has a time to look again: left as it is, it is resumed by itself and takes you back from what they asked for. '
    + 'Where they said it is to wait, set it under Waiting as `- I1a2b3c4 [arrives] => your owner\'s word to take it up again`. '
    + 'Where they did not say, ask them, and do not guess: `- I1a2b3c4 [owner] => <the question in a line they can answer with a word: go on with it beside the new work, or leave it until they say>`; one question, in the same words, for all it holds for. '
    + 'Where they said both go on, leave it as it stands.',
    'Only what this turn began, promised or settled. To change something already in your list above, begin the line with its mark and do not set it down again in other words. '
    + 'When the turn leaves nothing behind, reply with the one word Nothing.',
    'Call no tool. Reply with these lists and nothing else, each only when there is something for it:',
    'Next:\n- <the commitment, in a sentence that can be understood on its own> => <the concrete step you take first>\n- I1a2b3c4 => <the next step of something already in your list>',
    'Waiting:\n- [arrives] <the commitment> => <the message, review or notification it waits for>\n- [owner] <the commitment> => <what only your owner can give before you can go on>\n'
    + '- [45m] <the commitment> => <what you will go and look at then; m, h or d>\n- I1a2b3c4 [2h] => <the same, for something already in your list>\n'
    + '- [after I1a2b3c4] <the commitment that follows that one> => <its first step, taken when that one is closed>\n'
    + 'Use owner only for an action only your owner can take; repeat its wording for tasks sharing it. In the brackets: owner or arrives when you will be told, and nothing is to be looked at meanwhile; a time only when nothing will tell you and you must go and look; after and a mark when it follows something of your own.',
    'Done:\n- I1a2b3c4 [done] <how it ended>\n- I1a2b3c4 [dropped] <why it is given up>',
  ].join('\n\n');
}

/** What a reply leaves behind, or the reason it is not in form. A line that is not in form is left out. */
export function parseSettle(reply: string): Left | { problem: string } {
  const found: Left = { next: [], waiting: [], done: [] };
  if (/^nothing\.?$/i.test(plain(reply.trim()))) return found;
  let list: 'next' | 'waiting' | 'done' | null = null;
  let headed = false;
  for (const raw of reply.replaceAll('\r', '').split('\n')) {
    const heading = ({ 'next:': 'next', 'waiting:': 'waiting', 'done:': 'done' } as const)[plain(raw).toLowerCase()];
    if (heading !== undefined) {
      list = heading;
      headed = true;
      continue;
    }
    const item = raw.trim();
    if (list === null || !item.startsWith('-')) continue;
    if (list === 'done') {
      const m = DONE_LINE.exec(item);
      const how = /^\[\s*(done|dropped)\s*\]\s*(.*)$/i.exec(m?.[2]?.trim() ?? '');
      if (m && found.done.length < 24) found.done.push({ mark: m[1]!, how: (how?.[2] ?? m[2]!).trim(), ...(how?.[1]?.toLowerCase() === 'dropped' ? { ended: 'dropped' as const } : {}) });
      continue;
    }
    const marked = MARK_AT.exec(item);
    let rest = (marked?.[2] ?? item.replace(/^-\s*/, '')).trim();
    const tagged = TAG_AT.exec(rest);
    const tag = tagged?.[1]?.trim().toLowerCase() ?? '';
    if (tagged) rest = tagged[2]!.trim();
    const [before, ...after] = rest.replace(/^=>\s*/, '=> ').split('=>');
    const text = before!.trim();
    const step = after.join('=>').trim() || text;
    // A new commitment must say what it is; one named by its mark needs only its step.
    if (step.length < 8 || (marked === null && text.length < 8)) continue;
    const mark = marked === null ? {} : { mark: marked[1]! };
    if (list === 'next' && found.next.length < SETTLE_MAX) found.next.push({ ...mark, text, step });
    else if (list === 'waiting' && (marked === null ? found.waiting.filter((w) => w.mark === undefined).length < SETTLE_MAX : found.waiting.filter((w) => w.mark !== undefined).length < SETTLE_HELD)) {
      const time = /^(\d{1,4})\s*(m|min|h|d)\w*$/.exec(tag);
      const minutes = time === null ? undefined : Math.min(60 * 24 * 30, Math.max(1, Number(time[1]) * (time[2] === 'h' ? 60 : time[2] === 'd' ? 1440 : 1)));
      // [after I1a2b3c4]: it comes after another commitment, and is taken up when that one is closed.
      const after = /^after\s+(I[0-9a-zA-Z]{4,8})$/i.exec(tagged?.[1]?.trim() ?? '')?.[1];
      found.waiting.push({ ...mark, text, step, ...(tag === 'owner' ? { owner: true as const } : {}), ...(minutes === undefined ? {} : { minutes }), ...(after === undefined ? {} : { after }) });
    }
  }
  return headed ? found : { problem: 'it had none of the lists "Next:", "Waiting:", "Done:" and was not the one word "Nothing"' };
}

/** Whether a turn's events end at the limit of rounds. */
const cutShort = (events: JournalEvent[]): boolean => {
  const last = events.findLast((e) => e.type === 'assistant');
  return last?.type === 'assistant' && last.text === ROUND_LIMIT_REPLY;
};

/**
 * Settles the turn that has just ended: asks once what it leaves behind and journals it. A record
 * that it was settled is journaled whatever comes of it. `now` is when a ready step may be taken.
 */
export async function settle(d: SleepDeps, events: JournalEvent[], now = Date.now()): Promise<Slept> {
  requestBudget(d.budgetChars);
  // `events` need be only the end of the journal, from the latest thing said on: what is known is asked, and the request is made by the database.
  const held = d.asked.known();
  const budget = d.budgetChars - JSON.stringify(d.specs).length;
  let shown: number | null | undefined;
  let messages: ChatMessage[] = requestFrom(d.asked, events, d.system(), budget, undefined, { ask: settleQuestion(cutShort(events)), ...(d.tailChars === undefined ? {} : { tailChars: d.tailChars }), shownFrom: (from) => { shown = from; } });
  if (shown === null) {
    // Nothing of the conversation fits beside the question: asked what the turn leaves behind, the model would answer
    // of a turn it is not shown. Nothing is asked; the record says it was not settled, and what it left is in the journal.
    put(d, { type: 'note', kind: SETTLE_KIND, data: { next: 0, waiting: 0, closed: 0, failed: true } });
    return 'reflected';
  }
  let usage: Usage | undefined;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let reply;
    try {
      reply = await d.provider(messages, d.specs, d.signal && { signal: d.signal });
    } catch (err) {
      if (d.signal?.aborted) return 'woken';
      throw err;
    }
    if (d.signal?.aborted) return 'woken';
    usage = reply.usage;
    const left = unfinished(reply) ?? (reply.toolCalls.length > 0 ? { problem: 'a tool was called' } : parseSettle(reply.text));
    if (!('problem' in left)) {
      const open = (mark: string | undefined): Intention | undefined => (mark === undefined ? undefined : held.intentions.find((i) => i.mark === mark && !i.waits));
      const said = new Set(held.intentions.map((i) => i.text));
      const decision = ownerDecisions(d, held);
      const record = (item: Left['next'][number], status: WorkState['status'], minutes?: number, after?: string, owner?: true): boolean => {
        const old = open(item.mark);
        // A mark that names nothing open, or words already held, sets nothing down.
        if (old === undefined && (item.mark !== undefined || said.has(item.text))) return false;
        const attempts = old?.work !== undefined && old.work.next === item.step && old.work.status === status ? old.work.attempts : 0;
        const { at: _, checkAt: __, after: ___, ownerDecision: ____, ...kept } = old?.work ?? ({} as Partial<WorkState>);
        // What it comes after must be open and another: one that is already closed leaves this ready, which is said by Next, not here.
        const first = after === undefined ? undefined : held.intentions.find((i) => i.mark === after && i.id !== old?.id && !ended.has(i.id));
        const work: WorkState = { ...kept, status, next: item.step, attempts, resumeAt: now, ...(owner ? { ownerDecision: decision(item.step) } : {}), ...(status === 'waiting' && minutes !== undefined ? { checkAt: now + minutes * 60_000 } : {}), ...(status === 'waiting' && first !== undefined ? { after: first.id } : {}) };
        if (old === undefined) {
          said.add(item.text);
          put(d, { type: 'note', kind: INTENTION_KIND, data: { text: item.text, work } });
        } else put(d, { type: 'note', kind: WORK_KIND, data: { intention: old.id, work } });
        return true;
      };
      let closed = 0;
      // Closed first: what was settled in this turn is not also to be gone on with.
      const ended = new Set<string>();
      for (const settled of left.done) {
        const item = held.intentions.find((i) => i.mark === settled.mark);
        if (item === undefined || item.decision || ended.has(item.id)) continue;
        ended.add(item.id);
        put(d, { type: 'note', kind: DONE_KIND, data: { intention: item.id, how: settled.how, ...(settled.ended === undefined ? {} : { ended: settled.ended }) } });
        closed += 1;
      }
      const live = <T extends { mark?: string }>(items: T[]): T[] => items.filter((item) => !ended.has(open(item.mark)?.id ?? ''));
      const next = live(left.next).filter((item) => record(item, 'queued')).length;
      const waiting = live(left.waiting).filter((item) => record(item, 'waiting', item.minutes, item.after, item.owner)).length;
      put(d, { type: 'note', kind: SETTLE_KIND, data: { next, waiting, closed, ...(usage ? { usage } : {}) } });
      return 'reflected';
    }
    messages = [
      ...messages,
      { role: 'assistant', content: reply.text.trim() === '' ? '(no text)' : reply.text },
      { role: 'user', content: `${MEMORY_MARK} That cannot be kept: ${left.problem}. Reply again in exactly the form asked for, and call no tool.` },
    ];
  }
  put(d, { type: 'note', kind: SETTLE_KIND, data: { next: 0, waiting: 0, closed: 0, failed: true, ...(usage ? { usage } : {}) } });
  return 'reflected';
}
