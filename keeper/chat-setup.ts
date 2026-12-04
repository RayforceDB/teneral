import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Io } from './setup';

// Connecting the agent to a chat: `./one setup chat`.
//
// An agent takes part in Zulip through an account there and in Telegram as a bot. What it needs
// of either is a file in its workspace with the account's key, and until now the owner wrote that
// file by hand, from a paragraph of the README. This asks for what the service gave them, tries it
// against the service before anything is written, says whose account it is, and writes the file,
// readable by them alone. A running agent takes it up within a minute.
//
// The key is typed here by the owner and goes to the service it belongs to, to be tried, and into
// that file. It is not shown as it is typed, and nothing here says it back.

export interface ChatSetupOptions {
  root: string;
  io: Io;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  /** The service asked for by name (`./one setup zulip`), when one was. */
  only?: 'zulip' | 'telegram';
}

class Cancelled extends Error {}

/** Where the agent's workspace is in an install, and so where it looks for these files (body/main.ts). */
export const workspaceOf = (root: string): string => join(root, '.teneral', 'candidate');
export const zulipFile = (root: string): string => join(workspaceOf(root), '.teneral', 'zulip.json');
export const telegramFile = (root: string): string => join(workspaceOf(root), '.teneral', 'telegram.json');

/** Written whole or not at all, and never readable by anyone else for a moment. */
function writeSecret(file: string, data: Record<string, string>): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 200);

export interface ZulipAccount { name: string; id: number; bot: boolean; email: string }
/** Asks the organization whose account this key is. Throws with why it could not be told, never with the key. */
export async function zulipAccount(site: string, email: string, key: string, send: typeof fetch = fetch): Promise<ZulipAccount> {
  let r: Response;
  try {
    r = await send(new URL('/api/v1/users/me', site), { headers: { Authorization: `Basic ${Buffer.from(`${email}:${key}`).toString('base64')}` }, signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new Error(`${new URL(site).host} could not be reached: ${reason(err).replaceAll(key, '[key]')}`);
  }
  let d: Record<string, unknown> = {};
  try { d = await r.json() as Record<string, unknown>; } catch { /* said below */ }
  if (r.status === 401 || r.status === 403) throw new Error('the organization does not know this e-mail with this key');
  if (r.status !== 200 || d.result !== 'success' || typeof d.user_id !== 'number') throw new Error(`the organization answered ${r.status}${typeof d.msg === 'string' ? `: ${d.msg.slice(0, 160)}` : ''}`);
  return { name: typeof d.full_name === 'string' ? d.full_name : email, id: d.user_id, bot: d.is_bot === true, email: typeof d.email === 'string' ? d.email : email };
}

export interface TelegramBot { username: string; name: string; id: number; hearsGroups: boolean; webhook: string }
const TOKEN = /^[0-9]{3,20}:[A-Za-z0-9_-]{20,100}$/;
/** Asks Telegram which bot this token is, and whether something else already takes its messages. Throws with why, never with the token. */
export async function telegramBot(token: string, send: typeof fetch = fetch, api = 'https://api.telegram.org'): Promise<TelegramBot> {
  const call = async (method: string): Promise<Record<string, unknown>> => {
    let r: Response;
    try { r = await send(`${api}/bot${token}/${method}`, { signal: AbortSignal.timeout(15_000) }); } catch (err) { throw new Error(`Telegram could not be reached: ${reason(err).replaceAll(token, '[token]')}`); }
    let d: Record<string, unknown> = {};
    try { d = await r.json() as Record<string, unknown>; } catch { /* said below */ }
    if (r.status === 401 || r.status === 404) throw new Error('Telegram does not know this token');
    if (r.status !== 200 || d.ok !== true || typeof d.result !== 'object' || d.result === null) throw new Error(`Telegram answered ${r.status}${typeof d.description === 'string' ? `: ${d.description.slice(0, 160)}` : ''}`);
    return d.result as Record<string, unknown>;
  };
  const me = await call('getMe');
  if (me.is_bot !== true || typeof me.id !== 'number') throw new Error('that token is not a bot\'s');
  const hook = await call('getWebhookInfo');
  return { username: typeof me.username === 'string' ? me.username : '', name: typeof me.first_name === 'string' ? me.first_name : '', id: me.id, hearsGroups: me.can_read_all_group_messages === true, webhook: typeof hook.url === 'string' ? hook.url : '' };
}

/** The whole dialogue. Returns the exit status: 0 when a tried account is in place or nothing was to change, 1 when nothing could be written. */
export async function connectChat(o: ChatSetupOptions): Promise<number> {
  const { io } = o;
  const send = o.fetch ?? fetch;
  const ask = async (question: string, hidden = false): Promise<string> => {
    const answer = await io.ask(question, hidden ? { hidden: true } : undefined);
    if (answer === null) throw new Cancelled();
    return answer.trim();
  };
  if (!existsSync(workspaceOf(o.root))) {
    io.say('The agent has no workspace yet: it gets one when it is first started. Run ./one up once, then ./one setup chat again.');
    return 1;
  }
  // Whether the owner's settings name another file than the one written here: the setup itself is not run with them, so `.env` is looked at.
  const named = (name: 'ZULIP' | 'TELEGRAM'): boolean => {
    const setting = `TENERAL_${name}_CREDENTIALS_FILE`;
    if ((o.env ?? process.env)[setting] !== undefined) return true;
    try { return new RegExp(`^${setting}=.`, 'm').test(readFileSync(join(o.root, '.env'), 'utf8')); } catch { return false; }
  };
  try {
    let which = o.only;
    if (which === undefined) {
      io.say('\nConnect the agent to a chat. It takes part there as a member: it hears what is said to it and may answer.\n');
      io.say(`  1  Zulip      through an account of its own there, a bot's or a person's${existsSync(zulipFile(o.root)) ? '   (connected: this replaces it)' : ''}`);
      io.say(`  2  Telegram   as a bot you make for it${existsSync(telegramFile(o.root)) ? '   (connected: this replaces it)' : ''}`);
      for (;;) {
        const answer = (await ask('\nWhich one? 1, 2, or nothing to leave: ')).toLowerCase();
        if (answer === '') { io.say('Nothing was changed.'); return 0; }
        if (answer === '1' || answer === 'zulip') { which = 'zulip'; break; }
        if (answer === '2' || answer === 'telegram') { which = 'telegram'; break; }
        io.say('Type 1 or 2.');
      }
    }

    if (which === 'zulip') {
      if (named('ZULIP')) io.say('\nNote: TENERAL_ZULIP_CREDENTIALS_FILE in .env names another file than the one this writes. Take that line out, or the agent goes on reading the other.');
      io.say('\nZulip. The agent needs an account of its own in your organization. A bot is the simplest:');
      io.say('  in Zulip, open Personal settings, Bots, Add a new bot, of type "Generic bot". No e-mail address of its own is needed.');
      io.say('  Its e-mail and its API key are shown there once it is made.\n');
      for (;;) {
        let site = await ask('The address of your organization (for example https://example.zulipchat.com): ');
        if (site === '') { io.say('Nothing was changed.'); return 0; }
        if (!/^https?:\/\//i.test(site)) site = `https://${site}`;
        let url: URL;
        try { url = new URL(site); } catch { io.say('That is not an address.'); continue; }
        if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') { io.say('The address must begin with https:// and hold no name or password.'); continue; }
        const email = await ask('The account\'s e-mail (a bot\'s ends in -bot@...): ');
        const key = await ask('Its API key (not shown as you type): ', true);
        if (email === '' || key === '') { io.say('Both are needed.'); continue; }
        io.say('Asking the organization whose account that is...');
        let account: ZulipAccount;
        try { account = await zulipAccount(url.origin, email, key, send); } catch (err) {
          io.say(`It did not work: ${reason(err)}.`);
          if ((await ask('Try again? Enter for yes, n to leave: ')).toLowerCase().startsWith('n')) { io.say('Nothing was changed.'); return 1; }
          continue;
        }
        writeSecret(zulipFile(o.root), { site: url.origin, email, api_key: key });
        io.say(`\nConnected: ${account.name} (${account.email}), ${account.bot ? 'a bot' : 'a person\'s account'}, in ${url.host}.`);
        io.say('A running agent begins to listen within a minute; no restart is needed.');
        io.say('\nWhat is left, and is done elsewhere:');
        io.say('  - Make yourself its owner there: in ./one talk type /owner zulip and send the code it gives to the agent in a direct message from your own account.');
        if (account.bot) {
          io.say('  - Add the bot to the channels it is to take part in: a bot is in no channel until someone adds it, and a mention in a channel it is not in does not reach it.');
          io.say('  - Other agents of this project hear a bot in a channel only once it has addressed them; a direct message and a mention are always heard.');
        }
        return 0;
      }
    }

    if (named('TELEGRAM')) io.say('\nNote: TENERAL_TELEGRAM_CREDENTIALS_FILE in .env names another file than the one this writes. Take that line out, or the agent goes on reading the other.');
    io.say('\nTelegram. The agent takes part as a bot, which you make for it:');
    io.say('  in Telegram, open a conversation with @BotFather, send /newbot and answer its two questions.');
    io.say('  It answers with the bot\'s token, a line like 123456789:AA... Whoever holds it is the bot.');
    io.say('  Everything said to a bot passes through Telegram readable to Telegram.\n');
    for (;;) {
      const token = await ask('The bot\'s token (not shown as you type): ', true);
      if (token === '') { io.say('Nothing was changed.'); return 0; }
      if (!TOKEN.test(token)) { io.say('That is not a token: it is digits, a colon, and thirty-five or so letters and digits.'); continue; }
      io.say('Asking Telegram which bot that is...');
      let bot: TelegramBot;
      try { bot = await telegramBot(token, send); } catch (err) {
        io.say(`It did not work: ${reason(err)}.`);
        if ((await ask('Try again? Enter for yes, n to leave: ')).toLowerCase().startsWith('n')) { io.say('Nothing was changed.'); return 1; }
        continue;
      }
      if (bot.webhook !== '') {
        io.say(`\nThis bot's messages are sent to a webhook (${new URL(bot.webhook).host}): something else takes them, and the agent would hear nothing.`);
        io.say('Give the agent a bot of its own, or take the webhook away, then run this again. Nothing was changed.');
        return 1;
      }
      writeSecret(telegramFile(o.root), { token });
      io.say(`\nConnected: @${bot.username} (${bot.name}).`);
      io.say('A running agent begins to listen within a minute; no restart is needed.');
      io.say('\nWhat is left, and is done elsewhere:');
      io.say(`  - Make yourself its owner there: in ./one talk type /owner telegram and send the code it gives to @${bot.username} in a direct message from your own account.`);
      io.say(bot.hearsGroups
        ? '  - In a group it hears everything that is said: its privacy mode is off.'
        : '  - In a group it hears only what mentions it, answers to it and commands: its privacy mode is on. To let it hear a whole group, send /setprivacy to @BotFather, choose the bot and Disable, then remove it from the group and add it again.');
      io.say('  - One bot serves one agent: give every agent a bot of its own.');
      return 0;
    }
  } catch (err) {
    if (!(err instanceof Cancelled)) throw err;
    io.say('\nLeft as it was: nothing was changed.');
    return 0;
  }
}
