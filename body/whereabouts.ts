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

type Shared = { ts: string; d: Heard; topic: string };
const messageKey = (d: Heard): string => `${d.service}:${d.id}`;
const matchesId = (id: unknown, expected: string): boolean =>
  id === undefined || ((typeof id === 'string' || Number.isSafeInteger(id)) && String(id) === expected);

/** Read only message slots written by chat.take and chat.paused. Never resume searching
 * in attachments or participant notes, even for something shaped like a header. */
function messagesIn(service: string, text: string): [number, string][] {
  const lines = text.split('\n');
  const title = lines[0].split(' ')[0];
  if (title.toLowerCase() !== service) return [];
  const label = /^(stream|channel|room|message) (\d+)$/;
  const rows: [number, string][] = [];
  let i = 1;
  const take = (id: number): boolean => {
    if (!Number.isSafeInteger(id) || !lines[i]?.startsWith('{')) return false;
    rows.push([id, lines[i++]]);
    if (lines[i]?.startsWith('(This message is cut short: ')) i++;
    return true;
  };
  const batch = (prefix: string, kind?: string): void => {
    while (i < lines.length && lines[i].startsWith(prefix)) {
      const match = label.exec(lines[i].slice(prefix.length));
      if (!match || (kind && match[1] !== kind)) break;
      i++;
      if (!take(Number(match[2]))) break;
    }
  };
  if (lines[0] === `${title} messages.`) {
    batch(`${title} `);
    return rows;
  }
  const head = /^(stream|channel|room|message|mention|call|private|direct|dm|whisper|edit|change) (\d+)$/.exec(lines[0].slice(title.length + 1));
  if (!head) return [];
  const [, kind, id] = head;
  // Instructions precede the waking JSON or the labelled rows of a paused batch.
  if (!lines[i]?.startsWith('{') && !label.test(lines[i])) {
    if (/ \d+$/.test(lines[i])) return [];
    i++;
  }
  const channel = label.test(head[0]);
  if (channel && !lines[i]?.startsWith('{')) {
    batch('', kind);
    return rows.at(-1)?.[0] === Number(id) ? rows : [];
  }
  if (!take(Number(id))) return [];
  // A private wake can carry earlier shared traffic, but its own row is never shared.
  if (!channel && kind !== 'mention' && kind !== 'call') rows.pop();
  // Earlier context and attachments share an unframed suffix; neither is evidence of authorship.
  return rows;
}

/** A row may give more identity than the header. It must not contradict the heard note. */
function matchingWords(line: string, { d, topic }: Shared): string | undefined {
  let row: Record<string, unknown>;
  try { row = JSON.parse(line); } catch { return; }

  if ((row.sender !== undefined && row.sender !== d.name) || !matchesId(row.sender_id, d.sender)
    || (row.id !== undefined && row.id !== d.id) || row.self === true
    || (row.type !== undefined && !(typeof row.type === 'string' && ['stream', 'channel', 'room', 'group'].includes(row.type)))
    || !matchesId(row.stream_id, d.place.split(' / ')[0])
    || (row.topic !== undefined && row.topic !== topic)) return;
  const words = typeof row.content === 'string' ? row.content : row.text;
  if (typeof words === 'string' && words.trim() !== '') return words;
}

function lastWords(shared: readonly Shared[], stimuli: readonly JournalEvent[], ambiguous: ReadonlySet<string>): string[] {
  const eligible = new Map<string, Shared>();
  for (const entry of shared) {
    const { d } = entry;
    if (!Number.isSafeInteger(d.id) || typeof d.sender !== 'string' || typeof d.name !== 'string'
      || !['mention', 'quote', 'name', 'follow', 'none'].includes(d.how) || ambiguous.has(messageKey(d))) continue;
    eligible.set(messageKey(d), entry);
  }
  const words = new Map<string, string | undefined>();
  for (const e of stimuli) {
    if (e.type !== 'stimulus' || typeof e.text !== 'string' || typeof e.source !== 'string') continue;
    const service = e.source.replace(/^(agent|owner):/, '');
    if (service.includes(':')) continue;
    for (const [id, line] of messagesIn(service, e.text)) {
      const key = `${service}:${id}`;
      const entry = eligible.get(key);
      if (!entry) continue;
      const said = matchingWords(line, entry);
      words.set(key, words.has(key) && words.get(key) !== said ? undefined : said);
    }
  }
  const people = new Map<string, string>();
  const spoke = new Set<string>();
  for (const { ts, d, topic } of [...shared].reverse()) {
    const place = `${d.service}:${d.place}`;
    if (d.how === 'own') { spoke.add(place); continue; }
    const said = words.get(messageKey(d));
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
  const shared: Shared[] = [];
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  const known = new Set<string>();
  // A place with a direct message in it is no channel, whatever the service calls it. And a service that never told the agent
  // of its own messages cannot say how much it spoke: "none" there would be a guess, and would have it speak again.
  const direct = new Set<string>();
  const tells = new Set<string>();
  for (const e of heard) {
    if (e.type !== 'note' || e.kind !== HEARD_KIND || typeof e.data !== 'object' || e.data === null) continue;
    const d = e.data as Partial<Heard>;
    // Count identities before filtering private places, own messages or old traffic.
    if (stimuli.length && typeof d.service === 'string' && Number.isSafeInteger(d.id)) {
      const key = `${d.service}:${d.id}`;
      if (seen.has(key)) ambiguous.add(key);
      seen.add(key);
    }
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
  const people = stimuli.length === 0 ? [] : lastWords(shared, stimuli, ambiguous);
  return [...channels, ...(people.length === 0 ? [] : ['What people said there last:', ...people])].join('\n');
}
