import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KINDS, profileOf, programOf, signInAgents, type Run } from '../../keeper/agents';
import type { Io } from '../../keeper/setup';

function stage(answers: (string | null)[], o: { program?: 'live' | 'own' | 'none' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'teneral-agents-'));
  const where = o.program ?? 'live';
  if (where !== 'none') {
    const bin = join(root, ...(where === 'live' ? ['.teneral', 'live'] : []), 'body', 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'codex'), '');
  }
  const said: string[] = [], asked: string[] = [];
  const io: Io = { say: (text) => { said.push(text); }, ask: async (question) => { asked.push(question); return answers.shift() ?? null; } };
  const ran: { argv: string[]; home: string | undefined }[] = [];
  return { root, io, said, asked, ran };
}
/** The program's sign-in, which leaves a sign-in in its profile when it goes well. */
const signsIn = (s: ReturnType<typeof stage>, ok = true): Run => async (argv, env) => {
  s.ran.push({ argv: argv.slice(1), home: env.CODEX_HOME });
  if (argv.includes('--device-auth')) {
    if (ok) writeFileSync(join(env.CODEX_HOME!, 'auth.json'), '{}');
    return ok ? 0 : 1;
  }
  return 0;
};

test('./one setup agents signs a kind in with its own program, into the install\'s own place for sign-ins', async () => {
  const s = stage(['']);
  expect(await signInAgents({ root: s.root, io: s.io, env: {}, kinds: [KINDS[0]!], run: signsIn(s) })).toBe(0);
  const profile = profileOf(s.root, 'codex');
  expect(profile).toBe(join(s.root, '.teneral', 'auth', 'agents', 'codex'));
  expect(s.asked).toEqual(['Codex is not signed in. Sign it in now? [Y/n] ']);
  // Its own sign-in by a one-time code, then its own word on how it stands, both with its profile there.
  expect(s.ran).toEqual([{ argv: ['login', '--device-auth'], home: profile }, { argv: ['login', 'status'], home: profile }]);
  // Only the owner reads what lies there.
  expect(statSync(profile).mode & 0o777).toBe(0o700);
  expect(s.said.at(-1)).toBe('Codex: signed in. Your agent has it from now on, with no restart: it starts one with its subagent tool (who: codex).');
  // It is the program of the generation that runs, which is the body that starts workers.
  expect(programOf(s.root, KINDS[0]!)).toBe(join(s.root, '.teneral', 'live', 'body', 'node_modules', '.bin', 'codex'));
});

test('a sign-in that is there is left unless the owner says otherwise, one that failed is said, and no is no', async () => {
  const kept = stage(['']);
  mkdirSync(profileOf(kept.root, 'codex'), { recursive: true });
  writeFileSync(join(profileOf(kept.root, 'codex'), 'auth.json'), '{}');
  await signInAgents({ root: kept.root, io: kept.io, env: {}, kinds: [KINDS[0]!], run: signsIn(kept) });
  expect(kept.asked).toEqual(['Codex is signed in. Sign it in again? [y/N] ']);
  expect(kept.ran).toEqual([]);
  expect(kept.said.at(-1)).toBe('Codex: left as it is.');

  const failed = stage(['y']);
  expect(await signInAgents({ root: failed.root, io: failed.io, env: {}, kinds: [KINDS[0]!], run: signsIn(failed, false) })).toBe(0);
  expect(failed.said.at(-1)).toContain('Codex: not signed in (its sign-in ended with status 1)');
  expect(existsSync(join(profileOf(failed.root, 'codex'), 'auth.json'))).toBe(false);

  const later = stage(['n']);
  await signInAgents({ root: later.root, io: later.io, env: {}, kinds: [KINDS[0]!], run: signsIn(later) });
  expect(later.ran).toEqual([]);
  expect(later.said.at(-1)).toBe('Codex: left for later. ./one setup agents signs it in.');
});

test('a kind whose program the install has not got is taken as its kit when the owner says so, and then signed in', async () => {
  const { kitHash, writeInstalled } = await import('../../body/kits');
  // The kit, as the `kit` tool would leave it: a directory of programs, written down as taken.
  const take = (s: ReturnType<typeof stage>) => async (root: string, kit: string): Promise<string> => {
    const dir = join(root, '.teneral', 'kits');
    mkdirSync(join(dir, kit, 'bin'), { recursive: true });
    writeFileSync(join(dir, kit, 'kit.json'), JSON.stringify({ name: kit, version: '1.0.0', api: 1, bin: 'bin' }));
    writeFileSync(join(dir, kit, 'bin', 'codex'), '');
    writeInstalled(dir, { [kit]: { version: '1.0.0', source: 'test', commit: 'c', sha256: kitHash(join(dir, kit)), fetched: { program: { sha256: 'f'.repeat(64), dir: 'package' } } } });
    s.said.push(`took ${kit}`);
    return 'took';
  };
  const s = stage(['', ''], { program: 'none' });
  expect(await signInAgents({ root: s.root, io: s.io, env: {}, kinds: [KINDS[0]!], run: signsIn(s), take: take(s) })).toBe(0);
  expect(s.asked).toEqual(['Codex is not installed: its program comes with the kit `codex`, which is downloaded. Take it now? [Y/n] ', 'Codex is not signed in. Sign it in now? [Y/n] ']);
  expect(s.said).toContain('took codex');
  expect(programOf(s.root, KINDS[0]!)).toBe(join(s.root, '.teneral', 'kits', 'codex', 'bin', 'codex'));
  expect(s.ran[0]?.argv).toEqual(['login', '--device-auth']);
  expect(s.said.at(-1)).toContain('Codex: signed in.');

  const no = stage(['n'], { program: 'none' });
  await signInAgents({ root: no.root, io: no.io, env: {}, kinds: [KINDS[0]!], run: signsIn(no), take: take(no) });
  expect(no.said.at(-1)).toBe('Codex: left for later. Your agent takes the kit itself when it wants such a worker; ./one setup agents then signs it in.');
  expect(no.ran).toEqual([]);

  const fails = stage([''], { program: 'none' });
  await signInAgents({ root: fails.root, io: fails.io, env: {}, kinds: [KINDS[0]!], run: signsIn(fails), take: async () => { throw new Error('no network'); } });
  expect(fails.said.at(-1)).toBe('Codex: the kit was not taken: no network');
  // An agent from before there were kits has it as a package of its body, and that is found too.
  expect(programOf(stage([], { program: 'own' }).root, KINDS[0]!)).toContain('/body/node_modules/.bin/codex');
});

test('each kind is signed in by its own program in its own profile, and one whose sign-in is typed into has the terminal while it runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'teneral-agents-'));
  const bin = join(root, '.teneral', 'live', 'body', 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  for (const kind of KINDS) writeFileSync(join(bin, kind.program), '');
  const said: string[] = [];
  const io: Io = { say: (text) => { said.push(text); }, ask: async () => '' };
  const ran: { program: string; argv: string[]; profile: string | undefined; types: boolean }[] = [];
  const run: Run = async (argv, env, types = false) => {
    const kind = KINDS.find((k) => argv[0]!.endsWith(`/${k.program}`))!;
    ran.push({ program: kind.program, argv: argv.slice(1), profile: env[kind.home], types });
    if (argv.slice(1).join(' ') === kind.signIn.join(' ')) {
      // What each program's sign-in leaves in its profile.
      const left = { codex: 'auth.json', claude: '.credentials.json', kimi: 'credentials/kimi-code.json' }[kind.name]!;
      mkdirSync(join(env[kind.home]!, left, '..'), { recursive: true });
      writeFileSync(join(env[kind.home]!, left), '{}');
    }
    return 0;
  };
  expect(await signInAgents({ root, io, env: {}, run })).toBe(0);
  expect(KINDS.map((k) => k.name)).toEqual(['codex', 'claude', 'kimi']);
  expect(ran).toEqual([
    { program: 'codex', argv: ['login', '--device-auth'], profile: profileOf(root, 'codex'), types: false },
    { program: 'codex', argv: ['login', 'status'], profile: profileOf(root, 'codex'), types: false },
    { program: 'claude', argv: ['auth', 'login'], profile: profileOf(root, 'claude'), types: true },
    { program: 'claude', argv: ['auth', 'status'], profile: profileOf(root, 'claude'), types: false },
    // It has no word of its own on how it stands: that its sign-in left one is all that is asked.
    { program: 'kimi', argv: ['login'], profile: profileOf(root, 'kimi'), types: true },
  ]);
  for (const kind of KINDS) expect(kind.signedIn(profileOf(root, kind.name))).toBe(true);
  expect(said.filter((line) => line.includes('signed in. Your agent has it'))).toHaveLength(3);
});
