import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectChat, telegramFile, workspaceOf, zulipFile } from '../../keeper/chat-setup';
import type { Io } from '../../keeper/setup';
import { telegramCredentials } from '../../body/telegram';
import { zulipCredentials } from '../../body/zulip';

const KEY = 'zulip-key-never-shown-0123456789';
const TOKEN = '123456789:AAtelegram-token-never-shown-0123456789';

/** A terminal that answers from a list, and keeps what was said and what was asked hidden. */
function terminal(answers: (string | null)[]): Io & { said: string[]; hidden: string[] } {
  const said: string[] = [], hidden: string[] = [];
  return {
    said, hidden,
    say: (text) => { said.push(text); },
    ask: async (question, o) => { said.push(question); if (o?.hidden) hidden.push(question); return answers.length === 0 ? null : answers.shift()!; },
  };
}
const install = (started = true): string => { const root = mkdtempSync(join(tmpdir(), 'teneral-chat-')); if (started) mkdirSync(workspaceOf(root), { recursive: true }); return root; };
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });

test('Zulip is connected from the setup: what the owner typed is tried against the organization, the account is named, and only then is the file written, for them alone', async () => {
  const root = install();
  const asked: { url: string; auth: string | null }[] = [];
  let ok = false;
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
    return ok ? json({ result: 'success', user_id: 42, full_name: 'Mica', is_bot: true, email: 'mica-bot@example.zulipchat.com' }) : json({ result: 'error', msg: 'Invalid API key' }, 401);
  }) as unknown as typeof fetch;
  // A wrong key first: nothing is written, and it is asked again.
  const io = terminal(['1', 'example.zulipchat.com', 'mica-bot@example.zulipchat.com', 'a-wrong-key', '', 'https://example.zulipchat.com', 'mica-bot@example.zulipchat.com', KEY]);
  const first = connectChat({ root, io, fetch: (async (...a: Parameters<typeof fetch>) => { const r = await send(...a); ok = true; return r; }) as unknown as typeof fetch });
  expect(await first).toBe(0);
  expect(asked.map((a) => a.url)).toEqual(['https://example.zulipchat.com/api/v1/users/me', 'https://example.zulipchat.com/api/v1/users/me']);
  expect(asked[1]!.auth).toBe(`Basic ${Buffer.from(`mica-bot@example.zulipchat.com:${KEY}`).toString('base64')}`);
  const text = io.said.join('\n');
  expect(text).toContain('It did not work: the organization does not know this e-mail with this key.');
  expect(text).toContain('Connected: Mica (mica-bot@example.zulipchat.com), a bot, in example.zulipchat.com.');
  expect(text).toContain('/owner zulip');
  expect(text).toContain('Add the bot to the channels');
  // The key was asked for hidden, and is said back nowhere.
  expect(io.hidden).toHaveLength(2);
  expect(text).not.toContain(KEY);
  expect(text).not.toContain('a-wrong-key');
  // The file is what the body reads, and is the owner's alone.
  expect(zulipCredentials(zulipFile(root))).toEqual({ site: 'https://example.zulipchat.com', email: 'mica-bot@example.zulipchat.com', api_key: KEY });
  expect(statSync(zulipFile(root)).mode & 0o777).toBe(0o600);
  expect(existsSync(telegramFile(root))).toBe(false);
});

test('Telegram is connected from the setup: the token is tried, the bot is named with what it hears in a group, and a bot whose messages go to a webhook is not taken', async () => {
  const root = install();
  let hook = 'https://elsewhere.example/hook';
  const asked: string[] = [];
  const send = (async (url: string | URL | Request) => {
    asked.push(String(url).replace(TOKEN, '[token]'));
    if (String(url).endsWith('/getMe')) return json({ ok: true, result: { id: 7, is_bot: true, first_name: 'Mica', username: 'mica_teneral_bot', can_read_all_group_messages: false } });
    return json({ ok: true, result: { url: hook } });
  }) as unknown as typeof fetch;
  const refused = terminal(['not a token', TOKEN]);
  expect(await connectChat({ root, io: refused, fetch: send, only: 'telegram' })).toBe(1);
  expect(refused.said.join('\n')).toContain('That is not a token');
  expect(refused.said.join('\n')).toContain('sent to a webhook (elsewhere.example)');
  expect(existsSync(telegramFile(root))).toBe(false);
  hook = '';
  const io = terminal([TOKEN]);
  expect(await connectChat({ root, io, fetch: send, only: 'telegram' })).toBe(0);
  const text = io.said.join('\n');
  expect(text).toContain('Connected: @mica_teneral_bot (Mica).');
  expect(text).toContain('/owner telegram and send the code it gives to @mica_teneral_bot');
  expect(text).toContain('its privacy mode is on');
  expect(text).not.toContain(TOKEN);
  expect(asked.every((url) => url.startsWith('https://api.telegram.org/bot[token]/'))).toBe(true);
  expect(telegramCredentials(telegramFile(root))).toEqual({ token: TOKEN, api: 'https://api.telegram.org' });
  expect(statSync(telegramFile(root)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(telegramFile(root), 'utf8'))).toEqual({ token: TOKEN });
});

test('nothing is written for an agent that never started, for an owner who leaves, or when the service cannot be reached', async () => {
  const fresh = install(false);
  const none = terminal([]);
  expect(await connectChat({ root: fresh, io: none })).toBe(1);
  expect(none.said.join('\n')).toContain('Run ./one up once, then ./one setup chat again.');
  const root = install();
  const left = terminal(['']);
  expect(await connectChat({ root, io: left })).toBe(0);
  expect(left.said.at(-1)).toBe('Nothing was changed.');
  const ended = terminal(['2']);
  expect(await connectChat({ root, io: ended })).toBe(0);
  expect(ended.said.at(-1)).toContain('nothing was changed');
  const down = (async () => { throw new Error(`connect failed for bot${TOKEN}`); }) as unknown as typeof fetch;
  const io = terminal([TOKEN, 'n']);
  expect(await connectChat({ root, io, fetch: down, only: 'telegram' })).toBe(1);
  expect(io.said.join('\n')).toContain('Telegram could not be reached');
  expect(io.said.join('\n')).not.toContain(TOKEN);
  expect(existsSync(telegramFile(root))).toBe(false);
  // A setting that names another file is said, since the agent would go on reading that one.
  const other = terminal(['']);
  await connectChat({ root, io: other, only: 'zulip', env: { TENERAL_ZULIP_CREDENTIALS_FILE: '/elsewhere/zulip.json' } });
  expect(other.said.join('\n')).toContain('TENERAL_ZULIP_CREDENTIALS_FILE in .env names another file');
});

test('a word that names no step of the setup is refused with the steps there are, and nothing is run', async () => {
  const child = Bun.spawn(['bun', join(import.meta.dir, '..', '..', 'keeper', 'setup.ts'), 'telegrams'], { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
  const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(code).toBe(2);
  expect(err).toContain('no step named telegrams');
  for (const step of ['github', 'agents', 'chat', 'zulip', 'telegram']) expect(err).toContain(step);
});
