import { readFileSync } from 'node:fs';
import { IMAGE_MAX_BYTES } from './images';
import type { JournalEvent } from '../brain/journal';
import { WHO_SPEAKS } from '../brain/owned';
import type { Sensor, Stimulus } from './sensors';
import { chat, type ChatMessage, type ChatWords, type Mode, type Speaker } from './chat';

// Telegram, as one more chat the agent takes part in (body/chat.ts decides when a message wakes it
// and what it is told; this file only fetches and hands over). The agent is a bot there, and speaks
// to the service over the Bot API by long polling: one request waits at the server until something
// is said, and the next one, by naming the update it wants from, tells the server that everything
// before it was taken. No webhook, so nothing has to be reachable from outside.
//
// Three things about a bot that the agent and its owner must know, since none of them can be mended here:
//   in a group a bot is sent only what addresses it, a mention, a reply to one of its messages or a
//   command, unless its owner turned its privacy mode off with BotFather. Until then a group's
//   ordinary talk never reaches the agent, and no setting of the agent's own changes that;
//   the Bot API has no history. What was said before the agent listened, or while its bot was not in
//   the chat, cannot be read back: what a stimulus shows is all there is;
//   one bot is one stream of updates. A second process polling the same bot takes them away from
//   the first, so this adapter stops when the service says another is polling, and says so.
//
// A message is named to the agent by the number of the update that brought it (`telegram:123`):
// the service numbers its updates in order across every chat, which a message's own number, counted
// apart in each chat, does not do. Where the message stands, its chat and its number there, is in
// the line the agent is shown, and the tools read it from the journal (body/telegram-tools.ts).
// A message of the agent's own came in no update and is named by where it stands: `telegram:<chat>.<message>`.
//
// The bot's token is the whole of its identity. It is read from a file, goes into the address of a
// request and nowhere else: never into the journal, a log line, an error or what a tool answers.

export interface TelegramCredentials { token: string; api: string }
const TOKEN = /^[0-9]{3,20}:[A-Za-z0-9_-]{20,100}$/;
/** The token and where the Bot API is, from the owner's file. The address is the service's own unless the file names another, and is plain http only on this machine. */
export function telegramCredentials(path: string): TelegramCredentials | undefined {
  try {
    const d = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof d.token !== 'string' || !TOKEN.test(d.token)) return;
    const url = new URL(typeof d.api === 'string' && d.api !== '' ? d.api : 'https://api.telegram.org');
    const here = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && here)) || url.username || url.password) return;
    return { token: d.token, api: url.origin };
  } catch { return; }
}

/** A text with the token taken out of it, and anything shaped like the address of a bot's request. */
export const tokenless = (text: string, token: string): string => text.replaceAll(token, '[token]').replace(/bot[0-9]{3,20}:[A-Za-z0-9_-]{20,100}/g, 'bot[token]');

/** The service did not do what was asked. `status` is its HTTP answer, 0 when there was none; what it says never holds the token. */
export class TelegramError extends Error {
  constructor(readonly status: number, said: string, readonly retryAfter?: number) { super(said); }
}

/**
 * One call of the Bot API. The address holds the token, so nothing of a failure is passed on but
 * the kind of error and the service's own description, with the token taken out of it.
 */
export async function telegramCall(c: TelegramCredentials, method: string, params: Record<string, unknown> | FormData = {}, o: { send?: typeof fetch; ms?: number; signal?: AbortSignal } = {}): Promise<any> {
  const limit = AbortSignal.timeout(o.ms ?? 20_000);
  let r: Response;
  try {
    r = await (o.send ?? fetch)(`${c.api}/bot${c.token}/${method}`, {
      method: 'POST', ...(params instanceof FormData ? { body: params } : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) }),
      redirect: 'error', signal: o.signal ? AbortSignal.any([o.signal, limit]) : limit,
    });
  } catch (err) {
    throw new TelegramError(0, `no answer from Telegram to ${method} (${err instanceof Error ? err.name : 'error'})`);
  }
  const d = await r.json().catch(() => undefined) as any;
  if (r.ok && d?.ok === true) return d.result;
  const seconds = Number(d?.parameters?.retry_after ?? r.headers.get('retry-after'));
  const said = typeof d?.description === 'string' ? d.description.replace(/\s+/g, ' ').slice(0, 200) : `HTTP ${r.status}`;
  throw new TelegramError(r.status === 200 ? 502 : r.status, tokenless(`Telegram ${method}: ${said}`, c.token), Number.isFinite(seconds) && seconds > 0 ? seconds : undefined);
}

/** The bytes of a file someone sent, by the service's id for it, when it is no larger than `max`. */
export async function telegramFile(c: TelegramCredentials, id: string, max: number, o: { send?: typeof fetch } = {}): Promise<{ bytes: Buffer; name: string; type: string }> {
  const file = await telegramCall(c, 'getFile', { file_id: id }, o);
  if (typeof file?.file_path !== 'string' || !/^[A-Za-z0-9_./-]{1,300}$/.test(file.file_path) || file.file_path.includes('..')) throw new TelegramError(0, 'Telegram named no file to fetch');
  const large = new TelegramError(0, `the file is larger than ${Math.floor(max / 1_000_000)} MB`);
  if (Number(file.file_size) > max) throw large;
  let r: Response;
  try { r = await (o.send ?? fetch)(`${c.api}/file/bot${c.token}/${file.file_path}`, { redirect: 'error', signal: AbortSignal.timeout(30_000) }); }
  catch (err) { throw new TelegramError(0, `no answer from Telegram for the file (${err instanceof Error ? err.name : 'error'})`); }
  if (!r.ok) throw new TelegramError(r.status, `Telegram file: HTTP ${r.status}`);
  if (Number(r.headers.get('content-length')) > max) throw large;
  const bytes = Buffer.from(await r.arrayBuffer());
  if (bytes.length > max) throw large;
  return { bytes, name: file.file_path.split('/').pop() ?? 'file', type: (r.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim() };
}

const SOURCE = 'agent:telegram';
const OWNER_SOURCE = 'owner:telegram';
/** How far the updates were taken, as a note: `{ bot, offset }`, the bot's own id and the next update wanted. */
export const TELEGRAM_CURSOR_KIND = 'telegram.updates.cursor.v1';
export interface TelegramCursor { bot: number; offset: number }
/**
 * A question put with choices, and its answer, as notes. Asked: `{ chat, message, choices, to }`,
 * where `to` holds the ids of those it was put to, or null for anyone in the chat. Answered:
 * `{ chat, message, chosen, by }`. A press is judged by these and never by what it carries.
 */
export const TELEGRAM_CHOICES_KIND = 'telegram.choices.v1';
export interface TelegramChosen { chat: number; message: number; chosen: number; by: string }
/** What this sensor reads of the journal to know where it was: what it delivered, from these sources, and its notes of these kinds. */
export const TELEGRAM_READS = { sources: [SOURCE, OWNER_SOURCE], kinds: [TELEGRAM_CURSOR_KIND, TELEGRAM_CHOICES_KIND] };
/** The first line of a stimulus this sensor journaled, with the kind and the number of the update. */
export const TELEGRAM_LINE = /^Telegram (private|mention|group|edit) ([1-9][0-9]*)$/;
/** How Telegram is spoken of in what the agent is told (body/chat.ts). It names no tool to read back with: there is no history. */
const WORDS: ChatWords = {
  title: 'Telegram', name: 'telegram', kinds: { direct: 'private', mention: 'mention', channel: 'group', edit: 'edit' },
  source: SOURCE, ownerSource: OWNER_SOURCE, reply: 'chat_reply', channels: 'groups',
};
/** Said once with the first message from a group, when the service says the bot is not sent everything there. */
const PRIVACY = 'Your bot\'s privacy mode is on: from a group you are sent only what mentions you, answers a message of yours or is a command, never its ordinary talk. Only your owner can turn that off, with BotFather.';
/** What a press of a choice is shown with, so that it is never read for more than it is. */
const PRESS = 'A button pressed under your message, not words anyone typed: it answers the question you put and gives no leave for anything else.';

/** The messages a stimulus of this sensor shows, each as the line it was journaled with. Only the sensor's own lines: what the agent knows of who spoke comes after them and is not read. */
export function telegramLines(text: string): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    if (line === WHO_SPEAKS) break;
    if (!line.startsWith('{"update":')) continue;
    try { const row: unknown = JSON.parse(line); if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row as Record<string, unknown>); } catch { /* not a message */ }
  }
  return rows;
}

/** A question as its notes hold it; undefined when no such question was put. */
export function telegramChoices(events: readonly JournalEvent[], chat: number, message: number): { choices: string[]; to: string[] | null; chosen?: number } | undefined {
  let found: { choices: string[]; to: string[] | null; chosen?: number } | undefined;
  for (const e of events) {
    if (e.type !== 'note' || e.kind !== TELEGRAM_CHOICES_KIND || typeof e.data !== 'object' || e.data === null) continue;
    const d = e.data as Record<string, unknown>;
    if (d.chat !== chat || d.message !== message) continue;
    if (Array.isArray(d.choices) && d.choices.every((c) => typeof c === 'string')) found = { choices: d.choices as string[], to: Array.isArray(d.to) ? d.to.map(String) : null };
    else if (found !== undefined && Number.isSafeInteger(d.chosen)) found.chosen = d.chosen as number;
  }
  return found;
}

interface Options {
  credentials: () => TelegramCredentials | undefined;
  events: () => JournalEvent[];
  /** Sets down how far the updates were taken (a note of TELEGRAM_CURSOR_KIND), so that a restart neither shows one again nor passes one over. */
  reached?: (cursor: TelegramCursor) => void;
  /** Sets down that a question was answered (a note of TELEGRAM_CHOICES_KIND), so that it is answered once. */
  chose?: (data: TelegramChosen) => void;
  send?: typeof fetch;
  /** The service's numeric id of the owner's account. Absent, no sender has the owner's authority by the settings. */
  ownerId?: number;
  /** The owner's accounts beyond that one, and the pairing that makes one (body/pairing.ts). */
  owners?: { is: (id: string) => boolean; claim: (m: ChatMessage) => boolean; any: () => boolean };
  /** Copies fetched bytes into the content-addressed image store; absent, a photo stays a line of text. */
  keepImage?: (bytes: Buffer) => string | Promise<string>;
  /** Whether talk in a group that does not address the agent may wake it once it has paused. The service sends such talk only with privacy mode off. */
  ambient?: boolean;
  who?: (speakers: Speaker[]) => string;
  /** Asked once for each group a message comes from: see `entered` in body/chat.ts. The Bot API does not say who is in a group. */
  entered?: (group: { id: string; name: string }) => string;
  heard?: (m: ChatMessage, how: 'own' | 'dm' | 'mention' | 'quote' | 'name' | 'follow' | 'none') => void;
  peer?: (sender: { id: string; name: string }) => boolean;
  mode?: (group: { id: string; name: string }) => Mode;
  /** Says a line of the body's own; one that says something failed is set down as a trouble (brain/trouble.ts). */
  log?: (line: string) => void;
  /** How long one request waits at the server for something to be said, in seconds. */
  waitSeconds?: number;
  now?: () => number;
}

const flat = (v: unknown, limit: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, limit) : '');
const size = (bytes: unknown): string => (!Number.isFinite(bytes) ? 'size unknown' : (bytes as number) >= 1_000_000 ? `${((bytes as number) / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round((bytes as number) / 1000))} kB`);
const MAX_IMAGES = 4;
/** The longest wait the service's own word on its rate is honoured for. */
const RETRY_AFTER_MAX_MS = 5 * 60_000;
/** Failed polls in a row after which the connection is said to be down. */
const DOWN_AFTER = 3;
/** How many messages are remembered by where they stand, for telling an edit of one from a new one. */
const SEEN_KEPT = 2000;

/**
 * What a message carries besides its words: each thing named by its kind and size, the service's
 * ids of the files that can be fetched, and of those the ones that are images. Nothing is fetched
 * here, and a voice note is named and not listened to.
 */
function attachedTo(m: any): { attached: string[]; files: string[]; images: string[] } {
  const attached: string[] = [], files: string[] = [], images: string[] = [];
  const file = (f: any): string | undefined => (typeof f?.file_id === 'string' && /^[A-Za-z0-9_-]{10,200}$/.test(f.file_id) ? f.file_id : undefined);
  const add = (said: string, f: any, image = false): void => {
    attached.push(`${said}, ${size(f?.file_size)}`);
    const id = file(f);
    if (id === undefined) return;
    files.push(id);
    if (image && !(Number(f.file_size) > IMAGE_MAX_BYTES)) images.push(id);
  };
  if (Array.isArray(m.photo) && m.photo.length > 0) {
    // The service sends one picture in several sizes; the last is the largest.
    const p = m.photo.at(-1);
    add(`photo ${p?.width}x${p?.height}`, p, true);
  }
  if (m.animation) add(`animation ${flat(m.animation.file_name, 80) || 'without a name'}`, m.animation);
  else if (m.document) add(`document "${flat(m.document.file_name, 80) || 'without a name'}" (${flat(m.document.mime_type, 60) || 'type unknown'})`, m.document, typeof m.document.mime_type === 'string' && /^image\/(png|jpeg|webp|gif)$/.test(m.document.mime_type));
  if (m.voice) add(`voice note of ${m.voice.duration} s, not transcribed`, m.voice);
  if (m.audio) add(`audio "${flat(m.audio.title, 80) || flat(m.audio.file_name, 80) || 'without a name'}" of ${m.audio.duration} s`, m.audio);
  if (m.video) add(`video of ${m.video.duration} s`, m.video);
  if (m.video_note) add(`video note of ${m.video_note.duration} s`, m.video_note);
  if (m.sticker) attached.push(`sticker ${flat(m.sticker.emoji, 8)}`.trim());
  if (m.location) attached.push('location');
  if (m.contact) attached.push('contact');
  if (m.poll) attached.push(`poll "${flat(m.poll.question, 200)}"`);
  return { attached, files, images };
}

export function telegramPoller(o: Options, emit: (s: Stimulus) => void) {
  const now = (): number => o.now?.() ?? Date.now();
  const log = o.log ?? ((line: string) => console.error(line));
  // Who the bot is, as the service says: by its id its own messages are told, by its name a mention of it.
  let me: { key: string; id: number; name: string; username: string; all: boolean | undefined } | undefined;
  let offset = 0, restoredFor = '', stopped = false, busy = false, hold = 0;
  let waiting: AbortController | undefined;
  // Polls that failed in a row, and since when: said to the agent once the connection is back.
  let failures = 0, downSince = 0;
  // Each message taken, by its chat and its number there: the update that brought it, and whether the agent was woken for it.
  const seen = new Map<string, { id: number; addressed: boolean }>();
  const settled = new Set<string>();
  const attention = chat({
    words: WORDS, emit, ambient: o.ambient === true, ownName: () => me?.name ?? '', now, ...(o.who ? { who: o.who } : {}),
    ...(o.entered ? { entered: async (group) => { const said = o.entered!(group); return said !== '' && me?.all === false ? `${said} ${PRIVACY}` : said; } } : {}),
    ...(o.mode ? { mode: o.mode } : {}), ...(o.heard ? { heard: o.heard } : {}), ...(o.peer ? { peer: o.peer } : {}),
    ...(o.owners ? { owners: o.owners } : {}),
  });
  const call = (c: TelegramCredentials, method: string, params: Record<string, unknown>, more: { ms?: number; signal?: AbortSignal } = {}): Promise<any> =>
    telegramCall(c, method, params, { ...(o.send ? { send: o.send } : {}), ...more });
  const remember = (key: string, id: number, addressed: boolean): void => {
    seen.set(key, { id, addressed });
    if (seen.size > SEEN_KEPT) seen.delete(seen.keys().next().value!);
  };

  /** Where the journal says listening stood, for this bot: its notes of that, and the updates its stimuli were journaled for. */
  function restore(key: string, bot: number): void {
    if (restoredFor === key) return;
    restoredFor = key;
    offset = 0;
    seen.clear();
    for (const e of o.events()) {
      if (e.type === 'note' && e.kind === TELEGRAM_CURSOR_KIND) {
        const d = e.data as Partial<TelegramCursor> | null;
        if (d?.bot === bot && Number.isSafeInteger(d.offset) && (d.offset as number) > 0) offset = Math.max(offset, d.offset as number);
      } else if (e.type === 'stimulus' && (e.source === SOURCE || e.source === OWNER_SOURCE)) {
        const said = TELEGRAM_LINE.exec(e.text.split('\n', 1)[0] ?? '');
        if (said === null) continue;
        // An edit is told under the number its message first came with: it says nothing of how far the updates were taken.
        if (said[1] !== 'edit') offset = Math.max(offset, Number(said[2]) + 1);
        telegramLines(e.text).forEach((row, at) => {
          if (!Number.isSafeInteger(row.update) || !Number.isSafeInteger(row.chat_id) || !Number.isSafeInteger(row.message_id) || row.pressed !== undefined) return;
          const key = `${row.chat_id}.${row.message_id}`;
          // The first message a stimulus shows is the one that woke the agent, unless it was talk that only paused.
          remember(key, row.update as number, (at === 0 && said[1] !== 'group') || seen.get(key)?.addressed === true);
        });
      }
    }
  }

  /** A Telegram message as the chat layer takes it. Whose it is the service says, by the sender's id: never a name, and never anything it says. */
  function toChat(c: TelegramCredentials, id: number, m: any, edited = false): ChatMessage | undefined {
    const from = m?.from, room = m?.chat;
    if (!Number.isSafeInteger(from?.id) || !Number.isSafeInteger(room?.id) || !Number.isSafeInteger(m.message_id)) return;
    if (room.type !== 'private' && room.type !== 'group' && room.type !== 'supergroup') return;
    const raw = typeof m.text === 'string' ? m.text : typeof m.caption === 'string' ? m.caption : '';
    const content = raw.slice(0, 6000);
    const { attached, files, images } = attachedTo(m);
    // Someone joined, a title changed, a message was pinned: the service's own doings, with nothing said.
    if (content === '' && attached.length === 0) return;
    const direct = room.type === 'private';
    const title = flat(room.title, 100) || `group ${room.id}`;
    // A forum's topic is part of the place: the same topic is the same place, and two topics of one group are two.
    const topic = !direct && m.is_topic_message === true && Number.isSafeInteger(m.message_thread_id) ? m.message_thread_id as number : undefined;
    const topicName = flat(m.reply_to_message?.forum_topic_created?.name, 100);
    const name = flat([from.first_name, from.last_name].filter((part: unknown) => typeof part === 'string').join(' '), 200) || `user ${from.id}`;
    const entities: any[] = Array.isArray(m.entities) ? m.entities : Array.isArray(m.caption_entities) ? m.caption_entities : [];
    const at = `@${me!.username}`.toLowerCase();
    const named = entities.some((e) => (e?.type === 'text_mention' && e.user?.id === me!.id)
      || (me!.username !== '' && (e?.type === 'mention' || e?.type === 'bot_command') && raw.slice(e.offset, e.offset + e.length).toLowerCase().endsWith(at)));
    // The service's own form of an answer. In a topic every message answers the one that opened the topic, which is no answer to anyone.
    const answered = m.reply_to_message && m.reply_to_message.forum_topic_created === undefined ? m.reply_to_message : undefined;
    const answers = answered?.from?.id === me!.id;
    const mentioned = !direct && (named || answers);
    const owner = from.id !== me!.id && ((o.ownerId !== undefined && from.id === o.ownerId) || o.owners?.is(String(from.id)) === true);
    return {
      id, place: direct ? `dm:${room.id}` : topic === undefined ? String(room.id) : `${room.id}\n${topic}`, kind: direct ? 'direct' : 'channel',
      sender: { id: String(from.id), name }, where: direct ? 'a direct message' : topic === undefined ? title : `${title} / ${topicName || `topic ${topic}`}`,
      ...(direct ? {} : { channel: { id: String(room.id), name: title } }),
      own: from.id === me!.id, bot: typeof from.is_bot === 'boolean' ? from.is_bot : undefined, owner, mentioned, answers, text: content,
      line: JSON.stringify({
        update: id, chat_id: room.id, message_id: m.message_id, ...(topic === undefined ? {} : { topic_id: topic, ...(topicName === '' ? {} : { topic: topicName }) }),
        type: room.type, ...(direct ? {} : { chat: title }),
        sender_id: from.id, sender: name, ...(flat(from.username, 64) === '' ? {} : { username: flat(from.username, 64) }), ...(from.is_bot === true ? { bot: true } : {}),
        mentioned, self: false, ...(Number.isSafeInteger(m.date) ? { at: new Date(m.date * 1000).toISOString() } : {}),
        ...(edited || m.edit_date ? { edited: true } : {}),
        ...(answered && Number.isSafeInteger(answered.message_id) ? { answers: { message: `telegram:${room.id}.${answered.message_id}`, yours: answers } } : {}),
        content, ...(attached.length > 0 ? { attached } : {}), ...(files.length > 0 ? { files } : {}),
      }),
      // Only the owner's pictures are fetched and kept: what anyone else sends is named, and the agent
      // asks for a file when it wants it (chat_fetch). A picture that cannot be shown becomes a note in
      // the text and never ends the pass.
      ...(owner && o.keepImage && images.length > 0 ? { more: async () => {
        const shown: string[] = [];
        for (const image of images.slice(0, MAX_IMAGES)) {
          try { shown.push(await o.keepImage!((await telegramFile(c, image, IMAGE_MAX_BYTES, o.send ? { send: o.send } : {})).bytes)); }
          catch { shown.push('[Telegram image could not be shown]'); }
        }
        return shown;
      } } : {}),
    };
  }

  /** The same, of whatever the service sent: an update that cannot be read as a message is passed over, never asked for again and again. */
  const read = (c: TelegramCredentials, id: number, m: any, edited = false): ChatMessage | undefined => { try { return toChat(c, id, m, edited); } catch { return undefined; } };

  /**
   * A message its sender changed. The chat layer knows an edit of a message the agent was woken
   * for, which is told again as it reads now, and a change to one it only holds as context, which
   * is mended where it lies; both go by the number the message first came with. One this body has
   * no record of is taken as a new message when it addresses the agent, marked as edited, and is
   * otherwise let pass: the service does not say what it read before.
   */
  async function edited(c: TelegramCredentials, id: number, m: any): Promise<void> {
    const key = `${m?.chat?.id}.${m?.message_id}`;
    const was = seen.get(key);
    const reads = read(c, was?.id ?? id, m, true);
    if (reads === undefined || reads.own) return;
    const addresses = reads.kind === 'direct' || reads.mentioned;
    if (was === undefined) {
      if (!addresses) return;
      await attention.take(reads);
      remember(key, id, true);
    } else if (was.addressed) await attention.take({ ...reads, again: true });
    else if (addresses) {
      // A mention added by an edit addresses the agent now, though the message is not new.
      attention.forget(was.id);
      await attention.take(reads);
      was.addressed = true;
    } else attention.revise(was.id, reads.line);
  }

  /**
   * A choice was pressed under a message of the agent's. Who pressed is the service's word
   * (`callback_query.from.id`), and which question it was and whom it was put to is the journal's:
   * nothing the press itself carries is believed but which button it was. It reaches the agent as
   * a message from the one who pressed. It holds none of their words, so nothing that asks for the
   * owner's own words can be answered with it.
   */
  async function pressed(c: TelegramCredentials, id: number, q: any): Promise<void> {
    const from = q?.from, m = q?.message;
    if (typeof q?.id !== 'string' || !Number.isSafeInteger(from?.id)) return;
    // Answered whatever comes of it, so that the client stops waiting; a notice that fails costs nothing.
    const notice = async (text: string): Promise<void> => { try { await call(c, 'answerCallbackQuery', { callback_query_id: q.id, text }, { ms: 10_000 }); } catch { /* the press was still dealt with */ } };
    const room = m?.chat;
    const asked = Number.isSafeInteger(room?.id) && Number.isSafeInteger(m?.message_id) ? telegramChoices(o.events(), room.id, m.message_id) : undefined;
    const which = Number(/^choice:([0-9]{1,2})$/.exec(String(q.data))?.[1] ?? NaN);
    const label = asked?.choices[which];
    if (asked === undefined || label === undefined) return notice('This question is no longer open.');
    const key = `${room.id}.${m.message_id}`;
    if (asked.chosen !== undefined || settled.has(key)) return notice('This was already answered.');
    if (asked.to !== null && !asked.to.includes(String(from.id))) return notice('This question was put to someone else.');
    const direct = room.type === 'private';
    const title = flat(room.title, 100) || `group ${room.id}`;
    const topic = !direct && m.is_topic_message === true && Number.isSafeInteger(m.message_thread_id) ? m.message_thread_id as number : undefined;
    const name = flat([from.first_name, from.last_name].filter((part: unknown) => typeof part === 'string').join(' '), 200) || `user ${from.id}`;
    await attention.take({
      id, place: direct ? `dm:${room.id}` : topic === undefined ? String(room.id) : `${room.id}\n${topic}`, kind: direct ? 'direct' : 'channel',
      sender: { id: String(from.id), name }, where: direct ? 'a direct message' : title, ...(direct ? {} : { channel: { id: String(room.id), name: title } }),
      own: false, bot: typeof from.is_bot === 'boolean' ? from.is_bot : undefined,
      owner: (o.ownerId !== undefined && from.id === o.ownerId) || o.owners?.is(String(from.id)) === true,
      // A press is said to the agent: it wakes it as a mention does, wherever it was pressed.
      mentioned: !direct, text: '',
      line: JSON.stringify({
        update: id, chat_id: room.id, message_id: m.message_id, ...(topic === undefined ? {} : { topic_id: topic }), type: room.type, ...(direct ? {} : { chat: title }),
        sender_id: from.id, sender: name, mentioned: !direct, self: false, at: new Date(now()).toISOString(),
        pressed: { choice: label, of: `telegram:${key}`, ...(flat(m.text ?? m.caption, 300) === '' ? {} : { question: flat(m.text ?? m.caption, 300) }) }, note: PRESS,
      }),
    });
    settled.add(key);
    try { o.chose?.({ chat: room.id, message: m.message_id, chosen: which, by: String(from.id) }); } catch { /* held in memory while this body lives */ }
    await notice(`Chosen: ${label}`.slice(0, 190));
    // The message keeps the one choice that was made, marked, in place of the buttons.
    try { await call(c, 'editMessageReplyMarkup', { chat_id: room.id, message_id: m.message_id, reply_markup: { inline_keyboard: [[{ text: `✓ ${label}`, callback_data: 'chosen' }]] } }, { ms: 10_000 }); } catch { /* the answer was taken all the same */ }
  }

  async function take(c: TelegramCredentials, u: any): Promise<void> {
    if (u.message !== undefined) {
      const m = read(c, u.update_id, u.message);
      if (m === undefined) return;
      await attention.take(m);
      remember(`${u.message.chat.id}.${u.message.message_id}`, u.update_id, m.kind === 'direct' || m.mentioned);
    } else if (u.edited_message !== undefined) await edited(c, u.update_id, u.edited_message);
    else if (u.callback_query !== undefined) await pressed(c, u.update_id, u.callback_query);
  }

  /** One request for updates, and everything it brought taken in order. True when the service answered. */
  async function poll(): Promise<boolean> {
    if (stopped || busy) return false;
    busy = true;
    try {
      const c = o.credentials();
      if (!c) return false;
      const key = JSON.stringify([c.api, c.token]);
      if (me?.key !== key) {
        me = undefined;
        const bot = await call(c, 'getMe', {}, { ms: 15_000 });
        if (!Number.isSafeInteger(bot?.id) || bot.id <= 0) throw new Error('Invalid identity');
        me = { key, id: bot.id, name: flat(bot.first_name, 100), username: flat(bot.username, 64), all: typeof bot.can_read_all_group_messages === 'boolean' ? bot.can_read_all_group_messages : undefined };
      }
      restore(key, me.id);
      const wait = o.waitSeconds ?? 25;
      waiting = new AbortController();
      // Naming the update wanted from tells the service that all before it were taken: it is named only once they were.
      const got = await call(c, 'getUpdates', { ...(offset > 0 ? { offset } : {}), timeout: wait, allowed_updates: ['message', 'edited_message', 'callback_query'] }, { ms: (wait + 15) * 1000, signal: waiting.signal });
      if (!Array.isArray(got)) throw new Error('Invalid update list');
      if (failures >= DOWN_AFTER) {
        // Nothing was lost: the service keeps what was not taken for a day. The agent is told, with what now arrives, why it comes late.
        const minutes = Math.max(1, Math.round((now() - downSince) / 60_000));
        attention.tell(`The connection to Telegram was down for about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} until ${new Date(now()).toISOString().slice(11, 16)} UTC; what was said meanwhile reaches you late.`);
        log(`[telegram] connected again after ${minutes} min`);
      }
      failures = 0;
      const updates = got.filter((u: any) => Number.isSafeInteger(u?.update_id) && u.update_id >= offset).sort((a: any, b: any) => a.update_id - b.update_id);
      const from = offset;
      for (const u of updates) {
        if (stopped) return false;
        // What cannot be read as a message is passed over; a stimulus that could not be journaled throws, and its update is asked for again.
        await take(c, u);
        offset = u.update_id + 1;
      }
      if (offset > from) { try { o.reached?.({ bot: me.id, offset }); } catch { /* set down after the next batch */ } }
      attention.paused();
      return true;
    } catch (err) {
      if (stopped) return false;
      if (err instanceof TelegramError && err.status === 409) {
        // The service gives a bot's updates to one listener. Asking again would take them from the other in turn, and each would lose some.
        stopped = true;
        log(/webhook/i.test(err.message)
          ? '[telegram] a webhook is set for this bot, so its updates could not be taken by polling, and listening to Telegram has stopped. Remove the webhook, then start this agent again.'
          : '[telegram] another process is polling this bot, so its updates could not be taken here, and listening to Telegram has stopped. One bot serves one individual: stop the other, or give this one a bot of its own, then start this agent again.');
        return false;
      }
      // The service limits the rate and says how long to wait: the next request is held that long.
      if (err instanceof TelegramError && err.status === 429) hold = Math.max(hold, Math.min(RETRY_AFTER_MAX_MS, Math.ceil((err.retryAfter ?? 2) * 1000)));
      if (failures === 0) downSince = now();
      failures += 1;
      if (failures === DOWN_AFTER) log('[telegram] the service could not be reached, or would not answer, three times running; asking again (token and response omitted).');
      return false;
    } finally {
      waiting = undefined;
      busy = false;
    }
  }
  return {
    poll, stop: () => { stopped = true; waiting?.abort(); },
    /** Whether listening goes on: false once it was stopped, by the body or because another listener holds the bot. */
    listening: (): boolean => !stopped,
    /** How long to wait before the next poll at the least, asked once: as the service said when it limited the rate. */
    held: (): number => { const ms = hold; hold = 0; return ms; },
  };
}

/** Telegram as a sensor: one long poll after another, with a pause that grows while there are no credentials or the service does not answer. */
export function telegram(o: Options): Sensor {
  return (emit) => {
    const p = telegramPoller(o, emit);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wait = 0;
    const next = async (): Promise<void> => {
      // Two seconds after a failure, then twice as long, up to a minute; at once after an answer, which the server itself held back.
      wait = (await p.poll()) ? 0 : Math.min(60_000, Math.max(2000, wait * 2));
      if (p.listening()) timer = setTimeout(() => { void next(); }, Math.max(wait, p.held()));
    };
    void next();
    return () => { clearTimeout(timer); p.stop(); };
  };
}
