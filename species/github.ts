import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { run, type Ran } from './offerkey';
import { userAgent } from '../brain/providers';

// What teneral says to GitHub, where the species lives: pushing one branch over HTTPS and three
// kinds of REST request (a pull request, reading one, a comment), as documented at
// https://docs.github.com/en/rest/pulls/pulls and https://docs.github.com/en/rest/issues/comments
// (read 2026-11-12). Written from those pages and tried only against a stand-in: see the README.
//
// The token is that of the agent's own account on GitHub, which its owner signed it in to
// (./one setup github): an offer goes out under the agent's name, never its owner's. It is kept
// in the auth directory, readable only by the owner. It reaches git
// through an askpass program made for one command, which reads the file when git asks, and it
// reaches `fetch` in a header. It is never in an environment, an argument, git's configuration,
// the journal or anything printed.

/**
 * The file the token is in, relative to the auth directory: what the owner answered at the setup of the kit `github`
 * (`./one setup github`; body/kit-settings.ts keeps every kit's answers so). The token is `token` in it.
 */
export const TOKEN_FILE = join('kits', 'github', 'settings.json');

/** The token the owner signed the agent in with at `./one setup github`; '' when there is none. */
function kitToken(auth: string): string {
  try {
    const kept: unknown = JSON.parse(readFileSync(join(auth, TOKEN_FILE), 'utf8'));
    const token = typeof kept === 'object' && kept !== null ? (kept as { token?: unknown }).token : undefined;
    return typeof token === 'string' && !/\s/.test(token.trim()) ? token.trim() : '';
  } catch { return ''; }
}
export const DEFAULT_API = 'https://api.github.com';
/** The version of the REST API the requests are written for, as the pages above name it. */
export const API_VERSION = '2026-03-10';

/** Sets the token among the kit's answers, leaving the others as they are. Owner-only, and whole or not at all. */
export function saveToken(auth: string, token: string): void {
  const value = token.trim();
  if (value === '' || /\s/.test(value)) throw new Error('a token is one word, with no spaces in it');
  const file = join(auth, TOKEN_FILE);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  let kept: Record<string, unknown> = {};
  try {
    const was: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof was === 'object' && was !== null && !Array.isArray(was)) kept = was as Record<string, unknown>;
  } catch { /* none yet */ }
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, `${JSON.stringify({ ...kept, token: value }, null, 2)}\n`);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function hasToken(auth: string): boolean {
  return kitToken(auth) !== '';
}

function readToken(auth: string): string {
  const token = kitToken(auth);
  if (token === '') throw new GitHubError(0, 'you are not signed in to GitHub here. Your owner signs you in to your own account with: ./one setup github');
  return token;
}

/** `owner/name` and the address to push to, for a remote that is on github.com in any of the usual spellings; null for anything else. */
export function githubRemote(url: string): { slug: string; https: string } | null {
  const found = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::\d+)?\/)([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return found ? { slug: found[1]!, https: `https://github.com/${found[1]}.git` } : null;
}

/** Where the species lives, as far as GitHub is concerned. */
export interface Hub {
  /** The address git pushes to and fetches from. */
  url: string;
  /** `owner/name`. */
  slug: string;
  /** The REST API's base, without a trailing slash. */
  api: string;
}

/** A request GitHub refused, or that never reached it, in words the reader can act on. `status` is 0 when nothing answered. */
export class GitHubError extends Error {
  constructor(readonly status: number, message: string, readonly detail = '') {
    super(message);
    this.name = 'GitHubError';
  }
}

/** What publishing takes, as the README tells the owner: the agent's own account, and somewhere it may push. */
export const ACCOUNT_NEEDS = 'an account of your own on GitHub, which your owner signs you in to with ./one setup github, and a place it may push to: its fork of the species, or the species itself where the maintainer added your account to it';

function refusal(hub: Hub, status: number, said: string, limited: boolean): string {
  const tail = said === '' ? '' : `: ${said}`;
  if (status === 401) return `GitHub did not accept the token (401${tail}). It has expired or was revoked: your owner signs you in again with ./one setup github`;
  if (status === 403 || status === 429) {
    if (limited) return `GitHub is limiting requests (${status}${tail}). Wait and run this again; nothing was left half done that a second run does not finish`;
    return `GitHub refused (${status}${tail}). Your account most likely lacks a permission on ${hub.slug}: publishing takes ${ACCOUNT_NEEDS}`;
  }
  if (status === 404) return `GitHub found nothing there (404${tail}). Either ${hub.slug} is not the repository, or the token was not given access to it`;
  if (status === 422) return `GitHub would not take the request as it was (422${tail})`;
  return `GitHub answered ${status}${tail}`;
}

/**
 * One request to the REST API, as teneral and with the owner's token. Returns the parsed answer;
 * throws a GitHubError for anything but a 2xx.
 */
export async function api(
  hub: Hub, auth: string, method: 'GET' | 'POST', path: string, body?: unknown, send: typeof fetch = fetch,
): Promise<unknown> {
  const token = readToken(auth);
  const init: RequestInit = {
    method,
    headers: {
      accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': API_VERSION, 'user-agent': userAgent(),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
    // Only a same-origin canonical repository redirect is followed, by hand. The token is never
    // automatically forwarded to another origin, and POST requests are never repeated.
    redirect: 'manual',
  };
  let res: Response;
  try {
    res = await send(`${hub.api}${path}`, init);
  } catch (err) {
    throw new GitHubError(0, `GitHub could not be reached at ${hub.api} (${err instanceof Error ? err.message : String(err)}). Nothing was changed there by this request; run it again when the network is back`);
  }
  if (method === 'GET' && body === undefined && [301, 302, 303, 307, 308].includes(res.status)) {
    const location = res.headers.get('location');
    if (location === null) throw new GitHubError(res.status, refusal(hub, res.status, '', false));
    const destination = new URL(location, hub.api);
    if (destination.origin !== new URL(hub.api).origin || !/^\/(?:repos\/[^/]+\/[^/]+|repositories\/\d+)\/?$/.test(destination.pathname)) {
      throw new GitHubError(res.status, refusal(hub, res.status, '', false));
    }
    await res.body?.cancel().catch(() => {});
    try {
      res = await send(destination, init);
    } catch (err) {
      throw new GitHubError(0, `GitHub could not be reached at ${hub.api} (${err instanceof Error ? err.message : String(err)}). Nothing was changed there by this request; run it again when the network is back`);
    }
  }
  let parsed: unknown = null;
  const raw = await res.text().catch(() => '');
  try { parsed = raw === '' ? null : JSON.parse(raw); } catch { /* not JSON: the status says enough */ }
  if (res.ok) return parsed;
  const o = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as { message?: unknown; errors?: unknown };
  const errors = Array.isArray(o.errors) ? o.errors.map((e) => (typeof e === 'string' ? e : String((e as { message?: unknown } | null)?.message ?? ''))).filter(Boolean) : [];
  const said = [typeof o.message === 'string' ? o.message : '', ...errors].filter(Boolean).join('; ').slice(0, 500);
  const limited = res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after');
  throw new GitHubError(res.status, refusal(hub, res.status, said, limited), said);
}

/**
 * A git command that talks to the species' repository. When a token is stored, git is given an
 * askpass program for this one command: a short script in a directory of its own that prints
 * the token out of its file when git asks for a password. The script and the environment hold the file's
 * path, never the token. Credential helpers the machine has configured are switched off for the
 * command, so none of them is handed the token to keep.
 */
export function gitRemote(dir: string, auth: string, args: string[], timeoutMs = 15_000): Ran {
  const env: Record<string, string | undefined> = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.SSH_ASKPASS;
  const quiet = ['-c', 'credential.helper=', '-c', 'core.askPass='];
  if (!hasToken(auth)) return run(['git', ...quiet, ...args], { cwd: dir, env: { ...env, GIT_ASKPASS: 'false' }, timeoutMs });
  const aside = mkdtempSync(join(tmpdir(), 'teneral-askpass-'));
  try {
    const script = join(aside, 'askpass');
    // The token is one answer among the kit's, and the script reads that one out.
    const print = `exec bun -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.env.TENERAL_ASKPASS_FILE, "utf8")).token.trim())'`;
    writeFileSync(script, `#!/bin/sh\ncase "$1" in\n  [Uu]sername*) echo x-access-token ;;\n  *) ${print} ;;\nesac\n`, { mode: 0o700 });
    chmodSync(script, 0o700);
    return run(['git', ...quiet, ...args], { cwd: dir, env: { ...env, GIT_ASKPASS: script, TENERAL_ASKPASS_FILE: join(auth, TOKEN_FILE) }, timeoutMs });
  } finally {
    rmSync(aside, { recursive: true, force: true });
  }
}

/** What git said when a command against the remote failed, in a form that names what to do. */
export function remoteFailure(hub: Hub, what: string, r: Ran): string {
  if (r.timedOut) return `${what} at ${hub.url} timed out; check the network and run the command again.`;
  const said = (r.stderr || r.stdout.toString()).trim().slice(-800);
  const hint = /authentication failed|could not read (username|password)|terminal prompts disabled|\b40[13]\b/i.test(said)
    ? ` The sign-in was not accepted for it: publishing takes ${ACCOUNT_NEEDS}.`
    : '';
  return `${what} at ${hub.url} failed:\n${said}\n${hint}`.trimEnd();
}
