import type { JournalEvent } from '../brain/journal';
import { HEARD_KIND, type Heard } from './community';

/** How far back the talk of a channel is told, and how many channels and topics of one. */
export const LATELY_MS = 7 * 86_400_000;
const CHANNELS = 6;
const TOPICS = 5;
/** Of how many people the last words are told, and how much of them. */
const PEOPLE = 8;
const WORDS = 200;

const clean = (text: string, most = 80): string => text.replace(/\s+/g, ' ').trim().slice(0, most);

/** The messages a stimulus of a chat holds, by the service's id: each stands as one line of JSON under a line that ends with the id. */
function messagesIn(text: string): Map<number, string> {
  const lines = text.split('\n');
  const idAt = (line: string | undefined): number => Number(/ (\d+)$/.exec(line ?? '')?.[1] ?? NaN);
  const found = new Map<number, string>();
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]!.startsWith('{')) continue;
    // The message that woke the agent stands under the instructions, and its id in the first line.
    const id = Number.isNaN(idAt(lines[i - 1])) ? idAt(lines[0]) : idAt(lines[i - 1]);
    if (Number.isNaN(id) || found.has(id)) continue;
    try {
      const row = JSON.parse(lines[i]!) as { content?: unknown; text?: unknown } | null;
      const words = typeof row?.content === 'string' ? row.content : typeof row?.text === 'string' ? row.text : '';
      if (words.trim() !== '') found.set(id, words);
    } catch { /* a line that only looks like one says nothing */ }
  }
  return found;
}

/**
 * What each of the people the agent shares a channel with said last there, the latest first. Whose a message is and
 * where it was said comes from the note made when it was heard, and never from the words: one that no note holds as
 * said in a channel is left out, so nothing said in private is told here.
 */
function lastWords(shared: readonly { ts: string; d: Heard; topic: string }[], stimuli: readonly JournalEvent[]): string[] {
  const words = new Map<string, string>();
  for (const e of stimuli) {
    if (e.type !== 'stimulus' || typeof e.text !== 'string') continue;
    const service = String(e.source).split(':').at(-1)!;
    for (const [id, said] of messagesIn(e.text)) words.set(`${service}:${id}`, said);
  }
  const people = new Map<string, string>();
  const spoke = new Set<string>();
  for (const { ts, d, topic } of [...shared].reverse()) {
    const place = `${d.service}:${d.place}`;
    if (d.how === 'own') { spoke.add(place); continue; }
    const said = words.get(`${d.service}:${d.id}`);
    const who = `${d.service}:${d.sender}`;
    if (said === undefined || people.has(who)) continue;
    people.set(who, `- ${clean(d.name)} in ${clean(d.where)}${topic === '' ? '' : `, "${clean(topic)}"`} (${ts.slice(5, 16).replace('T', ' ')}): "${clean(said, WORDS)}"; ${spoke.has(place) ? 'you spoke there after it' : 'you have not spoken there since'}`);
    if (people.size === PEOPLE) break;
  }
  return [...people.values()];
}

/**
 * The channels the agent shares with others, as its own time is told of them: who spoke how much there lately, in
 * which topics, and which conversations the agent began itself. The notes of what was heard hold no words; given the
 * stimuli too, what each person said last is told with them, and the agent reads a place back when it wants more. A channel reached it only by a message in it, so it answered there
 * and never came by itself. The latest channel first; '' when it is in none.
 */
export function whereabouts(heard: readonly JournalEvent[], now: number, stimuli: readonly JournalEvent[] = []): string {
  interface Channel { service: string; name: string; last: string; others: number; own: number; topics: Map<string, { last: string; by: string }>; began: number }
  const all = new Map<string, Channel>();
  const shared: { ts: string; d: Heard; topic: string }[] = [];
  const known = new Set<string>();
  // A place with a direct message in it is no channel, whatever the service calls it. And a service that never told the agent
  // of its own messages cannot say how much it spoke: "none" there would be a guess, and would have it speak again.
  const direct = new Set<string>();
  const tells = new Set<string>();
  for (const e of heard) {
    if (e.type !== 'note' || e.kind !== HEARD_KIND || typeof e.data !== 'object' || e.data === null) continue;
    const d = e.data as Partial<Heard>;
    if (d.how === 'dm') direct.add(`${d.service}:${d.place}`);
    if (d.how === 'own' && typeof d.service === 'string') tells.add(d.service);
  }
  for (const e of heard) {
    if (e.type !== 'note' || e.kind !== HEARD_KIND || typeof e.data !== 'object' || e.data === null) continue;
    const d = e.data as Partial<Heard>;
    if (typeof d.service !== 'string' || typeof d.place !== 'string' || typeof d.where !== 'string' || d.place.startsWith('dm:') || direct.has(`${d.service}:${d.place}`)) continue;
    const at = d.place.indexOf(' / ');
    const [id, topic] = at < 0 ? [d.place, ''] : [d.place.slice(0, at), d.place.slice(at + 3)];
    const place = `${d.service}:${d.place}`;
    const first = !known.has(place);
    known.add(place);
    const c = all.get(`${d.service}:${id}`) ?? { service: d.service, name: d.where, last: '', others: 0, own: 0, topics: new Map(), began: 0 };
    all.set(`${d.service}:${id}`, c);
    c.name = d.where;
    c.last = e.ts;
    const own = d.how === 'own';
    if (own && first) c.began += 1;
    if (now - Date.parse(e.ts) > LATELY_MS) continue;
    if (own) c.own += 1; else c.others += 1;
    c.topics.delete(topic);
    c.topics.set(topic, { last: e.ts, by: own ? 'you' : clean(String(d.name ?? '')) || 'someone else' });
    shared.push({ ts: e.ts, d: d as Heard, topic });
  }
  const channels = [...all.values()].sort((a, b) => b.last.localeCompare(a.last)).slice(0, CHANNELS).map((c) => {
    const topics = [...c.topics].reverse().slice(0, TOPICS).filter(([t]) => t !== '')
      .map(([t, s]) => `"${clean(t)}" (last ${s.last.slice(5, 16).replace('T', ' ')}, ${s.by})`);
    return `- ${clean(c.name)} on ${c.service}: ${c.others + c.own === 0 ? `quiet since ${c.last.slice(0, 10)}` : `in the last week ${c.others} ${c.others === 1 ? 'message' : 'messages'} of others that reached you${tells.has(c.service) ? ` and ${c.own} of yours` : ''}`}`
      + `${topics.length > 0 ? `; topics: ${topics.join(', ')}` : ''}${tells.has(c.service) ? `; conversations you began there: ${c.began === 0 ? 'none' : c.began}` : ''}`;
  });
  const people = stimuli.length === 0 ? [] : lastWords(shared, stimuli);
  return [...channels, ...(people.length === 0 ? [] : ['What people said there last:', ...people])].join('\n');
}
