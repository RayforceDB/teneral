import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { authDir } from '../brain/providers';
import type { Io } from './setup';
import { kitPrograms } from '../body/kits';
import { kitTool } from '../body/kit-tools';
import type { ToolContext } from '../body/tools';

// The sign-ins of the agent's workers of other kinds (README, Subagents): `./one setup agents`.
//
// Such a worker is a program somebody else makes, on a plan of its own. The program is a kit
// the agent takes (body/kits.ts), of the kind's name; what the owner gives is the sign-in, once, with that program's own way of
// signing in: a one-time code typed at the maker's page, in a browser where the owner is logged
// in. Nothing is typed here and no key is stored in `.env`. The sign-in lies with the others, in
// `.teneral/auth/agents/<kind>/`, where the body looks for it each time a worker is started, so a
// running agent has the worker from then on with no restart.

export interface Kind {
  /** By which the agent names it (`who`). */
  name: string;
  /** What it is called to the owner. */
  title: string;
  /** Its program, as a package of the body puts it on the PATH. */
  program: string;
  /** The variable that says where its profile lies. */
  home: string;
  /** The package that brought it, in an agent from before its program was a kit of the kind's name. */
  from: string;
  /** Its own sign-in, by a one-time code, and its own word on whether it is signed in. */
  signIn: string[];
  status?: string[];
  /** Whether a sign-in lies in its profile. */
  signedIn: (profile: string) => boolean;
  /** How its sign-in goes, said to the owner before it begins. */
  how: string;
  /** Its sign-in asks for something to be typed here (a code its page shows), so the terminal is its own while it runs. */
  types?: true;
}

export const KINDS: Kind[] = [
  {
    name: 'codex', title: 'Codex', program: 'codex', home: 'CODEX_HOME', from: '@openai/codex',
    signIn: ['login', '--device-auth'], status: ['login', 'status'],
    signedIn: (profile) => existsSync(join(profile, 'auth.json')),
    how: 'It shows an address and a one-time code. Open the address in a browser where you are logged in to the account it is to use, and type the code there.',
  },
  {
    name: 'claude', title: 'Claude Code', program: 'claude', home: 'CLAUDE_CONFIG_DIR', from: '@anthropic-ai/claude-code',
    signIn: ['auth', 'login'], status: ['auth', 'status'],
    signedIn: (profile) => existsSync(join(profile, '.credentials.json')),
    how: 'It shows an address. Open it in a browser where you are logged in to the account it is to use, and paste the code that page gives you here.',
    types: true,
  },
  {
    name: 'kimi', title: 'Kimi Code', program: 'kimi', home: 'KIMI_CODE_HOME', from: '@moonshot-ai/kimi-code',
    signIn: ['login'],
    // Its sign-in leaves files under credentials/ (body/driver-kimi.ts looks for the same).
    signedIn: (profile) => { try { return readdirSync(join(profile, 'credentials')).length > 0; } catch { return false; } },
    how: 'It shows an address and a one-time code. Open the address in a browser where you are logged in to the account it is to use, and enter the code there. It may first ask which region the account is of.',
    types: true,
  },
];

/** Where a kind's profile lies in this install. */
export const profileOf = (root: string, kind: string): string => join(authDir(root), 'agents', kind);

/** Where the install keeps the kits its agent took (body/kits.ts). */
export const kitsOf = (root: string): string => join(root, '.teneral', 'kits');

/**
 * The kind's program: what the kit of its name brought, or, in an agent from before there were
 * kits, what its body holds as a package. Null when the install has neither.
 */
export function programOf(root: string, kind: Kind): string | null {
  for (const dir of kitPrograms(kitsOf(root)).bins) {
    if (existsSync(join(dir, kind.program))) return join(dir, kind.program);
  }
  for (const body of [join(root, '.teneral', 'live', 'body'), join(root, 'body')]) {
    const file = join(body, 'node_modules', '.bin', kind.program);
    if (existsSync(file)) return file;
  }
  return null;
}

/** Takes the kit of a kind for this install; returns what was said of it. Throws when it could not be taken. */
export type Take = (root: string, kit: string) => Promise<string>;
const takeKit: Take = (root, kit) => kitTool(kitsOf(root), process.env.TENERAL_KITS_REPOSITORY ? { repository: process.env.TENERAL_KITS_REPOSITORY } : {}).run({ action: 'take', name: kit }, {} as ToolContext);

/** Runs a program at the owner's terminal, which it writes to, and reads from when `types`. Returns its exit status. */
export type Run = (argv: string[], env: Record<string, string | undefined>, types?: boolean) => Promise<number>;
const atTerminal: Run = async (argv, env, types = false) => {
  // While it reads the terminal the setup does not: a line typed for the program would otherwise go to either.
  if (types) process.stdin.pause();
  try {
    const p = Bun.spawn(argv, { env, stdin: types ? 'inherit' : 'ignore', stdout: 'inherit', stderr: 'inherit' });
    return await p.exited;
  } finally {
    if (types) process.stdin.resume();
  }
};

/** The step: each kind in turn, signed in when the owner says so. Returns the exit status of the setup. */
export async function signInAgents(o: { root: string; io: Io; env?: Record<string, string | undefined>; run?: Run; kinds?: Kind[]; take?: Take }): Promise<number> {
  const { io } = o;
  const run = o.run ?? atTerminal;
  io.say('Workers of other kinds: coding agents somebody else makes, which your agent may set on a task as it does a subagent of its own. Each runs on a plan you sign it in to here, not on the plan your agent thinks on, unless you sign it in to the same account.');
  for (const kind of o.kinds ?? KINDS) {
    io.say('');
    let program = programOf(o.root, kind);
    if (program === null) {
      // Its program is a kit, which the agent takes when it wants such a worker. The owner who came to sign it in wants it now.
      const answer = await io.ask(`${kind.title} is not installed: its program comes with the kit \`${kind.name}\`, which is downloaded. Take it now? [Y/n] `);
      if (answer === null) return 1;
      if (!(answer.trim() === '' || /^y/i.test(answer.trim()))) { io.say(`${kind.title}: left for later. Your agent takes the kit itself when it wants such a worker; ./one setup agents then signs it in.`); continue; }
      try { await (o.take ?? takeKit)(o.root, kind.name); } catch (err) { io.say(`${kind.title}: the kit was not taken: ${err instanceof Error ? err.message : String(err)}`); continue; }
      program = programOf(o.root, kind);
      if (program === null) { io.say(`${kind.title}: the kit was taken and its program is not there. Nothing else was changed.`); continue; }
    }
    const profile = profileOf(o.root, kind.name);
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    // A kit's program is told where its archive lies as the body would tell it.
    const env = { ...(o.env ?? process.env), ...kitPrograms(kitsOf(o.root)).vars, [kind.home]: profile };
    const has = kind.signedIn(profile);
    const answer = await io.ask(has ? `${kind.title} is signed in. Sign it in again? [y/N] ` : `${kind.title} is not signed in. Sign it in now? [Y/n] `);
    if (answer === null) return 1;
    const yes = answer.trim() === '' ? !has : /^y/i.test(answer.trim());
    if (!yes) { io.say(has ? `${kind.title}: left as it is.` : `${kind.title}: left for later. ./one setup agents signs it in.`); continue; }
    io.say(kind.how);
    const code = await run([program, ...kind.signIn], env, kind.types === true);
    if (code !== 0 || !kind.signedIn(profile)) { io.say(`${kind.title}: not signed in (its sign-in ended with status ${code}). Nothing else was changed; run ./one setup agents to try again.`); continue; }
    if (kind.status !== undefined) await run([program, ...kind.status], env);
    io.say(`${kind.title}: signed in. Your agent has it from now on, with no restart: it starts one with its subagent tool (who: ${kind.name}).`);
  }
  return 0;
}
