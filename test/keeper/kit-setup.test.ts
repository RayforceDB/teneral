import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kitSettingsFile, readKitSettings } from '../../body/kit-settings';
import { kitHash } from '../../body/kits';
import { plainUi, setupKit, setupOf, setupStatus } from '../../keeper/kit-setup';

const SETUP = {
  title: 'Toy chat', about: 'The agent takes part there as a member.', module: 'setup.ts',
  steps: [
    { note: 'Make a bot for it first.' },
    { ask: 'site', label: 'The address of your organization', hint: 'https://example.toy', pattern: '^https://', mismatch: 'The address must begin with https://.' },
    { secret: 'api_key', label: 'Its key' },
    { check: 'account', says: 'Asking whose account that is' },
    { choice: 'mode', label: 'What it hears', options: [{ value: 'mentions', label: 'Only what mentions it' }, { value: 'all', label: 'Everything' }] },
    { confirm: 'groups', label: 'May it be added to groups?' },
    { ask: 'nick', label: 'A name to go by', optional: true },
  ],
};

/** An install with one kit taken, as the body's `kit` tool leaves it. */
function install(manifest: Record<string, unknown>, files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'kit-setup-'));
  const dir = join(root, '.teneral', 'kits', 'toy');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'kit.json'), JSON.stringify({ name: 'toy', version: '1.0.0', api: 2, ...manifest }));
  for (const [name, text] of Object.entries(files)) { mkdirSync(join(dir, name, '..'), { recursive: true }); writeFileSync(join(dir, name), text, { mode: 0o755 }); }
  writeFileSync(join(root, '.teneral', 'kits', '.installed.json'), JSON.stringify({ toy: { version: '1.0.0', source: 's', commit: 'c', sha256: kitHash(dir) } }));
  return root;
}
/** A terminal that answers from a list, and keeps what was said and asked. */
function terminal(answers: (string | null)[]) {
  const said: string[] = [];
  const asked: { question: string; hidden: boolean }[] = [];
  return { said, asked, io: { say: (line: string) => { said.push(line); }, ask: async (question: string, o?: { hidden?: boolean }) => { asked.push({ question, hidden: o?.hidden === true }); return answers.shift() ?? null; } } };
}
const CHECKS = `export const checks = {
  account: async (values, { fetch }) => {
    const r = await fetch(values.site + '/me', { headers: { key: values.api_key } });
    if (r.status !== 200) return { ok: false, why: 'the organization does not know this key' };
    const who = await r.json();
    return { ok: true, values: { site: new URL(values.site).origin }, said: ['Connected: ' + who.name + '.'], left: ['Add the bot to the channels it is to take part in.'] };
  },
};`;

test('a manifest\'s setup is read strictly: what cannot be shown is said, and a kit without one has none', () => {
  expect(setupOf({})).toBeNull();
  const read = setupOf({ name: 'toy', setup: SETUP });
  expect(read).toMatchObject({ title: 'Toy chat', module: 'setup.ts' });
  expect((read as { steps: { kind: string }[] }).steps.map((s) => s.kind)).toEqual(['note', 'ask', 'secret', 'check', 'choice', 'confirm', 'ask']);
  for (const [setup, why] of [
    [{ steps: [] }, 'has no steps'],
    [{ steps: [{ ask: 'a', label: 'A' }, { ask: 'a', label: 'B' }] }, 'a second time'],
    [{ steps: [{ ask: 'a' }] }, 'has no label'],
    [{ steps: [{ ask: 'a', secret: 'b', label: 'A' }] }, 'is to be one of'],
    [{ steps: [{ check: 'account' }] }, 'names no file'],
    [{ module: '../x.ts', steps: [{ note: 'n' }] }, 'not a file inside the kit'],
    [{ steps: [{ ask: 'a', label: 'A', pattern: '(' }] }, 'no regular expression'],
    [{ steps: [{ choice: 'a', label: 'A', options: [{ value: 'x', label: 'X' }] }] }, 'fewer than two'],
    [{ steps: [{ run: ['p'], label: 'Sign in', proof: '../../etc' }] }, 'outside the kit'],
  ] as const) expect(setupOf({ setup })).toMatchObject({ problem: expect.stringContaining(why) });
});

test('the steps are asked in turn, a check tries the answers, and what was answered is kept where only the owner reads it', async () => {
  const root = install({ setup: SETUP }, { 'setup.ts': CHECKS });
  try {
    const sent: { url: string; key: string | null }[] = [];
    let known = false;
    const send = (async (url: string, init?: RequestInit) => {
      sent.push({ url: String(url), key: (init?.headers as Record<string, string>).key ?? null });
      return known ? Response.json({ name: 'Toy Bot' }) : new Response('', { status: 401 });
    }) as unknown as typeof fetch;
    // An address that is none, then one that is; a key the service refuses, then, asked again, one it knows.
    const t = terminal(['toy.example', 'https://toy.example/path', 'wrong-key', '', '', 'right-key', '2', 'y', '']);
    const answered = t.io.ask;
    t.io.ask = async (question, o) => { if (question.startsWith('Try again?')) known = true; return answered(question, o); };
    expect(await setupKit({ root, kit: 'toy', ui: plainUi(t.io, async () => 0), fetch: send })).toBe(0);
    expect(t.said).toContain('The address must begin with https://.');
    expect(t.said).toContain('It did not work: the organization does not know this key');
    // Asked again after the check said no: the address comes back as it was typed, the key does not.
    expect(t.asked.map((a) => a.question)).toEqual([
      'The address of your organization (https://example.toy): ', 'The address of your organization (https://example.toy): ', 'Its key (not shown as you type): ',
      'Try again? Enter for yes, n to leave: ',
      'The address of your organization (https://example.toy) [https://toy.example/path]: ', 'Its key (not shown as you type): ',
      'Which one? 1 to 2: ', 'May it be added to groups? [y/n] ', 'A name to go by: ',
    ]);
    expect(t.asked.filter((a) => a.hidden).map((a) => a.question)).toEqual(['Its key (not shown as you type): ', 'Its key (not shown as you type): ']);
    expect(sent).toEqual([{ url: 'https://toy.example/path/me', key: 'wrong-key' }, { url: 'https://toy.example/path/me', key: 'right-key' }]);
    // What the check made of the address is kept in place of what was typed; the name nobody gave is not kept.
    const auth = join(root, '.teneral', 'auth');
    expect(readKitSettings(auth, 'toy')).toEqual({ site: 'https://toy.example', api_key: 'right-key', mode: 'all', groups: 'yes' });
    expect(statSync(kitSettingsFile(auth, 'toy')).mode & 0o777).toBe(0o600);
    // The key is never said back.
    expect(t.said.join('\n')).not.toContain('right-key');
    expect(t.said).toContain('Connected: Toy Bot.');
    expect(t.said).toContain('  - Add the bot to the channels it is to take part in.');
    const setup = setupOf({ setup: SETUP }) as never;
    expect(setupStatus(setup, readKitSettings(auth, 'toy'), null)).toBe('ready');
    expect(setupStatus(setup, { site: 'x' }, null)).toBe('needed');
    expect(setupStatus(null, {}, null)).toBe('none');

    // Again: Enter keeps each answer, the secret among them, and the check tries what is kept.
    const again = terminal(['', '', '', '', '']);
    expect(await setupKit({ root, kit: 'toy', ui: plainUi(again.io, async () => 0), fetch: send })).toBe(0);
    expect(again.said.join('\n')).toContain('It is set up already');
    expect(sent.at(-1)).toEqual({ url: 'https://toy.example/me', key: 'right-key' });
    expect(readKitSettings(auth, 'toy')).toEqual({ site: 'https://toy.example', api_key: 'right-key', mode: 'all', groups: 'yes' });
    // An owner who goes in the middle leaves everything as it was.
    const gone = terminal(['https://other.example']);
    expect(await setupKit({ root, kit: 'toy', ui: plainUi(gone.io, async () => 0), fetch: send })).toBe(0);
    expect(readKitSettings(auth, 'toy').site).toBe('https://toy.example');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a program the kit brings is run at the terminal with the kit\'s own directory, and its step is done when its proof is there', async () => {
  const root = install({ bin: 'bin', setup: { title: 'Toy worker', steps: [{ run: ['toy', 'login', '--home={profile}'], label: 'Sign it in', how: 'It shows a code.', env: { TOY_HOME: '{profile}' }, types: true, proof: 'auth.json' }] } },
    { 'bin/toy': '#!/bin/sh\n' });
  try {
    const profile = join(root, '.teneral', 'auth', 'kits', 'toy', 'profile');
    const ran: { argv: string[]; home: string | undefined; types: boolean }[] = [];
    let works = false;
    const run = async (argv: string[], env: Record<string, string | undefined>, types: boolean) => { ran.push({ argv, home: env.TOY_HOME, types }); if (works) writeFileSync(join(profile, 'auth.json'), '{}'); return 0; };
    // The program ended well and left no sign-in: not done.
    const first = terminal(['']);
    expect(await setupKit({ root, kit: 'toy', ui: plainUi(first.io, run) })).toBe(1);
    expect(first.said.join('\n')).toContain('Sign it in: it did not work');
    works = true;
    const second = terminal(['y']);
    expect(await setupKit({ root, kit: 'toy', ui: plainUi(second.io, run) })).toBe(0);
    expect(ran.at(-1)).toEqual({ argv: [join(root, '.teneral', 'kits', 'toy', 'bin', 'toy'), 'login', `--home=${profile}`], home: profile, types: true });
    expect(second.said).toContain('It shows a code.');
    expect(second.said).toContain('Sign it in: done.');
    expect(statSync(profile).mode & 0o777).toBe(0o700);
    // Done before: Enter leaves it, and nothing is run.
    const third = terminal(['']);
    expect(await setupKit({ root, kit: 'toy', ui: plainUi(third.io, run) })).toBe(0);
    expect(third.asked[0]!.question).toBe('Sign it in: done before. Do it again? [y/N] ');
    expect(ran).toHaveLength(2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a kit that is not there, asks nothing, or cannot be shown is said so, and nothing is written', async () => {
  const root = install({});
  try {
    const none = terminal([]);
    expect(await setupKit({ root, kit: 'toy', ui: plainUi(none.io, async () => 0) })).toBe(0);
    expect(none.said.join('\n')).toContain('asks nothing of you');
    const absent = terminal([]);
    expect(await setupKit({ root, kit: 'other', ui: plainUi(absent.io, async () => 0) })).toBe(1);
    expect(absent.said.join('\n')).toContain('has no kit named other');
    expect(readFileSync(join(root, '.teneral', 'kits', '.installed.json'), 'utf8')).toContain('toy');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a kit that is not here is offered to be taken, then set up; the list as lines says how each stands', async () => {
  const { ensureKit, setupKitsPlain } = await import('../../keeper/kit-setup');
  const root = mkdtempSync(join(tmpdir(), 'kit-setup-take-'));
  try {
    const said: string[] = [];
    const answers = ['', 'toy', 'https://x.example', ''];
    const io = { say: (line: string) => { said.push(line); }, ask: async (q: string) => { said.push(q); return answers.shift() ?? null; } };
    const take = async (r: string, kit: string): Promise<string> => {
      const dir = join(r, '.teneral', 'kits', kit);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'kit.json'), JSON.stringify({ name: kit, version: '1.0.0', api: 2, setup: { title: 'Toy', steps: [{ ask: 'site', label: 'Where' }] } }));
      writeFileSync(join(r, '.teneral', 'kits', '.installed.json'), JSON.stringify({ [kit]: { version: '1.0.0', source: 's', commit: 'c', sha256: 'h' } }));
      return `Took ${kit}.`;
    };
    expect(await ensureKit({ root, kit: 'Not A Kit', io, take })).toBe(false);
    // Enter takes it; then the list, the kit chosen by name, its one question, and Enter leaves.
    expect(await ensureKit({ root, kit: 'toy', io, take })).toBe(true);
    expect(said.join('\n')).toContain('Took toy.');
    expect(await setupKitsPlain({ root, io, take })).toBe(0);
    expect(said.join('\n')).toMatch(/toy\s+needs you/);
    expect(said.join('\n')).toMatch(/toy\s+set up/);
    expect(JSON.parse(readFileSync(join(root, '.teneral', 'auth', 'kits', 'toy', 'settings.json'), 'utf8'))).toEqual({ site: 'https://x.example' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a kit written for an earlier body is offered to be taken again, and what was set up for it stays', async () => {
  const { ensureKit, fitsBody } = await import('../../keeper/kit-setup');
  const { KIT_API } = await import('../../body/kits');
  const { writeKitSettings } = await import('../../body/kit-settings');
  const root = mkdtempSync(join(tmpdir(), 'kit-setup-stale-'));
  try {
    const dir = join(root, '.teneral', 'kits', 'toy');
    const put = (api: number) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'kit.json'), JSON.stringify({ name: 'toy', version: '1.0.0', api })); };
    put(KIT_API - 1);
    writeFileSync(join(root, '.teneral', 'kits', '.installed.json'), JSON.stringify({ toy: { version: '1.0.0', source: 's', commit: 'c', sha256: 'h' } }));
    writeKitSettings(join(root, '.teneral', 'auth'), 'toy', { site: 'https://x.example' });
    expect(fitsBody(root, 'toy')).toBe(false);
    const asked: string[] = [];
    const io = { say: () => {}, ask: async (q: string) => { asked.push(q); return ''; } };
    expect(await ensureKit({ root, kit: 'toy', io, take: async () => { put(KIT_API); return 'Took toy.'; } })).toBe(true);
    expect(asked[0]).toContain('written for an earlier body');
    expect(readKitSettings(join(root, '.teneral', 'auth'), 'toy')).toEqual({ site: 'https://x.example' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a check shows what it waits for and is told when the owner leaves; a question that must be yes keeps nothing on no, and words itself with what was found', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kit-setup-must-'));
  try {
    const dir = join(root, '.teneral', 'kits', 'toy');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'kit.json'), JSON.stringify({ name: 'toy', version: '1.0.0', api: 2, setup: { title: 'Toy', module: 'setup.ts', steps: [
      { secret: 'pass', label: 'A word' }, { check: 'signIn', says: 'Asking for a code' },
      { confirm: 'own', label: 'It was {login}, with {pass}. Yours?', default: 'no', must: true, refused: 'Then not {login}.' },
    ] } }));
    writeFileSync(join(root, '.teneral', 'kits', '.installed.json'), JSON.stringify({ toy: { version: '1.0.0', source: 's', commit: 'c', sha256: 'h' } }));
    const leaving = new AbortController();
    let handed: AbortSignal | undefined;
    const load = async () => ({ checks: { signIn: async (_v: unknown, o: { show: (lines: string[], code?: string) => void; signal: AbortSignal }) => { handed = o.signal; o.show(['Type this there:'], 'AB12'); return { ok: true, values: { token: 't0ken', login: 'morrow' } }; } } });
    const go = async (answers: string[]) => {
      const said: string[] = [];
      const io = { say: (line: string) => { said.push(line); }, ask: async (q: string) => { said.push(q); return answers.shift() ?? null; } };
      return { status: await setupKit({ root, kit: 'toy', ui: plainUi(io, async () => 1), load, signal: leaving.signal }), said: said.join('\n') };
    };
    const no = await go(['hunter2', 'n']);
    expect(no.status).toBe(1);
    expect(no.said).toContain('AB12');
    // What was found is in the question's words; what the owner typed as a secret never is.
    expect(no.said).toContain('It was morrow, with {pass}. Yours?');
    expect(no.said).toContain('Then not morrow.');
    expect(readKitSettings(join(root, '.teneral', 'auth'), 'toy')).toEqual({});
    expect(handed).toBe(leaving.signal);
    expect((await go(['hunter2', 'y'])).status).toBe(0);
    expect(readKitSettings(join(root, '.teneral', 'auth'), 'toy')).toEqual({ pass: 'hunter2', token: 't0ken', login: 'morrow', own: 'yes' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a note and a question name what was answered so far, and a check says which answers are not kept', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kit-setup-forget-'));
  try {
    const dir = join(root, '.teneral', 'kits', 'toy');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'kit.json'), JSON.stringify({ name: 'toy', version: '1.0.0', api: 2, setup: { title: 'Toy', module: 'setup.ts', steps: [
      { ask: 'client', label: 'Its client' }, { secret: 'pass', label: 'A word' },
      { note: 'Open https://toy.example/in?client={client}&word={pass}' },
      { ask: 'returned', label: 'What {client} was sent back', optional: true }, { check: 'signIn', says: 'Asking' },
    ] } }));
    writeFileSync(join(root, '.teneral', 'kits', '.installed.json'), JSON.stringify({ toy: { version: '1.0.0', source: 's', commit: 'c', sha256: 'h' } }));
    const load = async () => ({ checks: { signIn: async (v: Record<string, string>) => ({ ok: true, values: { token: `for ${v.returned}` }, forget: ['returned'] }) } });
    const said: string[] = [];
    const answers = ['abc', 'hunter2', 'one-time'];
    const io = { say: (line: string) => { said.push(line); }, ask: async (q: string) => { said.push(q); return answers.shift() ?? null; } };
    expect(await setupKit({ root, kit: 'toy', ui: plainUi(io, async () => 1), load })).toBe(0);
    // The secret the owner typed is never put into words.
    expect(said.join('\n')).toContain('Open https://toy.example/in?client=abc&word={pass}');
    expect(said.join('\n')).toContain('What abc was sent back');
    expect(readKitSettings(join(root, '.teneral', 'auth'), 'toy')).toEqual({ client: 'abc', pass: 'hunter2', token: 'for one-time' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a kit taken at the terminal comes from where the owner\'s .env says the agent takes its kits', async () => {
  const { kitsRepository } = await import('../../keeper/kit-setup');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'teneral-test-kitsrepo-'));
  try {
    expect(kitsRepository(root, {})).toBeUndefined();
    writeFileSync(join(root, '.env'), 'TENERAL_MODEL=m\n# TENERAL_KITS_REPOSITORY=https://example.invalid/no\nTENERAL_KITS_REPOSITORY="https://example.invalid/fork-kits"\n');
    expect(kitsRepository(root, {})).toBe('https://example.invalid/fork-kits');
    // What the terminal itself was told goes first.
    expect(kitsRepository(root, { TENERAL_KITS_REPOSITORY: 'https://example.invalid/other' })).toBe('https://example.invalid/other');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
