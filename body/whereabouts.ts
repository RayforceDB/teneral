import type { JournalEvent } from '../brain/journal';
import { HEARD_KIND, type Heard } from './community';

/** How far back the talk of a channel is told, and how many channels and topics of one. */
const LATELY_MS = 7 * 86_400_000;
const CHANNELS = 6;
const TOPICS = 5;

/**
 * The channels the agent shares with others, as its own time is told of them: who spoke how much there lately, in
 * which topics, and which conversations the agent began itself. From the notes of what was heard, which hold no words:
 * the agent reads a place back when it wants to. A channel reached it only by a message in it, so it answered there
 * and never came by itself. The latest channel first; '' when it is in none.
 */
export function whereabouts(heard: readonly JournalEvent[], now: number): string {
  interface Channel { service: string; name: string; last: string; others: number; own: number; topics: Map<string, { last: string; own: boolean }>; began: number }
  const all = new Map<string, Channel>();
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
    c.topics.set(topic, { last: e.ts, own });
  }
  const clean = (text: string): string => text.replace(/\s+/g, ' ').slice(0, 80);
  return [...all.values()].sort((a, b) => b.last.localeCompare(a.last)).slice(0, CHANNELS).map((c) => {
    const topics = [...c.topics].reverse().slice(0, TOPICS).filter(([t]) => t !== '')
      .map(([t, s]) => `"${clean(t)}" (last ${s.last.slice(5, 16).replace('T', ' ')}, ${s.own ? 'you' : 'someone else'})`);
    return `- ${clean(c.name)} on ${c.service}: ${c.others + c.own === 0 ? `quiet since ${c.last.slice(0, 10)}` : `in the last week ${c.others} ${c.others === 1 ? 'message' : 'messages'} of others that reached you${tells.has(c.service) ? ` and ${c.own} of yours` : ''}`}`
      + `${topics.length > 0 ? `; topics: ${topics.join(', ')}` : ''}${tells.has(c.service) ? `; conversations you began there: ${c.began === 0 ? 'none' : c.began}` : ''}`;
  }).join('\n');
}
