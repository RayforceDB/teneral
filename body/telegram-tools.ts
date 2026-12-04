import { basename, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { ToolContext } from './tools';
import { pastOf } from './asked';
import { appendEvent, type JournalEvent } from '../brain/journal';
import { MaybeSent, register, type Carried, type ChatService } from './chat-tools';
import { TELEGRAM_CHOICES_KIND, TELEGRAM_LINE, TelegramError, telegramCall, telegramChoices, telegramCredentials, telegramFile, telegramLines, type TelegramCredentials } from './telegram';

// Telegram behind the generic chat tools (body/chat-tools.ts). A message the agent was shown is
// named by the number of its update, and where it stands is read from the line the sensor
// journaled for it, never from anything the agent or a message says. A message of the agent's own
// is named by its chat and its number there, as the receipt of sending it said, and a note of
// each is kept, so that only what the agent really sent is changed or taken back as its own.
//
// What the agent writes is Markdown, as it writes everywhere. Telegram is sent its own HTML, made
// from that here; when the service will not have the markup, the same words go out plain rather
// than not at all. There is no history to read and no list of chats to ask for: the Bot API has
// neither, so `history` and `places` are left out and the tools say so.

/** The agent sent this message: `{ chat, message }`, with `topic` when it stands in one and `file` when it is a file with a caption. */
export const TELEGRAM_SENT_KIND = 'telegram.sent.v1';
const SOURCES = ['agent:telegram', 'owner:telegram'];
/** The most characters of one message, and of what is said of a file. */
const LIMIT = 4096;
const CAPTION = 1024;
/** The largest file the Bot API takes from a bot, and the largest it shows as a picture. */
const FILE_MAX_BYTES = 50_000_000;
const PHOTO_MAX_BYTES = 10_000_000;
/** The largest attachment fetched for the agent. */
const FETCH_MAX_BYTES = 5_000_000;
/** The longest the service's word on its rate is waited out within one call; a longer one is told to the agent. */
const WAIT_MAX_S = 15;

function credentials(workspace: string): TelegramCredentials {
  const c = telegramCredentials(process.env.TENERAL_TELEGRAM_CREDENTIALS_FILE ?? join(workspace, '.teneral', 'telegram.json'));
  if (!c) throw new Error('Telegram is not configured: your owner connects it with ./one setup chat, at a terminal on their machine');
  return c;
}

/**
 * One call for a tool. A write that got no answer, or a fault of the server's, may have arrived;
 * a refusal did not. When the service limits the rate it says for how long: a short wait is
 * waited out once, a long one is told. What is thrown never holds the token (body/telegram.ts).
 */
async function ask(workspace: string, method: string, params: Record<string, unknown> | FormData, write: boolean, signal?: AbortSignal): Promise<any> {
  const c = credentials(workspace);
  for (let waited = false; ; waited = true) {
    try { return await telegramCall(c, method, params, signal ? { signal } : {}); }
    catch (err) {
      if (!(err instanceof TelegramError)) throw err;
      if (err.status === 429) {
        if (waited || err.retryAfter === undefined || err.retryAfter > WAIT_MAX_S) throw new Error(`Telegram limits how fast you write, and asks for ${err.retryAfter ?? 'some'} seconds before the next message. Nothing was sent`);
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, err.retryAfter! * 1000);
          signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('interrupted while waiting for Telegram; nothing was sent')); }, { once: true });
        });
        continue;
      }
      if (write && (err.status === 0 || err.status >= 500)) throw new MaybeSent(err.message);
      throw new Error(err.message);
    }
  }
}

// --- the agent's Markdown as Telegram's HTML ---

const escape = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const WORD = /[\p{L}\p{N}_]/u;

/** One line's marks: code, links, bold, italic, struck through. Everything else is escaped and stands as written. */
function inline(s: string): string {
  let out = '';
  for (let i = 0; i < s.length;) {
    const ch = s[i]!;
    if (!'`[*_~\\'.includes(ch)) { out += escape(ch); i += 1; continue; }
    const rest = s.slice(i);
    const before = i > 0 && WORD.test(s[i - 1]!);
    let m: RegExpExecArray | null;
    if (ch === '\\' && /^\\[\\`*_~[\]()#>|-]/.test(rest)) { out += escape(rest[1]!); i += 2; continue; }
    if ((m = /^`([^`]+)`/.exec(rest)) !== null) out += `<code>${escape(m[1]!)}</code>`;
    else if ((m = /^\[([^\]]+)\]\(((?:https?:\/\/|tg:\/\/|mailto:)[^\s)]+)\)/.exec(rest)) !== null) out += `<a href="${escape(m[2]!).replace(/"/g, '&quot;')}">${inline(m[1]!)}</a>`;
    else if ((m = /^\*\*(?=\S)(.+?)(?<=\S)\*\*/.exec(rest)) !== null) out += `<b>${inline(m[1]!)}</b>`;
    else if (!before && (m = /^__(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{N}_])/u.exec(rest)) !== null) out += `<b>${inline(m[1]!)}</b>`;
    else if ((m = /^~~(?=\S)(.+?)(?<=\S)~~/.exec(rest)) !== null) out += `<s>${inline(m[1]!)}</s>`;
    else if ((m = /^\*(?=[^\s*])(.*?[^\s*])\*(?!\*)/.exec(rest)) !== null) out += `<i>${inline(m[1]!)}</i>`;
    // An underscore inside a word is part of a name, not a mark.
    else if (!before && (m = /^_(?=[^\s_])(.*?[^\s_])_(?![\p{L}\p{N}_])/u.exec(rest)) !== null) out += `<i>${inline(m[1]!)}</i>`;
    else { out += escape(ch); i += 1; continue; }
    i += m[0].length;
  }
  return out;
}

const cells = (row: string): string[] => row.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
/** A table as text in columns of one width, for a block that keeps its spacing: Telegram has no tables. */
function table(rows: string[]): string {
  const grid = rows.filter((_, n) => n !== 1).map(cells);
  const width = (n: number): number => Math.max(...grid.map((row) => (row[n] ?? '').length));
  const columns = Math.max(...grid.map((row) => row.length));
  const lines = grid.map((row) => Array.from({ length: columns }, (_, n) => (row[n] ?? '').padEnd(width(n))).join(' | ').trimEnd());
  lines.splice(1, 0, Array.from({ length: columns }, (_, n) => '-'.repeat(Math.max(1, width(n)))).join('-+-'));
  return `<pre>${escape(lines.join('\n'))}</pre>`;
}

/**
 * Markdown as Telegram's HTML. Bold, italic, struck through, code in a line, a fenced block with
 * its language, links and quotes become its tags; a heading becomes bold, which is the nearest it
 * has; a list stays the text it is, and a table is laid out in a block that keeps it aligned.
 * Whatever is not one of these is escaped, so nothing the agent writes can be read as a tag.
 */
export function telegramHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s*(```|~~~)\s*([A-Za-z0-9_+#.-]*)[^`]*$/.exec(line);
    if (fence !== null) {
      const body: string[] = [];
      for (i += 1; i < lines.length && !new RegExp(`^\\s*${fence[1]}\\s*$`).test(lines[i]!); i++) body.push(lines[i]!);
      const code = escape(body.join('\n'));
      out.push(fence[2] ? `<pre><code class="language-${fence[2]}">${code}</code></pre>` : `<pre>${code}</pre>`);
    } else if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1] ?? '')) {
      const rows = [line];
      while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1]!)) rows.push(lines[++i]!);
      out.push(table(rows));
    } else if (/^\s*>/.test(line)) {
      const quoted = [line];
      while (i + 1 < lines.length && /^\s*>/.test(lines[i + 1]!)) quoted.push(lines[++i]!);
      out.push(`<blockquote>${quoted.map((q) => inline(q.replace(/^\s*>\s?/, ''))).join('\n')}</blockquote>`);
    } else {
      const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
      // The mark of a list item is kept as written, and is not the opening of an emphasis.
      const item = /^(\s*(?:[-*+]|[0-9]{1,9}[.)])\s+)(.*)$/.exec(line);
      out.push(heading !== null ? `<b>${inline(heading[1]!)}</b>` : item !== null ? `${escape(item[1]!)}${inline(item[2]!)}` : inline(line));
    }
  }
  return out.join('\n');
}

// --- where a message stands ---

interface Stands { chat: number; message: number; topic?: number; sender?: number; direct: boolean; own: boolean; file?: boolean }

/** Every message Telegram's sensor showed the agent, newest first, as the lines it journaled. */
function shown(ctx: ToolContext): Record<string, unknown>[] {
  return pastOf(ctx).picked(SOURCES, []).flatMap((e: JournalEvent) => (e.type === 'stimulus' && TELEGRAM_LINE.test(e.text.split('\n', 1)[0] ?? '') ? telegramLines(e.text) : [])).reverse();
}
const sentNotes = (ctx: ToolContext): Record<string, unknown>[] =>
  pastOf(ctx).notes([TELEGRAM_SENT_KIND]).flatMap((e) => (e.type === 'note' && typeof e.data === 'object' && e.data !== null ? [e.data as Record<string, unknown>] : []));

/**
 * Where the message named `id` stands. A number is an update the agent was shown; `<chat>.<message>`
 * is a message of its own, as its receipt named it, or one in a chat it was shown a message from.
 * No other chat can be named: a bot is not to write where nobody wrote to it.
 */
function stands(ctx: ToolContext, id: string): Stands {
  const there = /^(-?[1-9][0-9]{0,15})\.([1-9][0-9]{0,15})$/.exec(id);
  if (there !== null) {
    const [chat, message] = [Number(there[1]), Number(there[2])];
    const mine = sentNotes(ctx).find((d) => d.chat === chat && d.message === message);
    if (mine !== undefined) return { chat, message, ...(Number.isSafeInteger(mine.topic) ? { topic: mine.topic as number } : {}), direct: chat > 0, own: true, ...(mine.file === true ? { file: true } : {}) };
    if (!shown(ctx).some((row) => row.chat_id === chat)) throw new Error(`telegram:${id} stands in no chat you were shown a message from`);
    return { chat, message, direct: chat > 0, own: false };
  }
  if (!/^[1-9][0-9]{0,15}$/.test(id)) throw new Error('a Telegram message is named as its stimulus showed it, such as telegram:123, or as the receipt of your own message named it');
  const row = shown(ctx).find((r) => r.update === Number(id));
  if (row === undefined || !Number.isSafeInteger(row.chat_id) || !Number.isSafeInteger(row.message_id)) throw new Error(`telegram:${id} is no message you were shown`);
  return {
    chat: row.chat_id as number, message: row.message_id as number, ...(Number.isSafeInteger(row.topic_id) ? { topic: row.topic_id as number } : {}),
    ...(Number.isSafeInteger(row.sender_id) ? { sender: row.sender_id as number } : {}), direct: row.type === 'private',
    // A press is shown with the agent's own message it was pressed under.
    own: row.pressed !== undefined,
  };
}

/** A group by its id, or by the name a message from it was shown with. A bot cannot look a group up: it knows the ones it heard from. */
function group(ctx: ToolContext, channel: string): number {
  const rows = shown(ctx).filter((row) => row.type !== 'private' && Number.isSafeInteger(row.chat_id));
  const wanted = channel.trim().toLowerCase();
  const ids = new Set(rows.filter((row) => String(row.chat_id) === wanted || (typeof row.chat === 'string' && row.chat.toLowerCase() === wanted)).map((row) => row.chat_id as number));
  if (ids.size === 1) return [...ids][0]!;
  throw new Error(ids.size === 0 ? `you were shown no message from a Telegram group called ${channel}: name it by the chat_id its messages showed` : `${ids.size} groups you heard from are called ${channel}: name it by its chat_id`);
}

const keyboard = (choices: string[]): { inline_keyboard: { text: string; callback_data: string }[][] } => ({ inline_keyboard: choices.map((label, n) => [{ text: label, callback_data: `choice:${n}` }]) });

/** Sends `params` with `content` as HTML under `field`; refused as that, the same words go out plain. */
async function formatted(workspace: string, method: string, params: Record<string, unknown>, field: 'text' | 'caption', content: string, signal?: AbortSignal): Promise<any> {
  const form = (plain: boolean): Record<string, unknown> | FormData => {
    const all: Record<string, unknown> = { ...params, [field]: plain ? content : telegramHtml(content), ...(plain ? {} : { parse_mode: 'HTML' }) };
    if (!Object.values(all).some((v) => v instanceof File)) return all;
    const data = new FormData();
    for (const [name, value] of Object.entries(all)) {
      if (value instanceof File) data.append(name, value, value.name);
      else data.append(name, typeof value === 'string' ? value : JSON.stringify(value));
    }
    return data;
  };
  try { return await ask(workspace, method, form(false), true, signal); }
  catch (err) {
    // A refusal says the request was not taken, so nothing is sent twice. Only one of the markup is tried again:
    // any other, a chat that is not there or a message that reads the same already, would be refused plain as well, or worse, taken.
    if (err instanceof MaybeSent || !(err instanceof Error) || !/^Telegram \w+: Bad Request: .*(parse|entit)/i.test(err.message)) throw err;
    return ask(workspace, method, form(true), true, signal);
  }
}

/**
 * One message to a chat, with what it carries, and the notes of it: that the agent sent it, and
 * the question it put when it has choices, with whom it was put to (`to`, null for anyone there).
 */
async function post(ctx: ToolContext, where: { chat: number; topic?: number; answering?: number }, content: string, more: Carried | undefined, to: string[] | null, signal?: AbortSignal): Promise<string> {
  const params: Record<string, unknown> = {
    chat_id: where.chat, ...(where.topic === undefined ? {} : { message_thread_id: where.topic }),
    ...(where.answering === undefined ? {} : { reply_parameters: { message_id: where.answering, allow_sending_without_reply: true } }),
    ...(more?.choices === undefined ? {} : { reply_markup: keyboard(more.choices) }),
  };
  let sent: any;
  if (more?.file === undefined) sent = await formatted(ctx.workspace, 'sendMessage', params, 'text', content, signal);
  else {
    const path = isAbsolute(more.file) ? more.file : join(ctx.workspace, more.file);
    let bytes: Buffer;
    try {
      if (!statSync(path).isFile()) throw new Error('not a file');
      if (statSync(path).size > FILE_MAX_BYTES) throw new Error(`larger than ${FILE_MAX_BYTES / 1_000_000} MB`);
      bytes = readFileSync(path);
    } catch (err) { throw new Error(`${more.file} cannot be sent: ${err instanceof Error ? err.message.replace(/^[A-Z]+: /, '').split(',')[0] : 'it cannot be read'}`); }
    // The bot's token opens the bot to whoever holds it: no file that holds it leaves this machine.
    if (bytes.includes(credentials(ctx.workspace).token)) throw new Error(`${more.file} holds the bot's token and is not sent anywhere`);
    const picture = /\.(png|jpe?g|webp)$/i.test(path) && bytes.length <= PHOTO_MAX_BYTES;
    sent = await formatted(ctx.workspace, picture ? 'sendPhoto' : 'sendDocument', { ...params, [picture ? 'photo' : 'document']: new File([new Uint8Array(bytes)], basename(path)) }, 'caption', content, signal);
  }
  const message = sent?.message_id;
  if (!Number.isSafeInteger(message)) throw new MaybeSent('no message id in Telegram\'s receipt');
  try {
    appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: TELEGRAM_SENT_KIND, data: { chat: where.chat, message, ...(where.topic === undefined ? {} : { topic: where.topic }), ...(more?.file === undefined ? {} : { file: true }) } });
    if (more?.choices !== undefined) appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: TELEGRAM_CHOICES_KIND, data: { chat: where.chat, message, choices: more.choices, to } });
  } catch { /* it was sent all the same; without its note it can be answered but not changed, and its buttons answer nothing */ }
  return `${where.chat}.${message}`;
}

/** A person as the agent names them: the service's numeric id. */
const userId = (value: string): number => {
  if (!/^[1-9][0-9]{0,15}$/.test(value)) throw new Error('a Telegram user is named by their numeric id, as sender_id shows it');
  return Number(value);
};

/** The reactions a bot may put on a message, by the names the agent knows them under. Telegram takes the sign itself, and only from its own list. */
const REACTIONS: Record<string, string> = {
  thumbs_up: '👍', '+1': '👍', thumbs_down: '👎', '-1': '👎', heart: '❤', fire: '🔥', clap: '👏', grin: '😁', thinking: '🤔', tada: '🎉',
  pray: '🙏', ok_hand: '👌', ok: '👌', eyes: '👀', '100': '💯', joy: '🤣', cry: '😢', handshake: '🤝', writing: '✍', salute: '🫡', shrug: '🤷',
};

/** The chat a stimulus came from, as the sensor wrote it down: where "is writing" is shown. Not for talk that only paused, most of which is answered with silence. */
export function telegramTypingTarget(stimulus: string): { chat_id: number; message_thread_id?: number } | undefined {
  if (!/^Telegram (private|mention|edit) [1-9][0-9]*$/.test(stimulus.split('\n', 1)[0] ?? '')) return undefined;
  // The first message shown is the one that woke the agent.
  const row = telegramLines(stimulus)[0];
  if (row === undefined || !Number.isSafeInteger(row.chat_id)) return undefined;
  return { chat_id: row.chat_id as number, ...(Number.isSafeInteger(row.topic_id) ? { message_thread_id: row.topic_id as number } : {}) };
}

/** Telegram, as the generic chat tools use it (body/chat-tools.ts). */
export const telegramService: ChatService = {
  name: 'telegram',
  limit: LIMIT,
  carries: { choices: true, file: { caption: CAPTION } },
  async reply(ctx, id, content, everyone, signal, more) {
    const at = stands(ctx, id);
    // In a group the answer is shown as one to the message it answers; between two it needs no such mark.
    // A question is put to whoever is answered, unless it was meant for everyone there.
    return post(ctx, { chat: at.chat, ...(at.topic === undefined ? {} : { topic: at.topic }), ...(at.direct || at.own ? {} : { answering: at.message }) }, content, more,
      at.direct ? [String(at.chat)] : everyone || at.sender === undefined ? null : [String(at.sender)], signal);
  },
  async send(ctx, to, content, signal, more) {
    if ('user' in to) return post(ctx, { chat: userId(to.user) }, content, more, [String(userId(to.user))], signal);
    const chat = group(ctx, to.channel);
    if (!/^([1-9][0-9]{0,15}|main)$/.test(to.thread.trim())) throw new Error('on Telegram, thread is the topic_id a message from that topic showed, or main for a group without topics');
    return post(ctx, { chat, ...(to.thread.trim() === 'main' ? {} : { topic: Number(to.thread) }) }, content, more, null, signal);
  },
  async react(ctx, id, emoji, remove) {
    const at = stands(ctx, id);
    const sign = REACTIONS[emoji.toLowerCase()];
    if (sign === undefined && !remove) throw new Error(`Telegram lets a bot react only with its own few signs. Known here: ${Object.keys(REACTIONS).join(', ')}`);
    await ask(ctx.workspace, 'setMessageReaction', { chat_id: at.chat, message_id: at.message, reaction: remove ? [] : [{ type: 'emoji', emoji: sign }] }, false);
  },
  async edit(ctx, id, content) {
    const at = stands(ctx, id);
    if (!at.own || /^[0-9]+$/.test(id)) throw new Error(`telegram:${id} is not a message of yours: name yours as its receipt did`);
    // Changing a message without naming its buttons takes them away: a question still open keeps them.
    const open = telegramChoices(pastOf(ctx).notes([TELEGRAM_CHOICES_KIND]), at.chat, at.message);
    await formatted(ctx.workspace, at.file === true ? 'editMessageCaption' : 'editMessageText',
      { chat_id: at.chat, message_id: at.message, ...(open !== undefined && open.chosen === undefined ? { reply_markup: keyboard(open.choices) } : {}) }, at.file === true ? 'caption' : 'text', content);
  },
  async remove(ctx, id) {
    const at = stands(ctx, id);
    if (!at.own || /^[0-9]+$/.test(id)) throw new Error(`telegram:${id} is not a message of yours: name yours as its receipt did`);
    await ask(ctx.workspace, 'deleteMessage', { chat_id: at.chat, message_id: at.message }, true);
  },
  async fetch(ctx, file) {
    // Only a file a message named, by the service's own id for it: never an address.
    if (!/^[A-Za-z0-9_-]{10,200}$/.test(file)) throw new Error('name the file as the message showed it under files');
    let got: Awaited<ReturnType<typeof telegramFile>>;
    try { got = await telegramFile(credentials(ctx.workspace), file, FETCH_MAX_BYTES); }
    catch (err) { throw new Error(err instanceof TelegramError ? err.message : 'the file could not be fetched'); }
    // Kept outside the workspace, under a name made of its content: it is somebody else's file, not part of the agent's code.
    const dir = join(tmpdir(), 'teneral-chat-files');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${createHash('sha256').update(got.bytes).digest('hex').slice(0, 16)}-${got.name.replace(/[^A-Za-z0-9._-]/g, '_').slice(-80)}`);
    writeFileSync(path, got.bytes, { mode: 0o600 });
    return { path, type: got.type, bytes: got.bytes.length };
  },
  typing(stimulus, workspace) {
    const to = telegramTypingTarget(stimulus);
    if (to === undefined) return undefined;
    return {
      // Telegram shows it for five seconds, or until a message of the bot's arrives, and has no way to take it back: stopping is not saying it again.
      refreshMs: 4000,
      say: async (writing) => { if (writing) await ask(workspace, 'sendChatAction', { ...to, action: 'typing' }, false); },
    };
  },
  async channelKey(ctx) {
    const ids = new Map<string, string>();
    for (const row of shown(ctx)) if (typeof row.chat === 'string' && Number.isSafeInteger(row.chat_id)) ids.set(row.chat.toLowerCase(), String(row.chat_id));
    return (channel) => ids.get(channel.trim().toLowerCase()) ?? channel.trim().toLowerCase();
  },
  knows(ctx, events, user) {
    const id = userId(user);
    const owner = Number(process.env.TENERAL_TELEGRAM_OWNER_ID);
    if (Number.isSafeInteger(owner) && owner > 0 && owner === id) return true;
    // Someone who has written to the agent: the message that woke it, the first a stimulus shows, is theirs.
    // Whoever only stands in the talk that came along with it has not written to the agent.
    return events.some((e) => e.type === 'stimulus' && SOURCES.includes(e.source) && /^Telegram (private|mention) [1-9][0-9]*\n/.test(e.text) && telegramLines(e.text)[0]?.sender_id === id);
  },
};
register(telegramService);
