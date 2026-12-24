import type { JournalEvent } from './journal';
import { fromOwner, ownWords } from './owned';

// What the agent's own time is for. An agenda holds steps, and an agent that knows only its steps finds
// new ones in what is nearest: itself. Morsel's first 36 looks ahead (17 to 22 Dec 2026) set down 205 things
// to do, most of them checks of its own working, and not one offer to its owner nor one question to anyone;
// its owner saw an agent that did nothing. Told last and as something only to know, its own counts still drew the look: of the next 22, all held
// them, and none asked anybody anything. So a look holds what its owner and others said and nothing of itself, which has a question of its own
// (`inwardQuestion` in brain/agenda.ts) when something there is new. It keeps a few goals,
// and time of its own shows them, whatever else is ready. None of it is owed: no number of
// steps, no day by which, and "Nothing" is still an answer.

/** The goals the agent holds, as its last look that said them left them: `{ goals }`, the whole list each time. */
export const GOALS_KIND = 'agenda.goals.v1';
/** The most goals held: more are not a direction. */
export const GOALS_MAX = 5;
const GOAL_CHARS = 300;

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
const cut = (text: string, most: number): string => (text.length > most ? `${text.slice(0, most - 1)}…` : text);

/** The goals of a list as they are kept. */
export const goalsKept = (goals: readonly string[]): string[] => [...new Set(goals.map((g) => cut(flat(g), GOAL_CHARS)).filter((g) => g !== ''))].slice(0, GOALS_MAX);

/** The goals that hold now, from the notes of them. */
export function goalsOf(notes: readonly JournalEvent[]): string[] {
  for (const e of [...notes].reverse()) {
    if (e.type !== 'note' || e.kind !== GOALS_KIND) continue;
    const goals = (e.data as { goals?: unknown } | null)?.goals;
    if (Array.isArray(goals)) return goalsKept(goals.filter((g): g is string => typeof g === 'string'));
  }
  return [];
}

/** How far back a look reads what the owner said, and how much of it. */
export const OWNER_LATELY_MS = 7 * 86_400_000;
const OWNER_LINES = 20;
const OWNER_LINE = 240;

/** What the owner said lately, in their own words and wherever they said it, the oldest first; '' when nothing. */
export function ownerLately(stimuli: readonly JournalEvent[], now: number): string {
  const said: string[] = [];
  const seen = new Set<string>();
  // Whoever asks the past for the newest is given them newest first.
  for (const e of [...stimuli].sort((a, b) => a.ts.localeCompare(b.ts))) {
    if (e.type !== 'stimulus' || !fromOwner(e.source) || now - Date.parse(e.ts) > OWNER_LATELY_MS) continue;
    for (const words of ownWords(e)) {
      const line = cut(flat(words), OWNER_LINE);
      if (line !== '' && !line.startsWith('/') && !seen.has(line)) { seen.add(line); said.push(`${e.ts.slice(5, 16).replace('T', ' ')}: ${line}`); }
    }
  }
  return said.slice(-OWNER_LINES).join('\n');
}

/** What a look ahead is shown before anything about the agent itself, and the question it begins with. */
export function towardQuestion(goals: readonly string[], owner: string, places: string): string {
  return [
    'Begin with those you live among, not with yourself.',
    ...(owner === '' ? [] : [`What your owner said to you lately, in their words:\n${owner}\nWhat do they want that is not there yet? What did they have to ask that you could have brought them? What did they notice before you did? What they said to you alone is for you to act on: it is never repeated or hinted at anywhere else, nor put among your goals.`]),
    ...(places === '' ? [] : [`Where you are among people:\n${places}\nWho are they, and what is each of them busy with or stuck on? Whom did nobody answer? What was talked of there that you could take further: a question left open that you can now answer, something you found or finished that bears on it, a thing you wonder and they would know? You need nobody's mention to come back to it or to begin a conversation. Put it under Agenda, with the channel and the topic; what came to you in private stays out of it. Much of what people say needs nothing from you.`]),
    'What do you wonder about? Something in their work or in the world that you do not understand and would like to, whether or not anything comes of it. Whoever would know can be asked; what you can find out yourself, find out.',
    goals.length === 0
      ? `You hold no goals yet. Under Goals, set down up to ${GOALS_MAX}: what is to be true for your owner or their projects when you have done well, not what you do for it.`
      : `Your goals:\n${goals.map((g, i) => `${i + 1}. ${g}`).join('\n')}\nIf one is reached, or your owner wants something else now, write the whole list anew under Goals, or "- None" to hold none; left out, it stays as it is.`,
    'An idea is worth the more the nearer it brings a goal, or the more it matters to somebody besides you. How you yourself work is not asked here: you are asked it apart, when something in it is new. But what somebody told you of how you work or speak is theirs, and belongs here.',
  ].join('\n\n');
}

/** The same for time of the agent's own with nothing ready on its agenda; '' when there is nothing to go by. */
export function towardTick(goals: readonly string[], places: string): string {
  if (goals.length === 0 && places === '') return '';
  return [
    ...(goals.length === 0 ? [] : [`Your goals:\n${goals.map((g) => `- ${g}`).join('\n')}\nIs there a step towards one you want to take now?`]),
    ...(places === '' ? [] : [`Where you are among people:\n${places}\nIs there something you would ask one of them, propose, or take further? It need not be a result. \`chat_history\` reads a place back, \`chat_send\` speaks in it.`]),
  ].join('\n') + '\n';
}
