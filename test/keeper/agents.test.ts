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
  expect(await signInAgents({ root: s.root, io: s.io, env: {}, run: signsIn(s) })).toBe(0);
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
  await signInAgents({ root: kept.root, io: kept.io, env: {}, run: signsIn(kept) });
  expect(kept.asked).toEqual(['Codex is signed in. Sign it in again? [y/N] ']);
  expect(kept.ran).toEqual([]);
  expect(kept.said.at(-1)).toBe('Codex: left as it is.');

  const failed = stage(['y']);
  expect(await signInAgents({ root: failed.root, io: failed.io, env: {}, run: signsIn(failed, false) })).toBe(0);
  expect(failed.said.at(-1)).toContain('Codex: not signed in (its sign-in ended with status 1)');
  expect(existsSync(join(profileOf(failed.root, 'codex'), 'auth.json'))).toBe(false);

  const later = stage(['n']);
  await signInAgents({ root: later.root, io: later.io, env: {}, run: signsIn(later) });
  expect(later.ran).toEqual([]);
  expect(later.said.at(-1)).toBe('Codex: left for later. ./one setup agents signs it in.');
});

test('an agent whose body has not got the program is told how it takes it, and nothing is asked', async () => {
  const s = stage([], { program: 'none' });
  expect(await signInAgents({ root: s.root, io: s.io, env: {}, run: signsIn(s) })).toBe(0);
  expect(s.asked).toEqual([]);
  expect(s.said.at(-1)).toContain("Codex: your agent's body does not have it. It takes it by a mutation that adds @openai/codex to body/package.json");
  // A seed that was never started has it in its own body.
  expect(programOf(stage([], { program: 'own' }).root, KINDS[0]!)).toContain('/body/node_modules/.bin/codex');
});
