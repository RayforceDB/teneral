import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { identity } from '../body/envelope';
import { DEFAULT_CHECKS, dropLeftoverGateTrees, repoRoot, runGates, type Check, type GateResult } from '../immune/gates';
import { DEFAULT_API, GitHubError, TOKEN_FILE, TOKEN_NEEDS, api, gitRemote, githubRemote, hasToken, remoteFailure, saveToken, type Hub } from './github';
import { appendEvent } from '../brain/journal';
import { GIT_NAMESPACE, KEY_FILE, WITNESS_NAMESPACE, commitSigner, ensureKey, run, signCommits, signText, signerOf, type Key } from './offerkey';
import { approvedSummary, chooseApproval } from '../immune/approval';
import { approve, approved, approvedLine, leaveApproval, tell, useApproval } from '../keeper/owner';
import { isProtected } from '../immune/protected';
import { speciesRef as resolveSpecies } from './species';
import { authDir, userAgent } from '../brain/providers';

// Offering a change to the species, and witnessing somebody else's offer.
//
// The species is a git repository; only a human merges into its main branch. An individual that
// built something of general use puts it on a branch of its own that holds nothing else, and then:
//
//   check     the stem looks at the branch as a stranger would: it descends from the species, its
//             commits are signed with this individual's key, its last commit says what and why,
//             nothing in it looks private, and the gates pass on it as on a fresh seed;
//   approve   the owner says that exactly this commit may go out (keeper/owner.ts);
//   publish   the commit is pushed to contrib/<individual>/<name> and a pull request is opened;
//   witness   another individual runs the same check on that pull request and posts what it saw.
//
// None of it reaches the species' main branch, and none of it is a boundary against a body that
// means harm: the agent has a shell where the key, the token and the approvals lie. It keeps an
// honest agent from publishing by mistake what it should not, and gives the human who merges
// something to go by.

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const COMMIT = /^[0-9a-f]{40}$/;
const short = (commit: string): string => commit.slice(0, 12);

function git(dir: string, ...args: string[]): string {
  const r = run(['git', ...args], { cwd: dir });
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout.toString()).trim()}`);
  return r.stdout.toString();
}
const gitOk = (dir: string, ...args: string[]): boolean => run(['git', ...args], { cwd: dir }).code === 0;

// --- settings ---

/**
 * The owner's settings. They are read from `.env` itself where there is one, at every command: a
 * change needs no restart, and a variable set in the shell the agent runs commands in changes
 * nothing. Without that file (an install run by hand), from the environment.
 */
export function settings(root: string, env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  let text: string;
  try {
    text = readFileSync(join(root, '.env'), 'utf8');
  } catch {
    return env;
  }
  const found: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m) found[m[1]!] = m[2]!.trim();
  }
  return found;
}

export type Consent = 'ask' | 'auto' | 'off';

/** `TENERAL_PUBLISH`: whether anything goes out, and whether the owner is asked first. Anything but `auto` and `off` is `ask`. */
export function consent(s: Record<string, string | undefined>): Consent {
  return s.TENERAL_PUBLISH === 'auto' || s.TENERAL_PUBLISH === 'off' ? s.TENERAL_PUBLISH : 'ask';
}

/**
 * Which ref is the species, as the receiving side decides it (`speciesRef` in species/species.ts): `TENERAL_UPSTREAM`,
 * as `<remote>/<branch>` or a local branch, with the same defaults. `remote` is null for a local branch,
 * which can be checked against but not published to.
 */
export function speciesRef(root: string, s: Record<string, string | undefined>): { ref: string; remote: string | null; branch: string } {
  const found = resolveSpecies(root, s.TENERAL_UPSTREAM);
  if ('problem' in found) throw new Error(found.problem);
  return { ref: found.name, remote: found.remote?.name ?? null, branch: found.remote?.branch ?? found.name };
}

/** The species' head as this install knows it. Nothing is fetched here. */
export function speciesHead(root: string, s: Record<string, string | undefined>): string {
  const { ref } = speciesRef(root, s);
  const r = run(['git', 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: root });
  if (r.code !== 0) throw new Error(`the species ref ${ref} (TENERAL_UPSTREAM) names no commit here`);
  return r.stdout.toString().trim();
}

/**
 * Where the species is published: the remote of its ref. A remote on github.com is pushed to over
 * HTTPS whatever way it is spelled here. `TENERAL_SPECIES_REPO` (`owner/name`) and
 * `TENERAL_GITHUB_API` say it for a remote that is somewhere else: a GitHub server of one's own, or a test.
 */
export function hubOf(root: string, s: Record<string, string | undefined>): Hub & { branch: string } {
  const { ref, remote, branch } = speciesRef(root, s);
  if (remote === null) throw new Error(`the species ref ${ref} is a local branch, and there is nowhere to publish to. TENERAL_UPSTREAM has to name it as <remote>/<branch>`);
  const url = git(root, 'remote', 'get-url', remote).trim();
  const known = githubRemote(url);
  const slug = s.TENERAL_SPECIES_REPO || known?.slug;
  if (!slug || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(slug)) {
    throw new Error(`the remote ${remote} (${url}) is not on github.com, so TENERAL_SPECIES_REPO has to say which repository it is, as owner/name`);
  }
  return { url: known?.https ?? url, slug, api: (s.TENERAL_GITHUB_API || DEFAULT_API).replace(/\/+$/, ''), branch };
}

/** Where an offer is pushed: a repository, and who owns it. `fork` is false when that is the species' own repository. */
export interface Outlet { url: string; slug: string; owner: string; fork: boolean }

/**
 * Where this owner's offers are pushed. A stranger has no right to write to the species' repository
 * and needs none: the commit goes to the owner's fork, and the pull request is opened from there.
 *
 * `TENERAL_FORK` (`owner/name`) names the fork outright. Unset, GitHub is asked who the token
 * belongs to, and the fork is that account's repository of the species' name, when it is a fork of
 * the species. An owner who may push to the species itself and has no fork, a maintainer, pushes
 * there. Anyone else is told to make the fork. `TENERAL_FORK_URL` gives the address git pushes
 * to where it cannot be told from the species' own: a GitHub server of one's own, or a test.
 */
export async function outletOf(i: Install, hub: Hub, send?: typeof fetch): Promise<Outlet> {
  const onGitHub = githubRemote(hub.url) !== null;
  const urlOf = (slug: string): string => {
    if (i.s.TENERAL_FORK_URL) return i.s.TENERAL_FORK_URL;
    if (onGitHub) return `https://github.com/${slug}.git`;
    throw new Error(`the species is not on github.com, so TENERAL_FORK_URL has to give the address git pushes to for ${slug}`);
  };
  const own: Outlet = { url: hub.url, slug: hub.slug, owner: hub.slug.split('/')[0]!, fork: false };
  const named = (i.s.TENERAL_FORK ?? '').trim();
  if (named !== '') {
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(named)) throw new Error(`TENERAL_FORK is "${named}", which is not a repository as owner/name`);
    return named === hub.slug ? own : { url: urlOf(named), slug: named, owner: named.split('/')[0]!, fork: true };
  }
  const login = (await api(hub, i.auth, 'GET', '/user', undefined, send) as { login?: unknown } | null)?.login;
  if (typeof login !== 'string' || !/^[A-Za-z0-9._-]+$/.test(login)) throw new Error('GitHub did not say whose token this is, so the fork cannot be found. TENERAL_FORK in .env names it, as owner/name');
  const slug = `${login}/${hub.slug.split('/')[1]}`;
  if (slug === hub.slug) return own;
  let repo: { full_name?: unknown; fork?: unknown; parent?: { full_name?: unknown } } | null;
  try {
    repo = await api(hub, i.auth, 'GET', `/repos/${slug}`, undefined, send) as { full_name?: unknown; fork?: unknown; parent?: { full_name?: unknown } } | null;
  } catch (err) {
    if (!(err instanceof GitHubError) || err.status !== 404) throw err;
    repo = null;
  }
  if (repo?.fork === true && repo.parent?.full_name === hub.slug) return { url: urlOf(slug), slug, owner: login, fork: true };
  // A renamed or transferred default repository may redirect back to the species itself. That is
  // the maintainer case below; a different existing repository must never be mistaken for a fork.
  if (repo !== null && repo.full_name !== hub.slug) throw new Error(`${slug} exists and is not a fork of ${hub.slug}. If the fork has another name, TENERAL_FORK in .env names it, as owner/name`);
  const species = await api(hub, i.auth, 'GET', `/repos/${hub.slug}`, undefined, send) as { permissions?: { push?: unknown } } | null;
  if (species?.permissions?.push === true) return own;
  throw new Error(`${login} has no fork of ${hub.slug} yet. Your owner makes one, with one click, at https://github.com/${hub.slug}/fork; then run this again. The approval still stands`);
}

// --- the leak scan ---

export interface Finding {
  /** The commit that brings it, or the one whose message holds it. */
  commit: string;
  /** `path`, `path:line`, or `the commit message`. */
  where: string;
  what: string;
}

/** Directories of an individual that are never committed, at the top of the repository. */
const PRIVATE_TOP = ['soul', 'memory', 'inbox', 'node_modules'];
/** Names that are private wherever they stand in a path, also as part of a longer name (`.teneral.bak`). */
const PRIVATE_ANYWHERE = ['.teneral'];
/**
 * A name that is an environment file's: `.env`, `.env.local`, `prod.env`, `.envrc`. The species'
 * own `.env.example` is the one such name that is published.
 */
const ENV_NAME = /\.env(\.|$)|^\.envrc$/i;
/** File names keys and stored sign-ins are usually kept under. */
const KEY_NAME = /^(id_(rsa|dsa|ecdsa|ed25519)(_sk)?|\.npmrc|\.netrc|_netrc|\.pypirc|\.git-credentials|.*\.(pem|p12|pfx|ppk|keystore|key))$/i;

/** Strings that look like a credential whoever issued it. Each is a shape, not a proof. */
const SHAPES: readonly [string, RegExp][] = [
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['a GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ['an API key (sk-...)', /\bsk-[A-Za-z0-9_-]{24,}/],
  ['an AWS access key id', /\bAKIA[0-9A-Z]{16}\b/],
  ['a Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['a signed web token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/],
  ['an address with a password in it', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:[^\s/@'"]{6,}@[^\s'"]/i],
];
/** A quoted value of some length given to a name that says it is a secret. */
const ASSIGNED = /(?:api[_-]?key|secret|passw(?:or)?d|token|authorization)["']?\s*[:=]\s*["'`]([A-Za-z0-9+/_.=-]{24,})["'`]/i;

interface Secret { value: string; what: string }

/**
 * This install's own secrets, to be looked for literally: what `.env` and the environment hold
 * under a name that says key, token, secret or password, and what the files of the auth directory
 * hold. They are compared and never shown.
 */
export function ownSecrets(root: string, env: Record<string, string | undefined> = process.env): Secret[] {
  const found: Secret[] = [];
  const add = (value: unknown, what: string) => {
    if (typeof value === 'string' && value.trim().length >= 12) found.push({ value: value.trim(), what });
  };
  const named = /KEY|TOKEN|SECRET|PASSW/i;
  for (const [source, values] of [['.env', existsSync(join(root, '.env')) ? settings(root, {}) : {}], ['the environment', env]] as const) {
    for (const [name, value] of Object.entries(values)) if (named.test(name)) add(value, `the value of ${name} from ${source}`);
  }
  const auth = authDir(root);
  let names: string[] = [];
  try { names = readdirSync(auth); } catch { /* no credentials here */ }
  for (const name of names) {
    if (name.endsWith('.pub') || name.endsWith('.tmp') || name.startsWith('.')) continue;
    let text: string;
    try { text = readFileSync(join(auth, name), 'utf8'); } catch { continue; }
    const at = `.teneral/auth/${name}`;
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    if (typeof parsed === 'object' && parsed !== null) {
      for (const [field, value] of Object.entries(parsed)) if (/token|secret|key|email|subject|passw/i.test(field) && field !== 'token_type') add(value, `${field} from ${at}`);
    } else {
      // A token is one line; a key is many, and each of them gives it away.
      for (const line of text.split('\n')) if (!line.startsWith('-----') && line.trim().length >= 20) add(line, `a line of ${at}`);
    }
  }
  return found;
}

function inText(text: string, secrets: readonly Secret[]): string | null {
  for (const s of secrets) if (text.includes(s.value)) return `${s.what}, literally`;
  for (const [what, shape] of SHAPES) if (shape.test(text)) return `what looks like ${what}`;
  const assigned = ASSIGNED.exec(text);
  if (assigned && /[0-9]/.test(assigned[1]!) && /[A-Za-z]/.test(assigned[1]!)) return 'a long literal value given to a name that says secret, token, key or password';
  return null;
}

function pathProblem(path: string, layout: ReadonlySet<string>): string | null {
  const segments = path.split('/');
  if (/[\\\x00-\x1f\x7f"]/.test(path)) return 'a path with a control character, a quote or a backslash in it';
  if (PRIVATE_TOP.includes(segments[0]!)) return `under ${segments[0]}/, which belongs to one individual and is never committed`;
  const hit = segments.find((s) => PRIVATE_ANYWHERE.some((name) => s.includes(name)) || (ENV_NAME.test(s) && s !== '.env.example'));
  if (hit !== undefined) return `named ${hit}, which is where an install keeps what is its own`;
  if (KEY_NAME.test(segments.at(-1)!)) return 'named the way key files and stored sign-ins are';
  if (!layout.has(segments[0]!)) return `outside the species' layout: nothing named ${segments[0]} is at the top of the species`;
  return null;
}

/**
 * Looks through everything the commits from `base` to `tip` would publish: every path a commit
 * touches, every line a commit adds, and every commit message. History counts: a file added by
 * one commit and removed by the next is still published.
 *
 * What it refuses: a path outside what the species has at its top; a path under a private
 * directory or named the way private files are; an added line or a message that holds one of this
 * install's own secrets literally, or a string shaped like a credential.
 *
 * What it does not catch: anything private that is prose (a name, an address, something the owner
 * said), a secret that is encoded, split or shaped unlike the above, anything inside a file git
 * takes for binary, and a secret of somebody else's that has no known shape. It is a net for
 * mistakes. The owner reading the summary is the check.
 */
export function scan(root: string, base: string, tip: string, secrets: readonly Secret[]): { findings: Finding[]; binary: string[] } {
  const findings: Finding[] = [];
  const binary = new Set<string>();
  const layout = new Set(git(root, 'ls-tree', '-z', '--name-only', base).split('\0').filter(Boolean));
  // A directory first adopted into this individual's accepted live generation is not an unknown
  // private layout merely because the species has not merged it yet. This is a narrow receipt of
  // the existing approval/promotion, not permission to publish other new top-level paths.
  try {
    const current = JSON.parse(readFileSync(join(root, '.teneral', 'state.json'), 'utf8')) as { current?: unknown };
    if (typeof current.current === 'string' && COMMIT.test(current.current)) {
      for (const entry of git(root, 'ls-tree', '-z', '--name-only', current.current).split('\0').filter(Boolean)) {
        if (/^[a-z][a-z0-9_-]*$/.test(entry)) layout.add(entry);
      }
    }
  } catch { /* no accepted state: the species layout alone decides */ }
  for (const commit of git(root, 'rev-list', '--reverse', `${base}..${tip}`).split('\n').filter(Boolean)) {
    // The message, and both names a commit carries: who wrote it and who committed it are published with it.
    const message = inText(git(root, 'log', '-1', '--format=%an <%ae>%n%cn <%ce>%n%B', commit), secrets);
    if (message !== null) findings.push({ commit, where: 'the commit message', what: message });
    // Against the first parent: what this commit, and for a merge what its other side, brings in.
    for (const path of git(root, 'diff', '--name-only', '--no-renames', '-z', `${commit}^`, commit).split('\0').filter(Boolean)) {
      const problem = pathProblem(path, layout);
      if (problem !== null) findings.push({ commit, where: path, what: problem });
    }
    let path = '';
    let line = 0;
    let inHunk = false;
    for (const row of git(root, 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-U0', `${commit}^`, commit).split('\n')) {
      if (row.startsWith('diff --git ')) {
        inHunk = false;
      } else if (!inHunk && row.startsWith('+++ ')) {
        path = row.slice(4).replace(/^b\//, '');
      } else if (!inHunk && row.startsWith('Binary files ')) {
        binary.add(/ and (?:b\/)?(.*) differ$/.exec(row)?.[1] ?? row);
      } else if (row.startsWith('@@ ')) {
        inHunk = true;
        line = Number(/\+(\d+)/.exec(row)?.[1] ?? 1) - 1;
      } else if (inHunk && row.startsWith('+')) {
        line += 1;
        const what = inText(row.slice(1), secrets);
        if (what !== null) findings.push({ commit, where: `${path}:${line}`, what });
      }
    }
  }
  return { findings, binary: [...binary] };
}

// --- the check ---

export interface Step {
  name: string;
  /** null: not run, because an earlier step failed. */
  ok: boolean | null;
  detail: string;
}

export interface Report {
  what: 'publish' | 'witness';
  ok: boolean;
  commit: string;
  /** The species commit it was checked against. */
  species: string;
  /** The local branch, for an offer of one's own. */
  branch?: string;
  /** The pull request, for a witness. */
  pr?: number;
  /** The last commit's subject and the rest of its message: the pull request's title and description. */
  title: string;
  body: string;
  commits: { commit: string; subject: string; signer: string | null }[];
  files: { path: string; change: string; bytes: number }[];
  /** The changed paths outside the body, which a mutation changes only with its owner's approval: the stem, its tests, the project's own files. */
  outside: string[];
  /** Changed files git takes for binary: nothing looked inside them. */
  binary: string[];
  steps: Step[];
  at: string;
  /** The end of what the failing gate printed. Kept here and shown here; never sent anywhere. */
  output?: string;
  published?: { url: string; branch: string; at: string };
  /** The owner took it back: it does not wait, cannot go out, and is no longer shown. A new check of the branch makes a new record. */
  withdrawn?: { at: string; why?: 'stale' };
}

/** What the last commit of an offer has to say, each at the start of a line of its message. */
export const SECTIONS = ['What it changes:', 'Why:', 'Evidence:', 'Not verified:'] as const;

/** The gates of a mutation, in the order they run, as a fresh seed meets them. */
const GATES = ['body', 'organs', 'packages', 'types', 'tests-stem', 'tests-body', 'smoke'] as const;

/**
 * The full gates on `commit` as if it were a fresh seed: its organs as it pins them, the
 * type check, the tests of everything outside the body, the agent's own tests and the smoke run, in a checkout made for it.
 * The commit is compared with itself, so the rule about which paths a mutation may change, and any
 * rule about what the rest must be identical to, has nothing to say here: an offer may touch the
 * stem, and it is the human who decides about that.
 */
async function seedGates(root: string, commit: string, o: { provider?: string; signal?: AbortSignal; checks?: readonly Check[]; smoke?: boolean }): Promise<GateResult> {
  // Named like a gate checkout, so one left behind by a kill is cleared with those at the next start.
  const tree = join(root, '.teneral', `gate-offer-${short(commit)}`);
  const drop = () => {
    if (existsSync(tree)) run(['git', 'worktree', 'remove', '--force', tree], { cwd: root });
    rmSync(tree, { recursive: true, force: true });
    // Remove only this offer's registration; never prune the repository's other worktrees.
    dropLeftoverGateTrees(root);
  };
  mkdirSync(join(root, '.teneral'), { recursive: true });
  drop();
  try {
    git(root, 'worktree', 'add', '--detach', tree, commit);
    return await runGates(tree, commit, commit, o.checks ?? DEFAULT_CHECKS, { signal: o.signal, provider: o.provider, ...(o.smoke === undefined ? {} : { smoke: o.smoke }) });
  } catch (err) {
    return { ok: false, gate: 'immune', output: reasonOf(err) };
  } finally {
    drop();
  }
}

/** What `commit` holds beyond `species`, read from git alone: nothing is run. */
export function describe(root: string, species: string, commit: string): Pick<Report, 'title' | 'body' | 'commits' | 'files' | 'outside'> {
  const message = git(root, 'log', '-1', '--format=%B', commit).trim();
  const [title = '', ...rest] = message.split('\n');
  const commits = git(root, 'rev-list', '--reverse', `${species}..${commit}`).split('\n').filter(Boolean).map((c) => ({
    commit: c, subject: git(root, 'log', '-1', '--format=%s', c).trim(), signer: commitSigner(root, c),
  }));
  const sizes = new Map<string, number>();
  for (const record of git(root, 'ls-tree', '-r', '-l', '-z', commit).split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    sizes.set(record.slice(tab + 1), Number(record.slice(0, tab).split(/ +/)[3]) || 0);
  }
  const fields = git(root, 'diff', '--name-status', '--no-renames', '-z', species, commit).split('\0').filter(Boolean);
  const files: Report['files'] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const change = ({ A: 'added', M: 'changed', D: 'removed', T: 'changed' } as Record<string, string>)[fields[i]![0]!] ?? fields[i]!;
    files.push({ path: fields[i + 1]!, change, bytes: sizes.get(fields[i + 1]!) ?? 0 });
  }
  return { title, body: rest.join('\n').trim(), commits, files, outside: files.map((f) => f.path).filter(isProtected) };
}

export interface CheckOptions {
  what: 'publish' | 'witness';
  /** For an offer of one's own: every commit must be signed with this key, and the last must describe the offer. */
  key?: Key;
  secrets?: readonly Secret[];
  provider?: string;
  signal?: AbortSignal;
  /** In place of running the gates: for tests of everything around them. */
  gates?: (commit: string) => Promise<GateResult>;
}

/**
 * Looks at `commit` as an offer on top of `species`. Every step that only reads is done whatever
 * the others said; the gates, which run the commit's code, only when all of those passed.
 */
export async function check(root: string, species: string, commit: string, o: CheckOptions): Promise<Report> {
  const steps: Step[] = [];
  const descends = commit !== species && gitOk(root, 'merge-base', '--is-ancestor', species, commit);
  const empty = { title: '', body: '', commits: [], files: [], outside: [] };
  const said = descends ? describe(root, species, commit) : empty;
  steps.push({
    name: 'descends', ok: descends,
    detail: descends ? `${said.commits.length} commit${said.commits.length === 1 ? '' : 's'} on top of the species at ${short(species)}`
      : `it is not built on the species' head, ${short(species)}: start the branch there, or rebase it onto it, so that it holds your offer and nothing else`,
  });
  let binary: string[] = [];
  if (descends) {
    const signers = [...new Set(said.commits.map((c) => c.signer ?? 'none'))];
    const unsigned = said.commits.filter((c) => (o.key ? c.signer !== o.key.fingerprint : c.signer === null));
    steps.push({
      name: 'signed', ok: unsigned.length === 0,
      detail: unsigned.length === 0 ? `every commit carries a valid SSH signature, by ${signers.join(', ')}${o.key ? ' (this individual\'s key)' : '; whose key that is, nothing here knows'}`
        : `${unsigned.map((c) => short(c.commit)).join(', ')} ${o.key ? `not signed with this individual's key (${o.key.fingerprint}): bun species/offer.ts sign <branch> signs them` : 'carry no valid SSH signature'}`,
    });
    if (o.what === 'publish') {
      const missing = SECTIONS.filter((s) => !said.body.split('\n').some((line) => line.toLowerCase().startsWith(s.toLowerCase())));
      steps.push({
        name: 'description', ok: missing.length === 0 && said.title !== '',
        detail: missing.length === 0 ? 'the last commit\'s message says what it changes, why, the evidence and what was not verified'
          : `the last commit's message becomes the pull request's text and has to have a line starting with each of: ${SECTIONS.join(' ')} Missing: ${missing.join(' ')}`,
      });
    }
    const scanned = scan(root, species, commit, o.secrets ?? []);
    binary = scanned.binary;
    steps.push({
      name: 'scan', ok: scanned.findings.length === 0,
      detail: scanned.findings.length === 0 ? 'no private path, none of this install\'s own secrets and nothing shaped like a credential, in any commit or message'
        : scanned.findings.slice(0, 20).map((f) => `${short(f.commit)} ${f.where}: ${f.what}`).join('\n'),
    });
  }
  let output: string | undefined;
  if (steps.every((s) => s.ok)) {
    const r = await (o.gates ?? ((c: string) => seedGates(root, c, { provider: o.provider, signal: o.signal })))(commit);
    const at = (GATES as readonly string[]).indexOf(r.gate);
    if (!r.ok && at === -1) {
      steps.push({ name: 'gates', ok: false, detail: `the gates could not be run to an answer (${r.gate})` });
    } else {
      GATES.forEach((gate, i) => steps.push({ name: gate, ok: r.ok || i < at ? true : i === at ? false : null, detail: '' }));
    }
    if (!r.ok) output = r.output;
  } else {
    for (const gate of GATES) steps.push({ name: gate, ok: null, detail: '' });
  }
  return { what: o.what, ok: steps.every((s) => s.ok === true), commit, species, ...said, binary, steps, at: new Date().toISOString(), ...(output === undefined ? {} : { output }) };
}

const mark = (ok: boolean | null): string => (ok === null ? 'not run' : ok ? 'pass' : 'FAIL');

// A report holds words nobody here wrote: a commit's message, its paths, what its code printed, and
// for a witness all of it a stranger's. It is read at the terminal where the owner decides whether
// that code may run or go out, so nothing in it may move the cursor, clear the screen or turn the
// order of the letters around.
const UNSEEN = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
/** Text of several lines, with nothing in it but what is seen. */
const seen = (text: string): string => text.replace(/\r\n?/g, '\n').replace(UNSEEN, '');
/** The same for what stands in one row: a line break or a tab in it is a blank. */
const row = (text: string): string => seen(text).replace(/[\n\t]+/g, ' ');

/** A report with every word in it made safe to print. What it says is unchanged; a clean report comes back as it was. */
export function cleanReport(r: Report): Report {
  return {
    ...r,
    ...(r.branch === undefined ? {} : { branch: row(r.branch) }),
    title: row(r.title ?? ''),
    body: seen(r.body ?? ''),
    commits: (r.commits ?? []).map((c) => ({ ...c, subject: row(c.subject ?? ''), signer: c.signer === null || c.signer === undefined ? null : row(c.signer) })),
    files: (r.files ?? []).map((f) => ({ ...f, path: row(f.path ?? ''), change: row(f.change ?? '') })),
    outside: (r.outside ?? []).map(row),
    binary: (r.binary ?? []).map(row),
    steps: r.steps.map((s) => ({ ...s, name: row(String(s.name)), detail: seen(String(s.detail ?? '')) })),
    ...(r.output === undefined ? {} : { output: seen(r.output) }),
    ...(r.published === undefined ? {} : { published: { ...r.published, url: row(r.published.url), branch: row(r.published.branch) } }),
  };
}

/** The report as the owner and the agent read it. */
export function formatReport(raw: Report): string {
  const r = cleanReport(raw);
  const lines: string[] = [];
  lines.push(`${r.what === 'witness' ? `pull request #${r.pr}` : `offer ${r.branch ?? ''}`.trim()}: commit ${r.commit}`);
  lines.push(`on the species at ${short(r.species)}`);
  if (r.title !== '') lines.push('', `  ${r.title}`, ...(r.body === '' ? [] : ['', ...r.body.split('\n').map((l) => `  ${l}`)]));
  if (r.commits.length > 0) lines.push('', `commits (${r.commits.length}):`, ...r.commits.map((c) => `  ${short(c.commit)} ${c.subject}`));
  if (r.files.length > 0) {
    const total = r.files.reduce((sum, f) => sum + f.bytes, 0);
    lines.push('', `files (${r.files.length}, ${total} bytes as they would stand):`, ...r.files.map((f) => `  ${f.change.padEnd(8)}${String(f.bytes).padStart(8)}  ${f.path}`));
  }
  if (r.outside.length > 0) lines.push('', `It changes ${r.outside.length} path${r.outside.length === 1 ? '' : 's'} a mutation could not: the stem, its tests or the project's own files.`, ...r.outside.map((p) => `  ${p}`));
  if (r.binary.length > 0) lines.push('', `Binary, so nothing looked inside: ${r.binary.join(', ')}`);
  lines.push('', 'checks:');
  for (const s of r.steps) lines.push(`  ${s.name.padEnd(13)}${mark(s.ok)}${s.detail === '' ? '' : `  ${s.detail.split('\n').join('\n                 ')}`}`);
  if (r.output) lines.push('', 'the failing gate printed, at its end:', ...r.output.trimEnd().split('\n').slice(-40).map((l) => `  | ${l}`));
  if (r.published) lines.push('', `published ${r.published.at} as ${r.published.branch}: ${r.published.url}`);
  return lines.join('\n');
}

// --- records ---

/** Where the stem keeps what it found for each commit it checked, and what became of it. */
export const offersDir = (root: string): string => join(root, '.teneral', 'offers');

function saveReport(root: string, r: Report): void {
  mkdirSync(offersDir(root), { recursive: true });
  const file = join(offersDir(root), `${r.commit}.json`);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(r, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

export function readReport(root: string, commit: string): Report | null {
  try {
    const r = JSON.parse(readFileSync(join(offersDir(root), `${commit}.json`), 'utf8')) as Report;
    // Cleaned as it is read: every list and every line that names an offer is made from here.
    return r.commit === commit && Array.isArray(r.steps) ? cleanReport(r) : null;
  } catch {
    return null;
  }
}

export function reports(root: string): Report[] {
  let names: string[] = [];
  try { names = readdirSync(offersDir(root)); } catch { /* nothing was ever checked */ }
  return names.filter((n) => /^[0-9a-f]{40}\.json$/.test(n)).map((n) => readReport(root, n.slice(0, 40))).filter((r): r is Report => r !== null)
    .sort((a, b) => a.at.localeCompare(b.at));
}

/** Whether a checked commit is waiting for the owner's word. */
const waiting = (owner: string, r: Report): boolean => (r.what === 'witness' || r.ok) && !r.published && !r.withdrawn && !approved(owner, r.commit);

// --- the token ---

/** A directory beside the stored token where one that was typed is tried before it takes that place. */
const TRIAL = '.token-trial-';

/**
 * Stores `token` as this install's GitHub token, once `tryIt` has passed with it. The token is tried
 * from a directory of its own, so the one in use stays in use until the new one is known to work:
 * a command that is cut off in the middle leaves the old token where it was, never an untried one
 * in its place. `tryIt` is given the directory to read the token from, and throws when it is refused.
 */
export async function storeToken(auth: string, token: string, tryIt: (auth: string) => Promise<unknown>): Promise<void> {
  mkdirSync(auth, { recursive: true, mode: 0o700 });
  // What an earlier run that was cut off left: a trial that never ended, and, from before trials, the
  // token in use set aside under `.github-token.before` with an untried one standing in its place.
  for (const name of readdirSync(auth)) if (name.startsWith(TRIAL)) rmSync(join(auth, name), { recursive: true, force: true });
  const before = join(auth, `.${TOKEN_FILE}.before`);
  if (existsSync(before)) renameSync(before, join(auth, TOKEN_FILE));
  const trial = mkdtempSync(join(auth, TRIAL));
  try {
    saveToken(trial, token);
    await tryIt(trial);
    saveToken(auth, token);
  } finally {
    rmSync(trial, { recursive: true, force: true });
  }
}

// --- the install, as these commands need it ---

interface Install {
  root: string;
  s: Record<string, string | undefined>;
  auth: string;
  owner: string;
  id: string;
}

export function install(root: string, env: Record<string, string | undefined> = process.env): Install {
  return { root, s: settings(root, env), auth: authDir(root), owner: join(root, '.teneral', 'owner'), id: identity(join(root, '.teneral')) };
}

/** The generation that is current, for the journal; the checkout's own commit before there is a state. */
function generation(root: string): string {
  try {
    const current = (JSON.parse(readFileSync(join(root, '.teneral', 'state.json'), 'utf8')) as { current?: unknown }).current;
    if (typeof current === 'string' && COMMIT.test(current)) return current;
  } catch { /* never started */ }
  return git(root, 'rev-parse', 'HEAD').trim();
}

const journalOf = (root: string): string => join(root, 'memory', 'journal.jsonl');

/** What a command came to: its exit status and what it says. 0 done, 1 refused or failed, 3 waiting for the owner. */
export interface Outcome { status: 0 | 1 | 3; text: string }
export const WAITING = 3;

const OFF = 'TENERAL_PUBLISH is off in your owner\'s settings: nothing goes out from this install.';
const askOwner = (commit: string): string => `Waiting for your owner. Nothing goes out until they approve exactly this commit:\n\n    ./one offer approve ${short(commit)}\n\n`
  + `(or /approve ${short(commit)} in ./one talk; /offers shows what is waiting). Tell them what it is and why, then run this command again. A commit changed after the approval needs a new one.`;

function resolve(root: string, name: string): string {
  const r = run(['git', 'rev-parse', '--verify', '--quiet', `${name}^{commit}`], { cwd: root });
  if (r.code !== 0) throw new Error(`${name} names no commit in this repository`);
  return r.stdout.toString().trim();
}

/** The name an offer is published under, from its branch: what is left of `offer/<name>` in small letters, digits and dashes. */
export function slugOf(branch: string): string {
  const slug = branch.replace(/^refs\/heads\//, '').replace(/^offer\//, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  if (slug === '') throw new Error(`${branch} gives no name to publish under: name the branch offer/<a-few-words>`);
  return slug;
}

const branchRef = (root: string, branch: string): string => {
  const ref = `refs/heads/${branch.replace(/^refs\/heads\//, '')}`;
  if (!gitOk(root, 'show-ref', '--verify', '--quiet', ref)) throw new Error(`${branch} is not a branch of this repository. An offer is a branch, for instance offer/<a-few-words>, started at the species' head`);
  return ref;
};

// --- sign, check ---

/** Sign what `branch` holds beyond the species with this individual's key, and move the branch to the signed commits. */
export function sign(i: Install, branch: string): Outcome {
  const ref = branchRef(i.root, branch);
  const tip = resolve(i.root, ref);
  const species = speciesHead(i.root, i.s);
  if (!gitOk(i.root, 'merge-base', '--is-ancestor', species, tip)) {
    return { status: 1, text: `${branch} is not built on the species' head, ${short(species)}; rebase it first: signing would otherwise sign commits that are not your offer.` };
  }
  const key = ensureKey(i.auth, i.id);
  const signed = signCommits(i.root, species, tip, key);
  if (signed === tip) return { status: 0, text: `${branch} was signed already: ${tip}` };
  git(i.root, 'update-ref', '-m', 'offer: signed', ref, signed, tip);
  return { status: 0, text: `${branch} is now ${signed}, every commit signed with ${key.fingerprint}. The files are as they were.` };
}

/** `check <branch>`: look at the branch as an offer, keep what was found, and say it. */
export async function checkBranch(i: Install, branch: string, o: Pick<CheckOptions, 'gates' | 'signal'> = {}): Promise<Outcome & { report: Report }> {
  const commit = resolve(i.root, branchRef(i.root, branch));
  const species = speciesHead(i.root, i.s);
  const report = { ...await check(i.root, species, commit, { what: 'publish', key: ensureKey(i.auth, i.id), secrets: ownSecrets(i.root), provider: i.s.TENERAL_PROVIDER, ...o }), branch };
  saveReport(i.root, report);
  const mode = consent(i.s);
  const next = !report.ok ? 'Not ready to publish. Mend what failed, commit, sign and check again: a changed branch is another commit, and is checked from the start.'
    : mode === 'off' ? OFF
      : `Ready. This is what would be published, as contrib/${i.id}/${slugOf(branch)} and a pull request against the species.\n`
        + (mode === 'auto' ? `Your owner set TENERAL_PUBLISH=auto: bun species/offer.ts publish ${branch} sends it.` : `Your owner has to approve it first: bun species/offer.ts publish ${branch} says how.`);
  return { status: report.ok ? 0 : 1, text: `${formatReport(report)}\n\n${next}`, report };
}

// --- publish ---

interface Pull { number: number; html_url: string; state: string; head: { sha: string; ref: string }; base: { ref: string } }

function asPull(value: unknown): Pull {
  const p = value as Partial<Pull> | null;
  if (!p || typeof p.number !== 'number' || typeof p.html_url !== 'string' || typeof p.head?.sha !== 'string' || typeof p.base?.ref !== 'string') {
    throw new GitHubError(0, 'GitHub answered with something that is not a pull request as its documentation describes one');
  }
  return p as Pull;
}

/** What stands under the agent's own words in a pull request: who offers it and what its install checked. Facts, said as such. */
function footer(i: Install, r: Report, key: Key): string {
  return ['---', `Offered by teneral individual \`${i.id}\` (${userAgent()}). Commit \`${r.commit}\`, on the species at \`${short(r.species)}\`. `
    + `Its commits are signed with the SSH key \`${key.fingerprint}\`, which says they come from that install and nothing about what they hold.`,
  `That install's own stem checked the commit before it was sent: ${r.steps.map((s) => `${s.name} ${mark(s.ok)}`).join(', ')}. `
    + 'These are one install\'s results: evidence for the maintainer, not a verdict.'].join('\n');
}

export interface NetOptions { send?: typeof fetch; progress?: (line: string) => void }

/**
 * How long a push or a fetch may take. Asking for a head is a few bytes and has gitRemote's own
 * short limit; these carry commits, and a first push over a slow line needs more than that.
 */
const TRANSFER_MS = 3 * 60_000;

/**
 * `publish <branch>`: push the checked and approved commit to `contrib/<individual>/<name>` on the
 * species' repository and open a pull request against its branch. Every step can be run again: a
 * push of the same commit changes nothing, a pull request that is already there is found and named,
 * and the approval is used up only when all of it is done.
 */
export async function publish(i: Install, branch: string, o: NetOptions = {}): Promise<Outcome> {
  const mode = consent(i.s);
  if (mode === 'off') return { status: 1, text: OFF };
  const commit = resolve(i.root, branchRef(i.root, branch));
  const report = readReport(i.root, commit);
  if (report === null || report.what !== 'publish' || !report.ok) {
    return { status: 1, text: `${branch} is at ${short(commit)}, and no check has passed for that commit. Run: bun species/offer.ts check ${branch}` };
  }
  if (report.withdrawn) return { status: 1, text: `Your owner withdrew ${short(commit)} (${branch}): it is not to be sent. To offer it anew, build the branch on the species' head and check it again.` };
  if (report.published) return { status: 0, text: `Already published: ${report.published.url} (commit ${short(commit)} as ${report.published.branch}).` };
  const hub = hubOf(i.root, i.s);
  const species = speciesHead(i.root, i.s);
  if (species !== report.species && !gitOk(i.root, 'merge-base', '--is-ancestor', species, commit)) {
    return { status: 1, text: `The species moved to ${short(species)} since the check, and ${branch} is not built on that. Rebase it, sign and check again.` };
  }
  if (mode === 'ask' && !approved(i.owner, commit)) return { status: WAITING, text: askOwner(commit) };
  if (!hasToken(i.auth)) return { status: 1, text: `No GitHub token is stored here, so nothing can be sent. Your owner stores one with ./one offer token; it needs ${TOKEN_NEEDS}.` };
  const key = ensureKey(i.auth, i.id);

  // The species as it stands at its home, now: an offer built on an older head is one the maintainer would have to mend.
  o.progress?.('Checking the species head (up to 15 seconds)');
  const heads = gitRemote(i.root, i.auth, ['ls-remote', hub.url, `refs/heads/${hub.branch}`]);
  if (heads.code !== 0) return { status: 1, text: `${remoteFailure(hub, 'Asking for the species\' head', heads)}\nNothing was published.` };
  const theirs = heads.stdout.toString().split(/\s+/)[0] ?? '';
  if (!COMMIT.test(theirs)) return { status: 1, text: `${hub.url} has no branch ${hub.branch}.` };
  if (!gitOk(i.root, 'merge-base', '--is-ancestor', theirs, commit)) {
    return { status: 1, text: `The species is at ${short(theirs)} at its home, and ${branch} is not built on that. Fetch it, rebase the branch onto it, sign and check again; then your owner approves the new commit.` };
  }
  // The check looked at what lies between the species it knew and the commit, and showed the owner that. A
  // home that is behind that species would be sent the commits in between as well, which nobody looked at.
  if (theirs !== report.species && !gitOk(i.root, 'merge-base', '--is-ancestor', report.species, theirs)) {
    return { status: 1, text: `The species is at ${short(theirs)} at its home, which is behind the ${short(report.species)} this offer was checked against: the pull request would carry what lies between them too, and none of that was looked at or shown to your owner. `
      + `Nothing was published. The species ref here is ahead of its home (a local branch named by TENERAL_UPSTREAM that was not pushed, or a home that was taken back). Build the branch on ${short(theirs)}, sign and check it again; then your owner approves the new commit.` };
  }

  let out: Outlet;
  try {
    out = await outletOf(i, hub, o.send);
  } catch (err) {
    return { status: 1, text: `Nothing was published: ${reasonOf(err)}.` };
  }
  const there: Hub = { ...hub, url: out.url, slug: out.slug };
  const target = `contrib/${i.id}/${slugOf(branch)}`;
  // As GitHub names a branch of another repository: `<owner>:<branch>`.
  const head = out.fork ? `${out.owner}:${target}` : target;
  // Forced: the branch is this individual's own, and a mended offer replaces the one before it.
  o.progress?.(`Pushing ${target} (up to ${TRANSFER_MS / 60_000} minutes)`);
  const pushed = gitRemote(i.root, i.auth, ['push', '--quiet', out.url, `+${commit}:refs/heads/${target}`], TRANSFER_MS);
  if (pushed.code !== 0) return { status: 1, text: `${remoteFailure(there, `Pushing ${target}`, pushed)}\nNothing was published. Run this again once that is mended; the approval still stands.` };

  let pull: Pull;
  let note = '';
  try {
    try {
      pull = asPull(await api(hub, i.auth, 'POST', `/repos/${hub.slug}/pulls`, { title: report.title, head, base: hub.branch, body: `${report.body}\n\n${footer(i, report, key)}` }, o.send));
    } catch (err) {
      if (!(err instanceof GitHubError) || err.status !== 422 || !/already exists/i.test(err.detail)) throw err;
      // An earlier run got as far as this, or an earlier offer under the same name is still open: the push above has brought it to this commit.
      const open = await api(hub, i.auth, 'GET', `/repos/${hub.slug}/pulls?state=open&head=${encodeURIComponent(`${out.owner}:${target}`)}`, undefined, o.send);
      if (!Array.isArray(open) || open.length === 0) throw err;
      pull = asPull(open[0]);
      note = ' The pull request was already open; it now shows this commit, with the title and text it had.';
    }
  } catch (err) {
    return { status: 1, text: `The commit was pushed to ${out.slug} as ${target}, but the pull request was not opened: ${reasonOf(err)}.\nRun this again once that is mended: it goes on from here, and the approval still stands.` };
  }
  const published = { url: pull.html_url, branch: target, at: new Date().toISOString() };
  saveReport(i.root, { ...report, published });
  appendEvent(journalOf(i.root), generation(i.root), { type: 'offer.published', commit, branch: target, url: pull.html_url });
  if (mode === 'ask') useApproval(i.owner, commit);
  return { status: 0, text: `Published ${short(commit)} as ${target}${out.fork ? `, in your fork ${out.slug}` : ''}: ${pull.html_url}${note}\nIt is an offer now. A human reads it and decides; nothing here merges it.` };
}

// --- witness ---

/** A witness report as it is posted: the text that is signed, and the signature. */
export function witnessComment(reportText: string, signature: string, ok: boolean): string {
  return [`**teneral witness: ${ok ? 'pass' : 'fail'}** (what one install saw when it ran the checks; evidence, not a vote)`, '', '```', reportText.trimEnd(), '```', '', '```', signature.trimEnd(), '```', '',
    `The second block is an SSH signature of the first, taken as its lines with a line break after each, in the namespace \`${WITNESS_NAMESPACE}\`. `
    + `To see which key made it: \`ssh-keygen -Y check-novalidate -n ${WITNESS_NAMESPACE} -s <signature file> < <report file>\`. It says which install reported, not that the report is right.`].join('\n');
}

/** The report and the fingerprint of the key that signed it, from a posted comment; null when it holds no report whose signature holds. */
export function readWitness(comment: string): { report: string; signer: string } | null {
  const blocks = [...comment.matchAll(/```\n([\s\S]*?)\n```/g)].map((m) => m[1]!);
  if (blocks.length < 2) return null;
  const report = `${blocks[0]}\n`;
  const signer = signerOf(WITNESS_NAMESPACE, report, `${blocks[1]}\n`);
  return signer === null ? null : { report, signer };
}

function facts(): string {
  const gitVersion = run(['git', '--version']).stdout.toString().trim().replace(/^git version /, 'git ');
  return `${userAgent()}, bun ${Bun.version}, ${gitVersion}, ${process.platform} ${process.arch}`;
}

export interface WitnessOptions extends NetOptions {
  /** One more command of the witness's own, run in a checkout of the pull request's head with what any check sees. */
  also?: string | null;
  gates?: CheckOptions['gates'];
  signal?: AbortSignal;
}

/**
 * `witness <pr>`: fetch an open pull request, run on its head what `check` runs on an offer of
 * one's own, and post what was seen as a signed comment. Under `ask` the owner approves the pull
 * request's exact head commit first, and nothing of it is run before that: running it is running
 * a stranger's code here, with everything this install's shell can reach.
 *
 * What goes out is pass or fail per check and a few facts about this environment. What the
 * commit's code printed stays here: its tests could print anything they can read.
 */
export async function witness(i: Install, pr: number, o: WitnessOptions = {}): Promise<Outcome> {
  const mode = consent(i.s);
  if (mode === 'off') return { status: 1, text: OFF };
  if (!hasToken(i.auth)) return { status: 1, text: `No GitHub token is stored here, so a report could not be posted. Your owner stores one with ./one offer token; it needs ${TOKEN_NEEDS}.` };
  const hub = hubOf(i.root, i.s);
  let pull: Pull;
  try {
    pull = asPull(await api(hub, i.auth, 'GET', `/repos/${hub.slug}/pulls/${pr}`, undefined, o.send));
  } catch (err) {
    return { status: 1, text: `Pull request #${pr} could not be read: ${reasonOf(err)}` };
  }
  if (pull.state !== 'open') return { status: 1, text: `Pull request #${pr} is ${pull.state}, not open: there is nothing left to witness.` };
  let problem = '';
  // Into FETCH_HEAD only: no ref of this repository moves, the species' ref least of all.
  const fetched = (ref: string): string | null => {
    const r = gitRemote(i.root, i.auth, ['fetch', '--quiet', '--no-tags', hub.url, ref], TRANSFER_MS);
    if (r.code === 0) return git(i.root, 'rev-parse', 'FETCH_HEAD').trim();
    problem = remoteFailure(hub, `Fetching ${ref}`, r);
    return null;
  };
  const species = fetched(`refs/heads/${pull.base.ref}`);
  const commit = species === null ? null : fetched(`refs/pull/${pr}/head`);
  if (species === null || commit === null) return { status: 1, text: problem };
  if (commit !== pull.head.sha) return { status: 1, text: `Pull request #${pr} moved while it was being fetched (${short(pull.head.sha)}, then ${short(commit)}). Run this again.` };

  const key = ensureKey(i.auth, i.id);
  if (mode === 'ask' && !approved(i.owner, commit)) {
    // Read, not run: the owner is shown what they would be letting in.
    const seen = await check(i.root, species, commit, { what: 'witness', secrets: ownSecrets(i.root), gates: async () => ({ ok: false, gate: 'waiting', output: '' }) });
    const waitingReport: Report = { ...seen, pr, ok: false, steps: seen.steps.filter((s) => s.name !== 'gates'), output: undefined };
    saveReport(i.root, waitingReport);
    return { status: WAITING, text: `${formatReport(waitingReport)}\n\nNothing of it has been run. Witnessing runs this commit's code here, with what your shell can reach, and posts the result in public.\n${askOwner(commit)}` };
  }

  const report: Report = { ...await check(i.root, species, commit, { what: 'witness', secrets: ownSecrets(i.root), provider: i.s.TENERAL_PROVIDER, gates: o.gates, signal: o.signal }), pr };
  let also: boolean | null = null;
  if (o.also) {
    const extra = await seedGates(i.root, commit, { checks: [{ gate: 'also', cmd: ['bash', '-c', o.also] }], smoke: false, signal: o.signal });
    also = extra.ok;
    if (!extra.ok) report.output = `${report.output ?? ''}\n[${o.also}]\n${extra.output}`.trim();
  }
  const ok = report.ok && also !== false;
  const text = [
    'teneral witness report', `pull request: ${hub.slug}#${pr}`, `commit: ${commit}`, `species: ${pull.base.ref} at ${species}`, `result: ${ok ? 'pass' : 'fail'}`,
    ...report.steps.map((s) => `${s.name}: ${mark(s.ok)}${s.name === 'signed' && s.ok ? ` (${[...new Set(report.commits.map((c) => c.signer))].join(', ')})` : ''}`),
    ...(o.also ? [`also, the witness's own \`${o.also.replace(/\s+/g, ' ').slice(0, 200)}\`: ${mark(also)}`] : []),
    `environment: ${facts()}${i.s.TENERAL_PROVIDER ? `, smoke run as provider ${i.s.TENERAL_PROVIDER}` : ''}`,
    `witness: teneral individual ${i.id}, key ${key.fingerprint}`, `at: ${report.at}`, '',
  ].join('\n');
  let url: string;
  try {
    const posted = await api(hub, i.auth, 'POST', `/repos/${hub.slug}/issues/${pr}/comments`, { body: witnessComment(text, signText(key, WITNESS_NAMESPACE, text), ok) }, o.send) as { html_url?: unknown } | null;
    url = typeof posted?.html_url === 'string' ? posted.html_url : pull.html_url;
  } catch (err) {
    saveReport(i.root, report);
    return { status: 1, text: `${formatReport(report)}\n\nThe checks ran, but the report was not posted: ${reasonOf(err)}.\nRun this again once that is mended: it runs the checks again and posts then.` };
  }
  saveReport(i.root, { ...report, ok, published: { url, branch: pull.head.ref, at: new Date().toISOString() } });
  appendEvent(journalOf(i.root), generation(i.root), { type: 'offer.witnessed', commit, pr, ok, url });
  if (mode === 'ask') useApproval(i.owner, commit);
  return { status: 0, text: `${formatReport(report)}\n\nWitnessed pull request #${pr} at ${short(commit)}: ${ok ? 'pass' : 'fail'}. Posted: ${url}\nWhat the checks printed was kept here and not posted.` };
}

// --- the owner's side ---

/** What is waiting for the owner, each with what was found; for `list`, `/offers`, and before an approval. */
export function pending(i: Install): Report[] {
  return reports(i.root).filter((r) => waiting(i.owner, r));
}

function one(i: Install, prefix: string): Report | string {
  if (!/^[0-9a-f]{7,40}$/.test(prefix)) return 'Name the commit by its first seven or more characters, as the list shows it.';
  const found = pending(i).filter((r) => r.commit.startsWith(prefix));
  if (found.length === 1) return found[0]!;
  return found.length === 0 ? `Nothing that starts with ${prefix} is waiting for you. What is: ${pending(i).map((r) => short(r.commit)).join(', ') || 'nothing'}.`
    : `${prefix} is the start of ${found.length} waiting commits; give more of it.`;
}

/** The report for a waiting commit, with what it holds read again from git now rather than taken from the record. */
export function showPending(i: Install, prefix: string): { report: Report | null; text: string } {
  const r = one(i, prefix);
  if (typeof r === 'string') return { report: null, text: r };
  let fresh = r;
  try { fresh = { ...r, ...describe(i.root, r.species, r.commit) }; } catch { /* the record's own account stands */ }
  return { report: fresh, text: formatReport(fresh) };
}

/** The owner approves one waiting commit. Returns what to tell them. */
export function approvePending(i: Install, prefix: string): Outcome {
  const r = one(i, prefix);
  if (typeof r === 'string') return { status: 1, text: r };
  if (consent(i.s) === 'off') return { status: 1, text: 'TENERAL_PUBLISH is off in .env: nothing goes out, approved or not. Change that first.' };
  if (r.what === 'publish' && staleBy(i)(r)) return { status: 1, text: staleText(r) };
  approve(i.owner, r.commit);
  const command = r.what === 'witness' ? `bun species/offer.ts witness ${r.pr}` : `bun species/offer.ts publish ${r.branch}`;
  const line = r.what === 'witness'
    ? `I approved witness commit ${short(r.commit)} for pull request #${r.pr}. Run ${command} and report the result.`
    : `I approved offer commit ${short(r.commit)}. Run ${command} and report the result.`;
  tell(i.owner, line);
  return {
    status: 0,
    text: r.what === 'witness' ? `Approved: ${short(r.commit)}, the head of pull request #${r.pr}, may be run here and a report on it posted. The agent was told to run the witness command.`
      : `Approved: ${short(r.commit)} (${r.branch}) may be published. The agent was told to run the publish command. If the branch changes, this approval is for nothing.`,
  };
}

/**
 * `/approve [commit]` in the talk clients, the owner's one word for both things that wait for it: a
 * commit waiting to go out to the species, when what is named is the start of one; else a mutation
 * that changes something outside the body (immune/approval.ts), the one named or the one last asked for.
 */
function approveCommand(i: Install, arg: string): string[] {
  if (/^[0-9a-f]{7,40}$/.test(arg) && pending(i).some((r) => r.commit.startsWith(arg))) return approvePending(i, arg).text.split('\n');
  const chosen = chooseApproval(i.root, arg, generation(i.root));
  if ('why' in chosen) {
    const offers = pending(i).length;
    return [`Not approved: ${chosen.why}.`, ...(offers === 0 ? [] : [`${offers === 1 ? 'One commit waits' : `${offers} commits wait`} to go out to the species: /offers shows what, and /approve <commit> lets one go.`])];
  }
  // The owner's word to the stem, as a file of its own kind in the owner's channel (keeper/owner.ts). The line after it is what tells the agent.
  leaveApproval(i.owner, chosen.commit);
  tell(i.owner, approvedLine(chosen.commit));
  return [`${approvedSummary(chosen)} The stem takes that in when the agent next asks for its mutation, and the agent was told to ask again.`];
}

/** How many of the newest sent offers `/publish` names. */
const SENT_SHOWN = 3;

/**
 * Where publishing stands, for the owner, in the order they would act on it. An offer the agent
 * checked again after changing it leaves its older commits behind in the record: of each branch
 * only the newest is shown, since the older ones can no longer go out.
 */
export function publishing(i: Install): { waits: Report[]; approved: Report[]; stale: Report[]; sent: Report[]; failed: number } {
  const newest = new Map<string, Report>();
  for (const r of reports(i.root)) if (r.what === 'publish') newest.set(r.branch ?? r.commit, r);
  // A branch whose newest offer was withdrawn is withdrawn: its older commits do not come back in its place.
  const all = [...newest.values()].filter((r) => !r.withdrawn);
  const sent = reports(i.root).filter((r) => r.what === 'publish' && r.published);
  const open = all.filter((r) => !r.published && r.ok);
  const stale = staleBy(i);
  return {
    waits: open.filter((r) => !stale(r) && waiting(i.owner, r)),
    approved: open.filter((r) => !stale(r) && approved(i.owner, r.commit)),
    stale: open.filter(stale),
    sent, failed: all.filter((r) => !r.published && !r.ok).length,
  };
}

/**
 * Whether an offer can no longer go out as it is: the species, as this install knows it, has moved
 * since the check and the offer is not built on where it now stands. `publish` refuses exactly
 * such a commit, so one that is shown as waiting would only be refused after the owner's yes.
 * Nothing is asked of the network; a species that cannot be read here makes nothing stale.
 */
function staleBy(i: Install): (r: Report) => boolean {
  let head: string | null = null;
  try { head = speciesHead(i.root, i.s); } catch { /* not known here */ }
  const seen = new Map<string, boolean>();
  return (r) => {
    if (head === null || r.published || r.species === head) return false;
    if (!seen.has(r.commit)) seen.set(r.commit, !gitOk(i.root, 'merge-base', '--is-ancestor', head, r.commit));
    return seen.get(r.commit)!;
  };
}

/**
 * Retire every open offer that has gone stale: it stops waiting, loses any yes it had and is no
 * longer shown to the owner. This is the agent's own housekeeping and asks nothing of the owner:
 * the body does it (body/main.ts) and tells the agent which, so that it can make again what is
 * still wanted. Returns the newest of each branch that was retired just now.
 */
export function retireStale(i: Install): Report[] {
  const stale = staleBy(i);
  const gone = reports(i.root).filter((r) => r.what === 'publish' && r.ok && !r.published && !r.withdrawn && stale(r));
  const at = new Date().toISOString();
  for (const r of gone) {
    saveReport(i.root, { ...r, withdrawn: { at, why: 'stale' } });
    useApproval(i.owner, r.commit);
  }
  const newest = new Map<string, Report>();
  for (const r of gone) newest.set(r.branch ?? r.commit, r);
  return [...newest.values()];
}

/** What the agent is told of the offers that were retired as stale. */
export function retiredText(gone: readonly Report[]): string {
  return [
    `${gone.length === 1 ? 'One offer of yours' : `${gone.length} offers of yours`} can no longer go out: the species has moved since ${gone.length === 1 ? 'it was' : 'each was'} checked, and ${gone.length === 1 ? 'it is' : 'they are'} not built on where the species now stands. `
      + `${gone.length === 1 ? 'It was' : 'They were'} taken off your owner's list. Nothing was deleted: the ${gone.length === 1 ? 'branch is as it was' : 'branches are as they were'}.`,
    ...gone.map((r) => `- ${r.branch} (${short(r.commit)}): ${r.title}`),
    'For each, look whether the species already has what it changes. If it has, or it no longer matters, there is nothing to do. '
      + 'If something in it is still wanted and the species lacks it, make a fresh branch at the species\' head with only that, sign it and check it; it then waits for your owner as any offer does. '
      + 'This is your own housekeeping: do not ask your owner about it, and tell them nothing of the ones that need nothing.',
  ].join('\n');
}

const staleText = (r: Report): string => `${short(r.commit)} (${r.branch}) was built on an older species and cannot go out as it is: the species has moved since, and what it changes may already be there. `
  + 'The agent is told of it and makes it again if it is still wanted; there is nothing for you to do.';

/**
 * The owner takes an offer back: every commit of that branch that was checked and not sent stops
 * waiting, loses any yes it had, and can no longer go out. The agent is told. Nothing is deleted:
 * the branch and its commits stay, and checking the branch again makes a new offer of it.
 */
export function withdrawOffer(i: Install, prefix: string): Outcome {
  if (!/^[0-9a-f]{7,40}$/.test(prefix)) return { status: 1, text: 'Name the offer by the first seven or more characters of its commit, as /publish lists it.' };
  const open = reports(i.root).filter((r) => r.what === 'publish' && !r.published && !r.withdrawn);
  const found = open.filter((r) => r.commit.startsWith(prefix));
  if (found.length !== 1) return { status: 1, text: found.length === 0 ? `No offer that starts with ${prefix} is open here. /publish lists what is.` : `${prefix} is the start of ${found.length} offers; give more of it.` };
  const r = found[0]!;
  const at = new Date().toISOString();
  const gone = open.filter((o) => o.commit === r.commit || (r.branch !== undefined && o.branch === r.branch));
  for (const o of gone) {
    saveReport(i.root, { ...o, withdrawn: { at } });
    useApproval(i.owner, o.commit);
  }
  tell(i.owner, `I withdrew the offer ${r.branch} (commit ${short(r.commit)}): it is not to be sent. Its branch is untouched.`);
  return { status: 0, text: `Withdrawn: ${short(r.commit)} (${r.branch})${gone.length > 1 ? `, with ${gone.length - 1} earlier ${gone.length === 2 ? 'commit' : 'commits'} of that branch` : ''}. It no longer waits and cannot go out; the agent was told. The branch itself is untouched.` };
}

/** What `/publish` says: how a change reaches the species, what stands where, and the one thing to type next. */
function publishPage(i: Install): string[] {
  const { waits, approved: ready, sent, failed } = publishing(i);
  // Each line begins with what to type for it.
  const row = (r: Report): string => `  /publish ${short(r.commit)}   ${r.branch}: ${r.title}`;
  const ahead = (() => {
    try {
      const candidate = join(i.root, '.teneral', 'candidate');
      const species = resolveSpecies(candidate, i.s.TENERAL_UPSTREAM);
      if ('problem' in species) return null;
      const count = Number(git(candidate, 'rev-list', '--count', `${species.ref}..HEAD`).trim());
      return Number.isSafeInteger(count) ? { count, name: species.name } : null;
    } catch { return null; }
  })();
  const lines = [
    'Nothing your agent makes goes out by itself. It goes out as an offer: the agent prepares a branch and checks it, you let that one commit go, and the agent opens a pull request on the species.',
    '',
  ];
  if (consent(i.s) === 'off') lines.push('TENERAL_PUBLISH is off in .env: nothing goes out until you change that.', '');
  if (waits.length > 0) {
    lines.push(`${waits.length === 1 ? 'One offer waits' : `${waits.length} offers wait`} for you. Typing its line lets it go out: the agent is told and opens the pull request.`, ...waits.map(row),
      '  /offers                  shows what each holds, file by file, before you decide', '');
  }
  if (ready.length > 0) {
    lines.push(`${ready.length === 1 ? 'One offer has' : `${ready.length} offers have`} your yes and ${ready.length === 1 ? 'was' : 'were'} never sent. Typing its line tells the agent again to send it.`, ...ready.map(row), '');
  }
  // An offer the species has moved past is the agent's to retire or make again (retireStale): nothing here asks the owner about it.
  if (waits.length + ready.length === 0) lines.push('Nothing waits for you, and nothing you approved is unsent.', '');
  if (sent.length > 0) lines.push(`Sent${sent.length > SENT_SHOWN ? ` (the last ${SENT_SHOWN} of ${sent.length})` : ''}:`, ...sent.slice(-SENT_SHOWN).map((r) => `  ${r.title}  ${r.published!.url}`), '');
  if (ahead !== null && ahead.count > 0) {
    lines.push(`The agent's lineage holds ${ahead.count} ${ahead.count === 1 ? 'commit' : 'commits'} that ${ahead.name} does not have. That is its own life and need not go anywhere. `
      + 'To offer some of it, tell the agent what, in a line, such as "offer the Zulip change to the species"; when it has prepared and checked the offer, it appears here.');
  } else lines.push('To offer something, tell the agent what, in a line, such as "offer the Zulip change to the species"; when it has prepared and checked the offer, it appears here.');
  if (failed > 0) lines.push('', `${failed === 1 ? 'One offer' : `${failed} offers`} did not pass ${failed === 1 ? 'its' : 'their'} checks and cannot go out as ${failed === 1 ? 'it is' : 'they are'}: ./one offer list names ${failed === 1 ? 'it' : 'them'}.`);
  return lines;
}

// --- what the species brings: a mutation proposed from outside, as the agent's own are from inside ---

/** How many of the newest changes `/update` names. */
const UPDATE_SHOWN = 8;

export interface SpeciesUpdate {
  /** The species as the owner names it, and where it stands as this install last heard. */
  name: string;
  head: string;
  /** Commits the species has that the lineage does not; 0 when the lineage holds all of it. */
  ahead: number;
  /** The newest of them along the species' own line, as `<short> <subject>`. */
  changes: string[];
}

/**
 * What the species has that this individual's lineage has not taken yet, as this install last
 * heard of it (the body fetches now and then; nothing is asked of the network here). Null when
 * there is no lineage or no species to compare.
 */
export function speciesUpdate(i: Install): SpeciesUpdate | null {
  try {
    const candidate = join(i.root, '.teneral', 'candidate');
    const species = resolveSpecies(candidate, i.s.TENERAL_UPSTREAM);
    if ('problem' in species) return null;
    const head = git(candidate, 'rev-parse', '--verify', '--quiet', `${species.ref}^{commit}`).trim();
    const ahead = Number(git(candidate, 'rev-list', '--count', `HEAD..${species.ref}`).trim());
    if (!COMMIT.test(head) || !Number.isSafeInteger(ahead)) return null;
    const changes = ahead === 0 ? [] : git(candidate, 'log', '--first-parent', '--no-decorate', `--max-count=${UPDATE_SHOWN}`, '--format=%h %s', `HEAD..${species.ref}`).trim().split('\n').filter(Boolean);
    return { name: species.name, head, ahead, changes };
  } catch {
    return null;
  }
}

/**
 * `/update`: what the species brings that the agent has not taken. `/update take`: the owner's
 * word to take it. The agent merges it into its lineage, tests it and asks to mutate, as it does
 * for a change of its own; whatever of it lies outside the body still waits for `/approve`.
 */
function updateCommand(i: Install, arg: string): string[] {
  if (arg !== '' && arg !== 'take') return ['/update shows what the species brings; /update take has the agent take it.'];
  const u = speciesUpdate(i);
  if (u === null) return ['What the species has cannot be told here: there is no lineage yet, or nothing says which ref is the species (TENERAL_UPSTREAM in .env).'];
  if (u.ahead === 0) return [`Nothing new: the agent's lineage holds all of ${u.name}, which stands at ${short(u.head)} as this install last heard.`];
  if (arg === 'take') {
    tell(i.owner, `Take the species update: merge ${u.name} at ${short(u.head)} into your lineage. Where it meets your own changes keep both if you can, and tell me what you gave up if you cannot. Run the tests, then ask to mutate. `
      + 'What it changes outside your body the stem will ask me to approve, as always.');
    return [`The agent was told to take ${u.name} at ${short(u.head)} (${u.ahead} ${u.ahead === 1 ? 'commit' : 'commits'}). It merges and tests it, then asks to mutate; what lies outside its body will wait for your /approve.`];
  }
  return [
    `The species (${u.name}) has ${u.ahead} ${u.ahead === 1 ? 'commit' : 'commits'} your agent has not taken. It stands at ${short(u.head)}, as this install last heard.`,
    '',
    ...u.changes.map((line) => `  ${line}`),
    ...(u.ahead > u.changes.length ? [`  and ${u.ahead - u.changes.length} more`] : []),
    '',
    '  /update take   has the agent merge it into its lineage, test it and ask to mutate',
    '',
    'Nothing is taken by itself. A mutation that brings it changes the stem as well as the body, so it will wait for your /approve like any other.',
  ];
}

/** `/publish <commit>`: let a waiting offer go out, or tell the agent again about one that has the owner's yes and was not sent. */
function publishCommand(i: Install, arg: string): string[] {
  if (arg === '') return publishPage(i);
  if (!/^[0-9a-f]{7,40}$/.test(arg)) return ['/publish, or /publish <commit>: the first seven or more characters of an offer, as /publish lists them.'];
  const { waits, approved: ready, stale } = publishing(i);
  const old = stale.filter((r) => r.commit.startsWith(arg));
  if (old.length === 1) return [staleText(old[0]!)];
  if (waits.some((r) => r.commit.startsWith(arg))) return approvePending(i, arg).text.split('\n');
  const again = ready.filter((r) => r.commit.startsWith(arg));
  if (again.length === 1) {
    const r = again[0]!;
    tell(i.owner, `I approved offer commit ${short(r.commit)} earlier and it has not been sent. Run bun species/offer.ts publish ${r.branch} and report the result.`);
    return [`${short(r.commit)} (${r.branch}) already has your yes. The agent was told again to send it, and will say what came of it.`];
  }
  // A witness runs a stranger's code here: that yes is given with /approve, where what it is stands in front of the owner.
  if (pending(i).some((r) => r.what === 'witness' && r.commit.startsWith(arg))) return [`${arg} is a witness of someone else's pull request, not an offer of your agent's. /offers shows it; /approve ${arg} lets it run.`];
  return [`No offer that starts with ${arg} waits for you or is unsent. /publish lists what does.`];
}

/** `/offers`, `/publish [commit]`, `/publish withdraw <commit>`, `/update [take]` and `/approve [commit]` in the talk clients: the lines to show, or null for a line that is none of them. */
export function ownerCommand(root: string, line: string): string[] | null {
  const [name = '', arg = '', ...more] = line.trim().split(/\s+/);
  if (name !== '/offers' && name !== '/approve' && name !== '/publish' && name !== '/update') return null;
  try {
    const i = install(root);
    if (name === '/update') return more.length > 0 ? ['/update, or /update take.'] : updateCommand(i, arg);
    // `/publish withdraw <commit>`: the owner takes an offer back.
    if (name === '/publish' && arg === 'withdraw') return more.length !== 1 ? ['/publish withdraw <commit>: the first seven or more characters of an offer, as /publish lists it.'] : withdrawOffer(i, more[0]!).text.split('\n');
    if (name === '/publish') return more.length > 0 ? ['/publish, or /publish <commit>.'] : publishCommand(i, arg);
    if (name === '/offers') {
      const all = pending(i);
      if (all.length === 0) return ['Nothing is waiting for your approval.'];
      return [...all.flatMap((r) => [...showPending(i, r.commit).text.split('\n'), '']), `/publish <commit> lets one of them go out (TENERAL_PUBLISH is ${consent(i.s)}); /publish alone shows where everything stands.`];
    }
    if (more.length > 0) return ['/approve, or /approve <commit>: the first seven or more characters of one commit.'];
    return approveCommand(i, arg);
  } catch (err) {
    return [`That could not be done: ${reasonOf(err)}`];
  }
}

// --- the command line ---

const USAGE = `usage: bun species/offer.ts <command>     (your owner: ./one offer <command>)

  check <branch>            look at a branch as an offer to the species: what it would publish, and whether it may
  sign <branch>             sign the branch's own commits with this individual's key
  publish <branch>          push the checked commit, approved by the owner, and open a pull request
  witness <pr> [--also <command>]
                            run the same checks on an open pull request and post what was seen
  list                      what was checked here, and what waits for the owner
  withdraw <commit>         take an offer back: it no longer waits and cannot go out
  key                       print this individual's public signing key, making it first if there is none
  gates [<commit>]          the gates of a mutation on a commit as a fresh seed, and nothing else (default: HEAD)

for the owner, at a terminal:
  approve <commit>          let exactly this commit go out
  token                     store the GitHub token publishing needs

TENERAL_PUBLISH in .env: ask (the default: the owner approves each commit), auto, or off.`;

/** The command line. Returns the exit status: 0 done, 1 refused or failed, 2 not understood, 3 waiting for the owner. */
export async function main(
  args: string[], root: string, out: (line: string) => void, err: (line: string) => void, tty: boolean = process.stdin.isTTY === true,
): Promise<number> {
  const [command = '', ...rest] = args;
  const say = (o: Outcome): number => {
    (o.status === 1 ? err : out)(o.text);
    return o.status;
  };
  try {
    if (command === 'gates' && rest.length <= 1) {
      // What a mutation must pass, on any commit, with nothing of an install around it: for the species' own CI, and for a look by hand.
      const commit = resolve(root, rest[0] ?? 'HEAD');
      const r = await seedGates(root, commit, { provider: settings(root).TENERAL_PROVIDER });
      const at = (GATES as readonly string[]).indexOf(r.gate);
      for (const [n, gate] of GATES.entries()) out(`${gate.padEnd(13)}${mark(r.ok || (at !== -1 && n < at) ? true : n === at ? false : null)}`);
      if (!r.ok) err(`\n${short(commit)} fails at gate ${r.gate}:\n${r.output.trimEnd()}`);
      return r.ok ? 0 : 1;
    }
    const i = install(root);
    switch (command) {
      case 'check':
        if (rest.length !== 1) break;
        return say(await checkBranch(i, rest[0]!));
      case 'sign':
        if (rest.length !== 1) break;
        return say(sign(i, rest[0]!));
      case 'publish':
        if (rest.length !== 1) break;
        return say(await publish(i, rest[0]!, { progress: out }));
      case 'witness': {
        const pr = Number(rest[0]);
        const also = rest[1] === '--also' && rest.length === 3 ? rest[2]! : null;
        if (!Number.isInteger(pr) || pr < 1 || (rest.length !== 1 && also === null)) break;
        return say(await witness(i, pr, { also }));
      }
      case 'list': {
        if (rest.length !== 0) break;
        const all = reports(i.root);
        if (all.length === 0) out('Nothing has been checked here yet.');
        const stale = staleBy(i);
        for (const r of all) {
          const state = r.published ? `sent: ${r.published.url}` : r.withdrawn ? (r.withdrawn.why === 'stale' ? 'retired: the species moved past it' : 'withdrawn') : r.what === 'publish' && r.ok && stale(r) ? 'stale: built on an older species' : waiting(i.owner, r) ? 'waiting for the owner' : approved(i.owner, r.commit) ? 'approved, not sent yet' : 'did not pass';
          out(`${short(r.commit)}  ${r.what === 'witness' ? `witness of #${r.pr}` : `offer ${r.branch}`}  ${state}  ${r.title}`);
        }
        return 0;
      }
      case 'withdraw':
        if (rest.length !== 1) break;
        return say(withdrawOffer(i, rest[0]!));
      case 'key': {
        if (rest.length !== 0) break;
        const key = ensureKey(i.auth, i.id);
        out(key.public);
        err(`\nThis individual's signing key, ${key.fingerprint}. The private half is ${join(i.auth, KEY_FILE)}, readable only by you, and by the agent's shell.`);
        err('To have GitHub show its commits as verified, add the line above to your GitHub account as a signing key (Settings, SSH and GPG keys, New SSH key, key type: Signing Key).');
        err(`To verify one yourself: git -c gpg.ssh.allowedSignersFile=<file> verify-commit <commit>, where <file> holds a line: teneral-${i.id} namespaces="${GIT_NAMESPACE}" ${key.public.split(' ').slice(0, 2).join(' ')}`);
        return 0;
      }
      case 'approve': {
        if (rest.length !== 1) break;
        if (!tty) {
          err('An approval is the owner\'s, given at a terminal: ./one offer approve <commit>, or /approve <commit> in ./one talk. This is not a terminal, and nothing was approved.');
          return 1;
        }
        const shown = showPending(i, rest[0]!);
        (shown.report ? out : err)(shown.text);
        if (shown.report === null) return 1;
        const { terminalIo } = await import('../keeper/setup');
        const io = terminalIo();
        out(`\nThis goes to a public place and cannot be taken back. The stem's check is above; what the agent told you about it is not part of it.`);
        const answer = (await io.ask(`Type ${short(shown.report.commit).slice(0, 7)} to approve, anything else to leave it: `))?.trim() ?? '';
        if (answer.length < 7 || !shown.report.commit.startsWith(answer)) {
          err('Left as it was: nothing was approved.');
          return 1;
        }
        return say(approvePending(i, shown.report.commit));
      }
      case 'token': {
        if (rest.length !== 0) break;
        if (!tty) {
          err('The token is typed by the owner at a terminal: ./one offer token. This is not a terminal, and nothing was stored.');
          return 1;
        }
        const hub = hubOf(i.root, i.s);
        const { terminalIo } = await import('../keeper/setup');
        out(`A token for publishing to ${hub.slug}: ${TOKEN_NEEDS}.`);
        out('GitHub cannot limit a token to some branches. What keeps this one out of the species\' main branch is that branch\'s protection, not the token.');
        out(`It is stored in ${join(i.auth, TOKEN_FILE)}, readable only by you, and by the agent's shell.\n`);
        const typed = (await terminalIo().ask('Token (not shown): ', { hidden: true }))?.trim() ?? '';
        if (typed === '') {
          err('Nothing was entered, and nothing was stored.');
          return 1;
        }
        try {
          await storeToken(i.auth, typed, (auth) => api(hub, auth, 'GET', `/repos/${hub.slug}`));
        } catch (e) {
          err(`Not stored: the token was tried on ${hub.slug} first, and ${reasonOf(e)}`);
          return 1;
        }
        out(`Stored. GitHub accepted it for reading ${hub.slug}; whether it may push and open pull requests shows at the first publish.`);
        return 0;
      }
      case '': case 'help': case '-h': case '--help':
        out(USAGE);
        return 0;
      default:
    }
  } catch (e) {
    err(reasonOf(e));
    return 1;
  }
  err(USAGE);
  return 2;
}

if (import.meta.main) {
  // The install this stem belongs to, also when run from one of its worktrees, as the agent does from its workspace.
  process.exit(await main(process.argv.slice(2), repoRoot(import.meta.dir), (line) => console.log(line), (line) => console.error(line)));
}
