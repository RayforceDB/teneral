import type { JournalEvent } from './journal';
import { fromOwner } from './owned';
import { quietReply } from './quiet';
import { SHOWN_KIND } from './shown';

import { waitKey } from './wait-key';

// Historical wording from species/offer.ts. A match cannot tell us whether a report was due.
const conditionalUpdate = 'Take the species update with `update`, then ask to mutate. No report is needed: tell me only if something of your own could not be kept, or if it changes something I will notice, in a line and in plain words.';
export function isConditionalUpdate(e: JournalEvent): boolean {
  return e.type === 'stimulus' && e.source === 'terminal' && e.text === conditionalUpdate;
}

export const MATCH_LIMIT = 128; // each of unresolved lines and scoped calls
const RECENT_IDS = 64;
interface Line { id: string; key: number; terminal: boolean; unknown?: boolean; message?: string; user?: string; alias?: string; chat?: string }
interface Call { id: string; within?: string; gen: string; kind: string; service: string; target: string; receipt?: string; key?: number; uncertain?: boolean; chat?: string }
export interface Waiting { omitted?: number[]; lines: Line[]; calls: Call[]; tail: [string, number][]; boundary?: string; markerId?: string; through?: number; pendingThrough?: number; intentThrough?: number; intentProven?: boolean }
export const waiting = (): Waiting => ({ lines: [], calls: [], tail: [] });

// body/chat.ts emits these owner-only channel batches after a pause. They still
// participate in shown boundaries, but are not individual requests for this measure.
function ambientBatch(source: string, text: string): boolean {
  const match = /^(Zulip stream|Telegram group|Rayboard message) [1-9]\d*\nAPI-verified owner messages in a channel\. [^\n]*?Nobody addressed you with a mention: this is talk in /.exec(text);
  return !!match && source === 'owner:' + match[1]!.split(' ')[0]!.toLowerCase();
}

function line(e: Extract<JournalEvent, { type: 'stimulus' }>, key: number): Line {
  const result: Line = { id: waitKey(e.id), key, terminal: e.source === 'terminal' };
  const [header, notice, row] = e.text.split('\n', 3);
  const m = /^(Zulip|Telegram|Rayboard) (private|mention|stream|group|dm|message|edit) ([1-9]\d*)$/.exec(header!);
  if (!m || e.source !== `owner:${m[1]!.toLowerCase()}`) return result;
  // A batch header names the tail of the batch, not a verified individual message.
  if (!/^API-verified owner message\.(?: |$)/.test(notice ?? '')) return result;
  const service = m[1]!.toLowerCase();
  result.message = waitKey(`${service}:${m[3]}`);
  try {
    // Only the sensor's own row, never quoted earlier traffic or a number in message content.
    const data = JSON.parse(row!);
    const sender = data.sender_id;
    if (service === 'telegram' && data.update === Number(m[3]) && Number.isSafeInteger(data.chat_id) && Number.isSafeInteger(data.message_id)) {
      result.chat = waitKey(String(data.chat_id));
      result.alias = waitKey(`telegram:${data.chat_id}.${data.message_id}`);
    }
    if (service === 'rayboard' && data.seq === Number(m[3]) && /^u_[a-z0-9]{8}$/.test(data.sender)) result.user = waitKey(`${service}:${data.sender}`);
    if (service !== 'rayboard' && Number.isSafeInteger(sender) && sender > 0) result.user = waitKey(`${service}:${sender}`);
  } catch { /* Without sender metadata only an exact reply/reaction can count. */ }
  return result;
}

const scope = (e: Extract<JournalEvent, { type: 'tool.intent' | 'tool.result' }>) => ({
  id: waitKey(e.callId), gen: waitKey(e.gen), within: e.within === undefined ? undefined : waitKey(e.within),
});

function call(e: Extract<JournalEvent, { type: 'tool.intent' }>, identity: ReturnType<typeof scope>): Call | undefined {
  const a = e.args as Record<string, unknown> | null;
  if (!a) return;
  const base = { ...identity, kind: e.name };
  if (e.name === 'zulip_reply' && typeof a.message_id === 'number' && Number.isSafeInteger(a.message_id) && a.message_id > 0) return { ...base, service: 'zulip', target: waitKey(`zulip:${a.message_id}`) };
  if (e.name === 'chat_send' && typeof a.service === 'string' && (a.channel == null || (typeof a.channel === 'string' && !a.channel.trim())) && (typeof a.user === 'string' || typeof a.user === 'number')) {
    const service = a.service.trim().toLowerCase();
    const user = String(a.user).trim();
    if (!['rayboard', 'telegram', 'zulip'].includes(service)) return;
    return { ...base, service, chat: service === 'telegram' ? waitKey(user) : undefined, target: waitKey(`${service}:${service === 'rayboard' ? user.replace(/^@/, '') : user}`) };
  }
  if (typeof a.message !== 'string') return;
  const target = a.message.trim();
  const service = target.split(':', 1)[0]!;
  if (!['rayboard', 'telegram', 'zulip'].includes(service)) return;
  if (e.name === 'chat_reply') return { ...base, service, target: waitKey(target) };
  if (e.name === 'chat_react' && a.remove !== true) {
    // Same normalization as text(args, 'emoji') in body/chat-tools.
    const emoji = (typeof a.emoji === 'string' || Number.isSafeInteger(a.emoji))
      ? String(a.emoji).trim().replace(/^:|:$/g, '') : '';
    if (/^[a-z0-9_+-]{1,60}$/i.test(emoji)) return { ...base, service, target: waitKey(target), receipt: waitKey(`Reacted to ${target} with ${emoji}.`) };
  }
}

function delivered(c: Call, output: string): boolean {
  if (c.kind === 'chat_react') return waitKey(output) === c.receipt;
  const prefix = c.kind === 'chat_send' ? 'Message' : c.kind === 'zulip_reply' ? 'Zulip reply' : 'Reply';
  const service = c.service;
  if (c.kind === 'zulip_reply' && /^Zulip reply sent: message [1-9]\d*$/.test(output)) return true;
  if (service !== 'zulip' && service !== 'rayboard' && service !== 'telegram') return false;
  const id = service !== 'telegram' ? `${service}:[1-9]\\d*` : 'telegram:-?[1-9]\\d*\\.[1-9]\\d*';
  const receipt = new RegExp(`^${prefix} sent as (${id}(?:, ${id})*)(?: \\(([1-9]\\d*) parts\\))?\\.$`);
  output = output.replace(/ A mention of everyone in it was sent as one that notifies nobody: calling a whole channel is your owner's to ask for, in a message of their own\.$/, '');
  const m = receipt.exec(c.kind === 'chat_send' ? output.replace(/ Agenda receipt not recorded; do not resend\.$/, '') : output);
  if (!m) return false;
  const ids = m[1]!.split(', ');
  const chat = c.chat;
  return ids.length === Number(m[2] ?? 1) && (service !== 'telegram' || chat === undefined || ids.every(id => waitKey(id.slice('telegram:'.length, id.indexOf('.'))) === chat));
}

/** Whether a message to somebody was sent: only what its service gave a receipt for is, and not what failed, was not started or may have gone. */
export function sent(e: Extract<JournalEvent, { type: 'tool.intent' }>, result: JournalEvent | undefined): boolean {
  if (result?.type !== 'tool.result' || !result.ok || (e.name !== 'chat_reply' && e.name !== 'chat_send')) return false;
  const a = e.args as { service?: unknown; message?: unknown } | null;
  const service = String((e.name === 'chat_send' ? a?.service : String(a?.message ?? '').split(':', 1)[0]) ?? '').trim().toLowerCase();
  return delivered({ id: '', gen: '', kind: e.name, service, target: '' }, String(result.output));
}

function addressed(c: Call, l: Line): boolean {
  return c.kind === 'chat_send' ? l.user === c.target : l.message === c.target || l.alias === c.target;
}

/** A line opens at its stimulus and closes once, at terminal text, delivery, or the silent end. */
export function stepWait(s: Waiting, e: JournalEvent, key: number, opened: () => void, record: (key: number, outcome: 'answered' | 'wordless' | 'unknown', wasUnknown?: boolean) => void): boolean {
  // A forgotten line must not make an ambiguous address look unique. A
  // fixed 2048-bit filter can only veto matches (including on collisions).
  const slot = (target: string) => parseInt(target.slice(0, 4), 16) % 2048;
  const forget = (l: Line) => {
    if (!l.unknown) record(l.key, 'unknown');
    for (const target of [l.user, l.message, l.alias]) if (target) {
      const bit = slot(target), bits = s.omitted ??= Array<number>(64).fill(0);
      bits[bit >>> 5] = bits[bit >>> 5]! | (1 << (bit % 32));
    }
    s.calls = s.calls.filter(c => c.key !== l.key);
  };
  const uncertainLine = (l: Line) => { if (!l.unknown) { record(l.key, 'unknown'); l.unknown = true; } };
  const marker = e.type === 'note' && e.kind === SHOWN_KIND;
  if (marker) {
    const raw = (e.data as { through?: unknown } | null)?.through;
    const id = typeof raw === 'string' ? waitKey(raw) : undefined;
    const recent = s.tail.find(([event]) => event === id);
    // Missing (including taken-back) boundary: no proof for any line. Keep the
    // boundary itself in case the next request repeats the same prefix.
    s.through = typeof id !== 'string' ? -1 : recent?.[1] ?? s.lines.find(l => l.id === id)?.key
      ?? (id === s.boundary ? s.through ?? -1 : -1);
    s.pendingThrough = s.through;
    s.markerId = waitKey(e.id);
    s.boundary = typeof id === 'string' ? id : undefined;
  }
  if (e.type === 'stimulus' && fromOwner(e.source) && !e.text.startsWith('/') && !ambientBatch(e.source, e.text)) {
    if (s.lines.length === MATCH_LIMIT) forget(s.lines.shift()!);
    s.lines.push(line(e, key)); opened();
  }
  // Consume the request once; retain the ID lookup cache for explicit repeat markers.
  const through = s.pendingThrough ?? -1;
  if (e.type === 'assistant') {
    delete s.pendingThrough;
    s.intentThrough = through >= 0 ? through : key; // chronological upper bound, not visibility evidence
    s.intentProven = through >= 0;
  }
  // A shown marker may end at an ambient batch before the first direct arrival.
  if (!s.lines.length && e.type !== 'stimulus') return marker || e.type === 'assistant';
  // Resolve recent arbitrary boundaries, open stimuli and the last resolved marker.
  // An older evicted ID is unknown, never an approximate position.
  // Only ids and positions are retained, never message bodies.
  if (s.tail.length === RECENT_IDS) s.tail.shift();
  s.tail.push([waitKey(e.id), key]);
  let matches: (l: Line) => boolean;
  let answered = true;
  if (e.type === 'assistant') {
    const words = e.text.trim();
    // Ordinary replies consume pendingThrough once. Only a loop close naming
    // the actual request marker can reuse its (possibly unresolved) cutoff.
    const visible = e.loopCloseFor === undefined ? through
      : typeof e.loopCloseFor === "string" && waitKey(e.loopCloseFor) === s.markerId ? s.through ?? -1 : -1;
    if (visible < 0 && words) {
      // Neither absence of a marker nor a failed lookup proves inclusion. Leave
      // these waits eligible for a later proven request or an exact receipt.
      for (const l of s.lines) if (quietReply(words) || l.terminal) uncertainLine(l);
      return true;
    }
    if (quietReply(words)) { answered = false; matches = l => l.key <= visible; }
    else if (words) matches = l => l.terminal && l.key <= visible;
    else return true;
  } else if (e.type === 'tool.intent' || e.type === 'tool.result') {
    const identity = scope(e), { id, gen, within } = identity;
    const i = s.calls.findIndex(c => c.id === id && c.gen === gen && c.within === within);
    const old = i < 0 ? undefined : s.calls.splice(i, 1)[0];
    if (e.type === 'tool.intent') {
      const c = call(e, identity);
      if (c) {
        // An exact message handle in a delivered reply/reaction is independent
        // evidence, but can't override a known cutoff or predate the stimulus.
        const bound = s.intentThrough ?? (through >= 0 ? through : key);
        const lines = s.lines.filter(l => l.key <= bound && addressed(c, l));
        const uncertain = c.kind === 'chat_send' && !(s.intentProven ?? (through >= 0));
        if (lines.length === 1) {
          const l = lines[0]!, bit = slot(c.target);
          if (((s.omitted?.[bit >>> 5] ?? 0) & (1 << (bit % 32))) || s.calls.length === MATCH_LIMIT) {
            // No room to track this result, or uniqueness is no longer
            // provable. Finalize as unknown rather than later infer silence.
            forget(l); s.lines = s.lines.filter(other => other !== l);
          } else s.calls.push({ ...c, uncertain, key: l.key, chat: c.chat ?? l.chat });
        }
      }
      return true;
    }
    if (!old || !e.ok || !delivered(old, e.output)) return true;
    if (old.uncertain) {
      const l = s.lines.find(l => l.key === old.key);
      if (l) uncertainLine(l);
      return true;
    }
    matches = l => old.key === l.key;
  } else return true;
  s.lines = s.lines.filter(l => { if (!matches(l)) return true; record(l.key, answered ? 'answered' : 'wordless', l.unknown); return false; });
  s.calls = s.calls.filter(c => s.lines.some(l => l.key === c.key));
  if (!s.lines.length) s.calls = [];
  return true;
}
