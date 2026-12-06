import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Packages that carry a native program in a package made for one kind of machine, beside a
 * launcher that only works after an install script has replaced it. The stem runs no such script
 * (immune/packages.ts), so the directory of the package that was installed for this machine goes on
 * the PATH itself, before the launchers: `[scope, the beginning of the platform package's name]`.
 */
const NATIVE_PACKAGES: readonly (readonly [string, string])[] = [['@ast-grep', 'cli-']];

/**
 * Where the body's own programs are, for anything it starts: the commands it carries (body/bin, when it has any),
 * the programs of the packages it takes (immune/packages.ts: the native ones above, then
 * body/node_modules/.bin), those of its organs (immune/organs.ts), each organ's `bin` and its
 * directory, and those of its kits. They come before the image's, so a generation runs what it pins and was gated with.
 */
export function commandDirs(env: Record<string, string | undefined> = process.env, body: string = import.meta.dir): string[] {
  const list = (dir: string): string[] => { try { return readdirSync(dir).sort(); } catch { return []; } };
  const dirs = [join(body, 'bin')];
  for (const [scope, prefix] of NATIVE_PACKAGES) {
    for (const name of list(join(body, 'node_modules', scope))) if (name.startsWith(prefix)) dirs.push(join(body, 'node_modules', scope, name));
  }
  dirs.push(join(body, 'node_modules', '.bin'));
  const organs = env.TENERAL_ORGANS;
  if (organs !== undefined && organs !== '') for (const name of list(organs)) dirs.push(join(organs, name, 'bin'), join(organs, name));
  // The programs of the kits it took (body/kits.ts), last: what a generation pins and was gated with comes before them.
  for (const dir of (env.TENERAL_KIT_BINS ?? '').split(':')) if (dir !== '') dirs.push(dir);
  return dirs.filter((dir) => existsSync(dir));
}

/** `env` with those directories first on its PATH. */
export function withCommands(env: Record<string, string | undefined>, dirs: string[] = commandDirs(env)): Record<string, string | undefined> {
  const path = [...dirs, ...(env.PATH === undefined || env.PATH === '' ? [] : [env.PATH])].join(':');
  return path === '' ? env : { ...env, PATH: path };
}

/** The file a program name stands for, looked for in the body's own directories first; null when there is none. */
export function program(name: string, env: Record<string, string | undefined> = process.env): string | null {
  return Bun.which(name, { PATH: withCommands(env).PATH ?? '' });
}

/** A name that says what it holds is a credential: `TENERAL_API_KEY`, `AGENTMAIL_API_KEY`, `GH_TOKEN`, `DB_PASSWORD`. One that ends otherwise is not: a `_FILE` is a path, `TOKENS` a count. */
const SECRET_NAME = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)$/i;

/**
 * What a command may see of the agent's environment: all of it but what is named as a key, a token,
 * a secret or a password, and where the sign-ins lie. Docker hands the container every line of `.env`, so the provider's key is
 * not the only one there; and what a command prints is journaled and sent to the provider in every
 * request after. Neither is it told where the owner's sign-ins are kept (`TENERAL_AUTH`): what a kit's program needs of
 * its own kit's answers, it is told apart (body/main.ts), and no other kit's and no provider's sign-in with it.
 *
 * It lies here, with the rest of what a command is started with, and not among the tools: the workers of other kinds
 * need it too, and the brain reaches them, so in the tools' file it brought every tool into the brain and the tools
 * into a circle with themselves.
 */
export function bashEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => name !== 'TENERAL_AUTH' && !SECRET_NAME.test(name)));
}
