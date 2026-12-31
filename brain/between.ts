import type { JournalEvent } from './journal';
import { EARLIER_TALK, WHO_SPEAKS } from './owned';
import { toldIn } from './taken-back';

// What passed between the agent and one person in a stretch of its life. A memory says how the two talk and names the
// message that shows it (`Between you` in brain/sleep.ts). A stretch holds several people, and one request to the agent may
// bring messages of several more: so it is not enough that the words stand somewhere in it, or even in a message
// that person's name stands under. They must be theirs, or the agent's to them.

/** The note that a message was heard: who said it, by the service's ids (body/community.ts). */
export const HEARD = 'chat.heard.v1';

/** Who said each message, `service:id` of the message to `service:id` of its sender. */
export function sendersIn(notes: readonly JournalEvent[]): Map<string, string> {
  const by = new Map<string, string>();
  for (const e of notes) {
    if (e.type !== 'note' || e.kind !== HEARD) continue;
    const d = e.data as { service?: unknown; id?: unknown; sender?: unknown } | null;
    if (typeof d?.service === 'string' && Number.isSafeInteger(d.id) && typeof d.sender === 'string') by.set(`${d.service}:${String(d.id)}`, `${d.service}:${d.sender}`);
  }
  return by;
}

const flat = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();

/** The messages a chat's stimulus brings: each is a line that names it, then its lines of JSON (body/chat.ts). What the body says around them, and the card below, are nobody's words. */
export function messagesOf(e: Extract<JournalEvent, { type: 'stimulus' }>): { message: string; head: string; said: string }[] {
  const service = /^(?:agent|owner):(\w+)$/.exec(e.source)?.[1];
  if (service === undefined) return [];
  const out: { message: string; head: string; said: string }[] = [];
  for (const line of e.text.split('\n')) {
    // Earlier talk of the channel stands after the message, and others wrote it.
    if (line === WHO_SPEAKS || line.startsWith(EARLIER_TALK)) break;
    const id = /^[^{\n]{1,80} (\d+)$/.exec(line)?.[1];
    if (id !== undefined) out.push({ message: `${service}:${id}`, head: line, said: '' });
    else if (line.startsWith('{') && out.length > 0) {
      let words = '';
      try { const row = JSON.parse(line) as { content?: unknown; text?: unknown } | null; words = [row?.content, row?.text].filter((one) => typeof one === 'string').join(' '); } catch { /* the line as it stands, below */ }
      out.at(-1)!.said += ` ${words} ${line}`;
    }
  }
  return out;
}

/** The event that holds `begins` as words of `who` to the agent, or of the agent's to them; null when there is none. A message is also named by the line that names it, as models often do. */
export function between(lived: JournalEvent[], who: string, begins: string, senders: ReadonlyMap<string, string>): JournalEvent | null {
  const wanted = flat(begins).replace(/^\[(?:agent|owner):\w+\] /, '');
  if (wanted.length < 4) return null;
  for (const e of lived) {
    if (e.type !== 'stimulus') continue;
    if (messagesOf(e).some((m) => senders.get(m.message) === who && (flat(m.said).includes(wanted) || `${wanted} `.startsWith(`${flat(m.head)} `)))) return e;
  }
  return toldIn(lived).find(({ e, text }) => {
    if (e.type !== 'tool.intent' || !flat(text).includes(wanted)) return false;
    const a = e.args as { message?: unknown; service?: unknown; user?: unknown } | null;
    return e.name === 'chat_reply' ? senders.get(String(a?.message ?? '')) === who : e.name === 'chat_send' && `${String(a?.service)}:${String(a?.user)}` === who;
  })?.e ?? null;
}
