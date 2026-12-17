import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KITS_REPOSITORY, runTests, type KitTests } from '../body/kit-tools';
import { ownKitsOf } from '../body/kits';
import { identity } from '../body/envelope';
import { DEFAULT_CHECKS, allowance, dropGateTree, repoRoot, runGates, type Check, type GateResult } from '../immune/gates';
import { DEFAULT_API, GitHubError, ACCOUNT_NEEDS, api, gitRemote, githubRemote, hasToken, remoteFailure, type Hub } from './github';
import { appendEvent } from '../brain/journal';
import { GIT_NAMESPACE, KEY_FILE, WITNESS_NAMESPACE, commitSigner, ensureKey, signCommits, signText, signerOf, type Key } from './offerkey';
import { approve, approved, tell, useApproval } from '../keeper/owner';
import { isProtected } from '../immune/protected';
import { speciesRef as resolveSpecies } from './species';
import { authDir, userAgent } from '../brain/providers';
import { envAt } from '../stem/configuration';
import { gitOk, gitRaw as git, run, short, reasonOf, COMMIT } from '../immune/run';
import { writeWhole } from '../immune/whole';

// Offering a change to the species, and witnessing somebody else's offer.
//
// The species is a git repository; only a human merges into its main branch. An individual that
// built something of general use puts it on a branch of its own that holds nothing else, and then:
//
//   check     the stem looks at the branch as a stranger would: it descends from the species, its
//             commits are signed with this individual's key, its last commit says what and why,
//             nothing in it looks private, and the gates pass on it as on a fresh seed;
//   publish   the commit is pushed to contrib/<individual>/<name> and a pull request is opened;
//   witness   another individual runs the same check on that pull request and posts what it saw.
//   kit       a kit of the individual's own goes to the species' kit repository as a pull request.
//
// Nobody is asked before an offer goes out: a pull request changes nothing until a maintainer
// merges it, and that one reading is the review. The owner has a switch (`TENERAL_PUBLISH=off`:
// nothing goes out) and can take back an offer that was checked and not yet sent. A witness is
// another matter, since it runs a stranger's commit on this install: the owner approves that
// exact commit first (keeper/owner.ts).
//
// None of it reaches the species' main branch, and none of it is a boundary against a body that
// means harm: the agent has a shell where the key, the token and the approvals lie. It keeps an
// honest agent from publishing by mistake what it should not, and gives the human who merges
// something to go by.


// --- settings ---

/** The shelves of the kit catalogue (teneral-kits' .site/build.ts): a kit offered names one as its `family`. */
export const KIT_FAMILIES = ['code', 'work', 'chat', 'acct', 'web'];

/**
 * The owner's settings. They are read from `.env` itself where there is one, at every command: a
 * change needs no restart, and a variable set in the shell the agent runs commands in changes
 * nothing. Without that file (an install run by hand), from the environment.
 */
export function settings(root: string, env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  return envAt(root) ?? env;
}

/**
 * `TENERAL_PUBLISH`: whether anything goes out from this install. `off` is the owner's switch that
 * nothing does. Unset, or anything else: the agent publishes what passed its check, and nobody is asked.
 */
export function goesOut(s: Record<string, string | undefined>): boolean {
  return (s.TENERAL_PUBLISH ?? '').trim().toLowerCase() !== 'off';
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
 * Where this agent's offers are pushed. A stranger has no right to write to the species' repository
 * and needs none: the commit goes to the fork of the agent's own account, and the pull request is
 * opened from there.
 *
 * `TENERAL_FORK` (`owner/name`) names the fork outright. Unset, GitHub is asked who the token
 * belongs to, and the fork is that account's repository of the species' name, when it is a fork of
 * the species. An account that may push to the species itself and has no fork, one the maintainer
 * added to it, pushes there. Anyone else has the fork made with their own token; where GitHub refuses that, the owner is to be asked. `TENERAL_FORK_URL` gives the address git pushes
 * to where it cannot be told from the species' own: a GitHub server of one's own, or a test.
 */
export async function outletOf(i: Install, hub: Hub, send?: typeof fetch, wait: (ms: number) => Promise<unknown> = (ms) => Bun.sleep(ms)): Promise<Outlet> {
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
  // No fork yet: make it, with the account's own token, rather than leave the offer waiting on a click nobody was asked for.
  if (repo === null) {
    try {
      await api(hub, i.auth, 'POST', `/repos/${hub.slug}/forks`, { default_branch_only: true }, send);
      // GitHub makes a fork a little after it says yes.
      for (let n = 0; n < 15; n++) {
        const made = await api(hub, i.auth, 'GET', `/repos/${slug}`, undefined, send).catch(() => null) as { fork?: unknown; parent?: { full_name?: unknown } } | null;
        if (made?.fork === true && made.parent?.full_name === hub.slug) return { url: urlOf(slug), slug, owner: login, fork: true };
        await wait(2000);
      }
    } catch (err) {
      if (!(err instanceof GitHubError)) throw err;
    }
  }
  throw new Error(`${login} has no fork of ${hub.slug} yet, and could not make one. Ask your owner now, in a message, to make it with one click at https://github.com/${hub.slug}/fork, and record the offer as waiting with ownerAsk: nothing tells you when a fork appears. Then run this again`);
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
 * hold, with what was answered when a kit was set up. They are compared and never shown.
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
  // What the owner answered when a kit was set up lies a level down, a file a kit (body/kit-settings.ts).
  try { for (const kit of readdirSync(join(auth, 'kits'))) names.push(join('kits', kit, 'settings.json')); } catch { /* no kit was set up */ }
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
 * mistakes, and the only one before the commits are public: the agent reads the report before it sends.
 */
export function scan(root: string, base: string, tip: string, secrets: readonly Secret[]): { findings: Finding[]; binary: string[] } {
  const findings: Finding[] = [];
  const binary = new Set<string>();
  const layout = new Set(git(root, 'ls-tree', '-z', '--name-only', base).split('\0').filter(Boolean));
  // A directory first adopted into this individual's accepted live generation is not an unknown
  // private layout merely because the species has not merged it yet. This is a narrow receipt of
  // the existing promotion, not permission to publish other new top-level paths.
  try {
    const current = currentOf(root);
    if (current !== null) {
      for (const entry of git(root, 'ls-tree', '-z', '--name-only', current).split('\0').filter(Boolean)) {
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
  /** The changed paths outside the body, which a mutation holds only as the species holds them: the stem, its tests, the project's own files. */
  outside: string[];
  /** Changed files git takes for binary: nothing looked inside them. */
  binary: string[];
  steps: Step[];
  at: string;
  /** The end of what the failing gate printed. Kept here and shown here; never sent anywhere. */
  output?: string;
  published?: { url: string; branch: string; at: string };
  /** The owner took it back, or the species moved past it: it cannot go out and is no longer shown. A new check of the branch makes a new record. */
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
  // This offer's checkouts and no other, this one and the one the gates make (`apart`): a gate run of the stem's on a mutation may have its own beside them at this moment.
  const drop = () => dropGateTree(root, tree);
  mkdirSync(join(root, '.teneral'), { recursive: true });
  drop();
  try {
    git(root, 'worktree', 'add', '--detach', tree, commit);
    return await runGates(tree, commit, commit, o.checks ?? DEFAULT_CHECKS, {
      signal: o.signal, provider: o.provider, apart: 'offered-', ...(o.smoke === undefined ? {} : { smoke: o.smoke }),
      // As long as the owner gave the gates of a mutation on this machine: an offer runs the same checks on the same disk.
      checkComputeMs: allowance(process.env.TENERAL_CHECK_MINUTES, 60_000),
    });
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
// a stranger's code may run here, so nothing in it may move the cursor, clear the screen or turn the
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
  writeWhole(join(offersDir(root), `${r.commit}.json`), `${JSON.stringify(r, null, 2)}\n`);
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

/** Whether a witness is waiting for the owner's word: the one thing here that does. */
const waiting = (owner: string, r: Report): boolean => r.what === 'witness' && !r.published && !r.withdrawn && !approved(owner, r.commit);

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

/** The generation the install's state names as current: null before there is a state, or where it cannot be read. */
function currentOf(root: string): string | null {
  try {
    const current = (JSON.parse(readFileSync(join(root, '.teneral', 'state.json'), 'utf8')) as { current?: unknown }).current;
    return typeof current === 'string' && COMMIT.test(current) ? current : null;
  } catch { return null; }
}

/** The generation that is current, for the journal; the checkout's own commit before there is a state. */
function generation(root: string): string {
  const current = currentOf(root);
  if (current !== null) return current;
  return git(root, 'rev-parse', 'HEAD').trim();
}

const journalOf = (root: string): string => join(root, 'memory', 'journal.jsonl');

/** What a command came to: its exit status and what it says. 0 done, 1 refused or failed, 3 waiting for the owner. */
export interface Outcome { status: 0 | 1 | 3; text: string }
export const WAITING = 3;

const OFF = 'TENERAL_PUBLISH is off in your owner\'s settings: nothing goes out from this install.';
const askOwner = (commit: string): string => `Waiting for your owner. Nothing of it is run until they approve exactly this commit, at a terminal on their machine:\n\n    ./one offer approve ${short(commit)}\n\n`
  + `(/offers in ./one talk shows what is waiting). Tell them whose pull request it is and why you want to witness it, then run this command again. A pull request that moved after the approval needs a new one.`;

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
  const next = !report.ok ? 'Not ready to publish. Mend what failed, commit, sign and check again: a changed branch is another commit, and is checked from the start.'
    : !goesOut(i.s) ? OFF
      : `Ready. This is what would be published, as contrib/${i.id}/${slugOf(branch)} and a pull request against the species.\n`
        + `Nobody is asked first, and what is public cannot be taken back: read the above as a stranger would, then bun species/offer.ts publish ${branch} sends it.`;
  return { status: report.ok ? 0 : 1, text: `${formatReport(report)}\n\n${next}`, report };
}

// --- publish ---

interface Pull { number: number; html_url: string; state: string; head: { sha: string; ref: string; repo?: { full_name: string } }; base: { ref: string; repo?: { full_name: string } } }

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
 * Opens the pull request of `target`, pushed to `out`, against `base` of `hub`. One that is open
 * already is found and given back as it is: an earlier run got as far as this, or an earlier offer
 * under the same name is still open. In either case the caller must check the returned head.
 */
async function openPull(i: Install, hub: Hub, out: Outlet, target: string, base: string, title: string, body: string, send?: typeof fetch, expected?: string): Promise<{ pull: Pull; note: string }> {
  // As GitHub names a branch of another repository: `<owner>:<branch>`.
  const head = out.fork ? `${out.owner}:${target}` : target;
  try {
    return { pull: asPull(await api(hub, i.auth, 'POST', `/repos/${hub.slug}/pulls`, { title, head, base, body }, send)), note: '' };
  } catch (err) {
    if (!(err instanceof GitHubError) || err.status !== 422 || !/already exists/i.test(err.detail)) throw err;
    const open = await api(hub, i.auth, 'GET', `/repos/${hub.slug}/pulls?state=open&head=${encodeURIComponent(`${out.owner}:${target}`)}`, undefined, send);
    if (!Array.isArray(open) || open.length !== 1) throw err;
    // The head filter alone does not establish which base the offer targets.
    let pull = asPull(open[0]);
    if (pull.state !== 'open' || pull.base.ref !== base || pull.head.ref !== target ||
        !Number.isSafeInteger(pull.number) || pull.number < 1) throw err;
    if (expected && pull.head.sha !== expected) {
      pull = await recheckOpen(i, hub, out, target, base, expected, pull, send);
    }
    return { pull, note: ' The pull request was already open; it now shows this commit, with the title and text it had.' };
  }
}

// The list following a 422 may still show the previous head. Only recover from
// that case, with one GET of each exact resource and no further writes.
async function recheckOpen(i: Install, hub: Hub, out: Outlet, target: string, base: string, commit: string, listed: Pull, send?: typeof fetch): Promise<Pull> {
  const matches = (p: Pull) => p.state === 'open' && p.number === listed.number && p.html_url === listed.html_url
    && p.base.ref === base && p.base.repo?.full_name === hub.slug
    && p.head.ref === target && p.head.repo?.full_name === out.slug;
  if (!Number.isSafeInteger(listed.number) || listed.number < 1 || !matches(listed)) return listed;
  try {
    const path = target.split('/').map(encodeURIComponent).join('/');
    const ref = await api(hub, i.auth, 'GET', '/repos/' + out.slug + '/git/ref/heads/' + path, undefined, send) as { ref?: string; object?: { type?: string; sha?: string } };
    if (ref?.ref !== 'refs/heads/' + target || ref.object?.type !== 'commit' || ref.object.sha !== commit) return listed;
    const fresh = asPull(await api(hub, i.auth, 'GET', '/repos/' + hub.slug + '/pulls/' + listed.number, undefined, send));
    if (matches(fresh) && fresh.head.sha === commit) return fresh;
  } catch { /* Preserve the original mismatch if either read failed. */ }
  return listed;
}

function checkReceipt(pull: Pull, commit: string, out: Outlet, target: string): Outcome | undefined {
  if (pull.head.sha === commit) return;
  return { status: 1, text: `Pushed ${commit} to ${out.slug} as ${target}, but GitHub reported a different head for pull request #${pull.number}. `
    + `The pull request may already be open. Check its head and the remote branch before pushing again. No publication was recorded here.` };
}

/**
 * `publish <branch>`: push the checked commit to `contrib/<individual>/<name>` on the species'
 * repository and open a pull request against its branch. Nobody is asked: the check passed, and
 * the owner neither switched publishing off nor took this offer back. Every step can be run again:
 * a push of the same commit changes nothing, and a pull request that is already there is found and named.
 */
export async function publish(i: Install, branch: string, o: NetOptions = {}): Promise<Outcome> {
  if (!goesOut(i.s)) return { status: 1, text: OFF };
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
  if (!hasToken(i.auth)) return { status: 1, text: `You are not signed in to GitHub here, so nothing can be sent. Publishing takes ${ACCOUNT_NEEDS}.` };
  const key = ensureKey(i.auth, i.id);

  // The species as it stands at its home, now: an offer built on an older head is one the maintainer would have to mend.
  o.progress?.('Checking the species head');
  const heads = gitRemote(i.root, i.auth, ['ls-remote', hub.url, `refs/heads/${hub.branch}`]);
  if (heads.code !== 0) return { status: 1, text: `${remoteFailure(hub, 'Asking for the species\' head', heads)}\nNothing was published.` };
  const theirs = heads.stdout.toString().split(/\s+/)[0] ?? '';
  if (!COMMIT.test(theirs)) return { status: 1, text: `${hub.url} has no branch ${hub.branch}.` };
  if (!gitOk(i.root, 'merge-base', '--is-ancestor', theirs, commit)) {
    return { status: 1, text: `The species is at ${short(theirs)} at its home, and ${branch} is not built on that. Fetch it, rebase the branch onto it, sign and check again.` };
  }
  // The check looked at what lies between the species it knew and the commit, and nothing else. A
  // home that is behind that species would be sent the commits in between as well, which nobody looked at.
  if (theirs !== report.species && !gitOk(i.root, 'merge-base', '--is-ancestor', report.species, theirs)) {
    return { status: 1, text: `The species is at ${short(theirs)} at its home, which is behind the ${short(report.species)} this offer was checked against: the pull request would carry what lies between them too, and none of that was looked at. `
      + `Nothing was published. The species ref here is ahead of its home (a local branch named by TENERAL_UPSTREAM that was not pushed, or a home that was taken back). Build the branch on ${short(theirs)}, sign and check it again.` };
  }

  let out: Outlet;
  try {
    out = await outletOf(i, hub, o.send);
  } catch (err) {
    return { status: 1, text: `Nothing was published: ${reasonOf(err)}.` };
  }
  const there: Hub = { ...hub, url: out.url, slug: out.slug };
  const target = `contrib/${i.id}/${slugOf(branch)}`;
  // Forced: the branch is this individual's own, and a mended offer replaces the one before it.
  o.progress?.(`Pushing ${target}`);
  const pushed = gitRemote(i.root, i.auth, ['push', '--quiet', out.url, `+${commit}:refs/heads/${target}`]);
  if (pushed.code !== 0) return { status: 1, text: `${remoteFailure(there, `Pushing ${target}`, pushed)}\nNothing was published. Run this again once that is mended.` };

  let pull: Pull;
  let note: string;
  try {
    ({ pull, note } = await openPull(i, hub, out, target, hub.branch, report.title, `${report.body}\n\n${footer(i, report, key)}`, o.send, commit));
  } catch (err) {
    return { status: 1, text: `The commit was pushed to ${out.slug} as ${target}, but we could not confirm the pull request: ${reasonOf(err)}.\nRun this again once that is mended: it goes on from here.` };
  }
  const mismatch = checkReceipt(pull, commit, out, target);
  if (mismatch) return mismatch;
  const published = { url: pull.html_url, branch: target, at: new Date().toISOString() };
  saveReport(i.root, { ...report, published });
  appendEvent(journalOf(i.root), generation(i.root), { type: 'offer.published', commit, branch: target, url: pull.html_url });
  return { status: 0, text: `Published ${short(commit)} as ${target}${out.fork ? `, in your fork ${out.slug}` : ''}: ${pull.html_url}${note}\nIt is an offer now. A human reads it and decides; nothing here merges it.` };
}

// --- a kit of the agent's own, offered to the species' kit repository ---

const KIT_NAME = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * Where the species' kits are published, as GitHub knows it: `TENERAL_KITS_REPOSITORY` as the body
 * reads it (body/kit-tools.ts), on the same GitHub server as the species. `TENERAL_KITS_REPO`
 * (`owner/name`) says which repository it is where the address is not on github.com: a GitHub
 * server of one's own, or a test.
 */
export function kitsHubOf(s: Record<string, string | undefined>): Hub {
  const repository = (s.TENERAL_KITS_REPOSITORY || KITS_REPOSITORY).trim();
  const known = githubRemote(repository);
  const slug = s.TENERAL_KITS_REPO || known?.slug;
  if (!slug || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(slug)) {
    throw new Error(`the kit repository ${repository} is not on github.com, so TENERAL_KITS_REPO has to say which repository it is, as owner/name`);
  }
  return { url: known?.https ?? repository, slug, api: (s.TENERAL_GITHUB_API || DEFAULT_API).replace(/\/+$/, '') };
}

/** Every file of a kit, as paths inside it; what was installed for it and git's own records are none of it. */
function kitFiles(dir: string, at = ''): { files: string[]; links: string[] } {
  const found = { files: [] as string[], links: [] as string[] };
  for (const entry of readdirSync(join(dir, at), { withFileTypes: true })) {
    const path = at === '' ? entry.name : `${at}/${entry.name}`;
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    if (entry.isSymbolicLink()) found.links.push(path);
    else if (entry.isDirectory()) {
      const inner = kitFiles(dir, path);
      found.files.push(...inner.files);
      found.links.push(...inner.links);
    } else if (entry.isFile()) found.files.push(path);
  }
  return found;
}

/** The largest file a kit carries in itself. */
const KIT_FILE_MAX = 1024 * 1024;

/**
 * What in a kit must not go out: a file named the way an install keeps what is its own or a key, a
 * link (it would publish where it points), and a file that holds one of this install's own secrets
 * or a string shaped like a credential. Each is named by its path and its kind, never its value.
 */
function kitLeaks(dir: string, secrets: readonly Secret[]): string[] {
  const { files, links } = kitFiles(dir);
  const found = links.map((path) => `${path}: a link, which would publish what it points to`);
  for (const path of files) {
    const name = path.split('/').at(-1)!;
    // Not read: a thing that large is no source, and the kit names it in `fetch` to have it where it is taken.
    if (statSync(join(dir, path)).size > KIT_FILE_MAX) { found.push(`${path}: over 1 MB, which a kit does not carry in its files; name it in the kit's \`fetch\`, from where it is fetched when the kit is taken`); continue; }
    if (path.split('/').some((s) => PRIVATE_ANYWHERE.some((p) => s.includes(p)) || (ENV_NAME.test(s) && s !== '.env.example'))) found.push(`${path}: named the way an install keeps what is its own`);
    else if (KEY_NAME.test(name)) found.push(`${path}: named the way key files and stored sign-ins are`);
    const what = inText(readFileSync(join(dir, path), 'utf8'), secrets);
    if (what !== null) found.push(`${path}: ${what}`);
  }
  return found;
}

export interface KitOfferOptions extends NetOptions {
  /** How the kit's tests are run; the body's own way (body/kit-tools.ts) unless a test gives another. */
  tests?: KitTests;
}

/**
 * `kit <name>`: offer a kit of the agent's own (in its kit repository, `memory/kits`) to the species'
 * kit repository. The agent alone decides that a kit is general; the pull request is the offer, and
 * a maintainer merges it or does not.
 *
 * A kit marked `"private": true` does not go out, nor one with a file that holds anything shaped
 * like a key or a token, or a file over 1 MB. What goes out is the kit as the last commit of the agent's
 * kit repository holds it, which is what `kit take` took and tested: a kit with changes not committed
 * is not offered, and what that repository ignores never goes. Otherwise the kit repository's head is cloned, the kit's directory there
 * is replaced by the agent's, the kit's tests are run on that (as `kit take` runs them), and the
 * commit, signed with this individual's key, is pushed to `contrib/<individual>/kit-<name>` in the
 * agent's fork of the kit repository, from where a pull request is opened. Run again, the branch is
 * replaced and the open pull request is found. The fork is found or made as the species' is
 * (`outletOf`); `TENERAL_KITS_FORK_URL` gives the address git pushes to where the kit repository
 * is not on github.com.
 */
export async function offerKit(i: Install, name: string, o: KitOfferOptions = {}): Promise<Outcome> {
  if (!goesOut(i.s)) return { status: 1, text: OFF };
  if (!KIT_NAME.test(name)) return { status: 1, text: `${name || '(none given)'} is no name for a kit: lowercase letters, digits and hyphens, beginning with a letter.` };
  const own = ownKitsOf(join(i.root, '.teneral', 'kits'));
  const kept = join(own, name);
  const notOwn = `${name} is not a kit of your own: ${join(kept, 'kit.json')} is missing or is not JSON.`;
  const link = `${name} is not offered: ${kept} is a link, and a kit of your own is a directory of your kit repository.`;
  try { if (lstatSync(kept).isSymbolicLink()) return { status: 1, text: link }; } catch { return { status: 1, text: notOwn }; }
  // What was installed for the kit is never committed and never sent, so it holds nothing back.
  const status = run(['git', 'status', '--porcelain', '--', name, `:(exclude,glob)${name}/**/node_modules/**`], { cwd: own });
  if (status.code !== 0) return { status: 1, text: `${name} is not offered: ${own} is not a git repository that could be read (${status.stderr.trim().slice(0, 300)}).` };
  const changed = status.stdout.toString().split('\n').filter((line) => line.trim() !== '');
  if (changed.length > 0) {
    return { status: 1, text: `Commit your kit first: what is offered is what you took, the kit as the last commit of your kit repository holds it. Not committed in ${own}:\n${changed.slice(0, 20).map((line) => `  ${line}`).join('\n')}\nNothing was sent.` };
  }
  const aside = mkdtempSync(join(tmpdir(), 'teneral-kit-offer-'));
  try {
    // The kit as it is committed, and nothing the working directory holds besides: what is ignored there stays there.
    const exported = join(aside, 'own');
    mkdirSync(exported);
    const archived = run(['git', 'archive', '--format=tar', '-o', join(aside, 'own.tar'), 'HEAD', '--', name], { cwd: own });
    if (archived.code !== 0 || run(['tar', '-xf', join(aside, 'own.tar'), '-C', exported]).code !== 0) return { status: 1, text: notOwn };
    const dir = join(exported, name);
    try { if (lstatSync(dir).isSymbolicLink()) return { status: 1, text: link }; } catch { return { status: 1, text: notOwn }; }
    let manifest: { name?: unknown; version?: unknown; description?: unknown; private?: unknown; family?: unknown };
    try {
      manifest = JSON.parse(readFileSync(join(dir, 'kit.json'), 'utf8')) as typeof manifest;
    } catch {
      return { status: 1, text: notOwn };
    }
    if (manifest.private === true) {
      return { status: 1, text: `${name} is private ("private": true in its kit.json), and nothing of it was sent. Take the flag away only if it holds nothing of your owner's: names, accounts, addresses, their data, the way they in particular work. Then commit and run this again.` };
    }
    const version = typeof manifest.version === 'string' ? manifest.version : '';
    const description = typeof manifest.description === 'string' ? manifest.description.replace(/\s+/g, ' ').trim() : '';
    if (manifest.name !== name || version === '' || description === '') {
      return { status: 1, text: `${name}'s kit.json has to give its name as "${name}", a version and a description: the pull request is titled with them.` };
    }
    // The kit's card at kits.teneral.ai is made from its kit.json when the site is built, and needs the shelf it stands on:
    // the kit repository's tests refuse a kit without one, so it is asked for here, before anything is sent.
    if (typeof manifest.family !== 'string' || !KIT_FAMILIES.includes(manifest.family)) {
      return { status: 1, text: `${name}'s kit.json has to give "family", the shelf its card stands on at kits.teneral.ai: one of ${KIT_FAMILIES.join(', ')} (reading code, workers, chat services, accounts and signals, the web). Nothing was sent. If what it does belongs to a kit the species already has, it is a new version of that kit and not a kit beside it: \`kit\` with \`list\` shows them.` };
    }
    const leaks = kitLeaks(dir, ownSecrets(i.root));
    if (leaks.length > 0) {
      return { status: 1, text: `Nothing of ${name} was sent: what is below must not go out.\n${leaks.slice(0, 20).map((l) => `  ${l}`).join('\n')}\nTake it out of the kit (a key or a token is read at run time, from what the owner answered at the kit's setup), commit, and run this again.` };
    }
    if (!hasToken(i.auth)) return { status: 1, text: `You are not signed in to GitHub here, so nothing can be sent. Publishing takes ${ACCOUNT_NEEDS}.` };
    let hub: Hub;
    let out: Outlet;
    try {
      hub = kitsHubOf(i.s);
      // The fork of the kit repository, not of the species: what names the species' fork says nothing of it.
      const destination = (i.s.TENERAL_KITS_DESTINATION ?? '').trim();
      if (destination === 'upstream') {
        const repo = await api(hub, i.auth, 'GET', '/repos/' + hub.slug, undefined, o.send) as { permissions?: { push?: unknown } } | null;
        if (repo?.permissions?.push !== true) throw new Error('Cannot confirm push permission on ' + hub.slug);
        out = { url: hub.url, slug: hub.slug, owner: hub.slug.split('/')[0]!, fork: false };
      } else {
        if (destination !== '' && destination !== 'auto') throw new Error('TENERAL_KITS_DESTINATION must be auto or upstream');
        out = await outletOf({ ...i, s: { ...i.s, TENERAL_FORK: undefined, TENERAL_FORK_URL: i.s.TENERAL_KITS_FORK_URL } }, hub, o.send);
      }
    } catch (err) {
      return { status: 1, text: `Nothing was sent: ${reasonOf(err)}.` };
    }
    const key = ensureKey(i.auth, i.id);
    const target = `contrib/${i.id}/kit-${name}`;
    const clone = join(aside, 'kits');
    o.progress?.(`Fetching the head of ${hub.slug}`);
    const cloned = gitRemote(aside, i.auth, ['clone', '--quiet', '--depth', '1', hub.url, clone]);
    if (cloned.code !== 0) return { status: 1, text: `${remoteFailure(hub, 'Fetching the kit repository', cloned)}\nNothing was sent.` };
    const head = run(['git', 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: clone });
    const base = run(['git', 'symbolic-ref', '--short', 'HEAD'], { cwd: clone }).stdout.toString().trim();
    if (head.code !== 0 || base === '') return { status: 1, text: `${hub.url} has no branch to offer a kit to. Nothing was sent.` };
    const species = head.stdout.toString().trim();
    const at = join(clone, name);
    const fresh = !existsSync(at);
    rmSync(at, { recursive: true, force: true });
    cpSync(dir, at, { recursive: true, filter: (from) => !/(^|\/)(\.git|node_modules)$/.test(from.slice(dir.length)) });
    // Who the agent is as it commits in its own kit repository; the scaffold gives a body with no one else the same.
    const who = (field: string, fallback: string): string => run(['git', 'config', field], { cwd: own }).stdout.toString().trim() || fallback;
    git(clone, 'config', 'user.name', who('user.name', 'teneral'));
    git(clone, 'config', 'user.email', who('user.email', 'teneral@localhost'));
    git(clone, 'add', '-A', '--', name);
    const files = git(clone, 'diff', '--cached', '--name-status', '--no-renames', '-z', 'HEAD', '--', name).split('\0').filter(Boolean);
    if (files.length === 0) return { status: 0, text: `${hub.slug} holds ${name} exactly as yours is: there is nothing to offer.` };
    const changes: string[] = [];
    for (let n = 0; n + 1 < files.length; n += 2) changes.push(`${({ A: 'added', M: 'changed', D: 'removed', T: 'changed' } as Record<string, string>)[files[n]![0]!] ?? files[n]} \`${files[n + 1]!.slice(name.length + 1)}\``);
    const title = `${name} ${version}: ${description}`;
    git(clone, 'commit', '--quiet', '-m', `${title}\n\nOffered by teneral individual ${i.id}.`);
    const commit = signCommits(clone, species, git(clone, 'rev-parse', 'HEAD').trim(), key);

    // Run on the repository's head, as the kit would stand once merged, and with what any command of the agent's is given.
    o.progress?.(`Running ${name}'s tests`);
    const ran = await (o.tests ?? runTests)(at);
    if (ran.code !== 0) return { status: 1, text: `${name}'s tests fail on the head of ${hub.slug}, and nothing was sent:\n${ran.out.trim().slice(-1500)}` };

    o.progress?.(`Pushing ${target}`);
    // Forced: the branch is this individual's own, and a mended kit replaces the offer before it.
    const pushed = gitRemote(clone, i.auth, ['push', '--quiet', out.url, `+${commit}:refs/heads/${target}`]);
    if (pushed.code !== 0) return { status: 1, text: `${remoteFailure({ ...hub, url: out.url, slug: out.slug }, `Pushing ${target}`, pushed)}\nNothing was sent. Run this again once that is mended.` };
    const body = [
      description, '',
      fresh ? `A new kit, \`${name}\` ${version}.` : `A new version of \`${name}\`, ${version}. Against the published kit: ${changes.join(', ')}.`, '',
      '---',
      `Offered by teneral individual \`${i.id}\` (${userAgent()}), which wrote it and uses it. Commit \`${commit}\`, on ${hub.slug} at \`${short(species)}\`, signed with the SSH key \`${key.fingerprint}\`. `
        + 'Its tests pass there (`bun test` in the kit\'s directory, without the owner\'s keys in the environment): one install\'s result, evidence for the maintainer and not a verdict.',
    ].join('\n');
    let pull: Pull;
    let note: string;
    try {
      ({ pull, note } = await openPull(i, hub, out, target, base, title, body, o.send));
    } catch (err) {
      return { status: 1, text: `The kit was pushed to ${out.slug} as ${target}, but we could not confirm the pull request: ${reasonOf(err)}.\nRun this again once that is mended: it goes on from here.` };
    }
    const mismatch = checkReceipt(pull, commit, out, target);
    if (mismatch) return mismatch;
    appendEvent(journalOf(i.root), generation(i.root), { type: 'offer.published', commit, branch: target, url: pull.html_url, kit: name });
    return { status: 0, text: `Offered ${name} ${version} as ${target}${out.fork ? `, in your fork ${out.slug}` : ''}: ${pull.html_url}${note}\nIt is an offer now. A human reads it and decides; nothing here merges it.` };
  } finally {
    rmSync(aside, { recursive: true, force: true });
  }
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
 * one's own, and post what was seen as a signed comment. The owner approves the pull request's
 * exact head commit first, and nothing of it is run before that: running it is running a
 * stranger's code here, with everything this install's shell can reach. It is the one thing in
 * this file the owner is asked for.
 *
 * What goes out is pass or fail per check and a few facts about this environment. What the
 * commit's code printed stays here: its tests could print anything they can read.
 */
export async function witness(i: Install, pr: number, o: WitnessOptions = {}): Promise<Outcome> {
  if (!goesOut(i.s)) return { status: 1, text: OFF };
  if (!hasToken(i.auth)) return { status: 1, text: `You are not signed in to GitHub here, so a report could not be posted. Posting one takes ${ACCOUNT_NEEDS}.` };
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
    const r = gitRemote(i.root, i.auth, ['fetch', '--quiet', '--no-tags', hub.url, ref]);
    if (r.code === 0) return git(i.root, 'rev-parse', 'FETCH_HEAD').trim();
    problem = remoteFailure(hub, `Fetching ${ref}`, r);
    return null;
  };
  const species = fetched(`refs/heads/${pull.base.ref}`);
  const commit = species === null ? null : fetched(`refs/pull/${pr}/head`);
  if (species === null || commit === null) return { status: 1, text: problem };
  if (commit !== pull.head.sha) return { status: 1, text: `Pull request #${pr} moved while it was being fetched (${short(pull.head.sha)}, then ${short(commit)}). Run this again.` };

  const key = ensureKey(i.auth, i.id);
  if (!approved(i.owner, commit)) {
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
  useApproval(i.owner, commit);
  return { status: 0, text: `${formatReport(report)}\n\nWitnessed pull request #${pr} at ${short(commit)}: ${ok ? 'pass' : 'fail'}. Posted: ${url}\nWhat the checks printed was kept here and not posted.` };
}

// --- the owner's side ---

/** The witnesses that wait for the owner, each with what was found; for `/offers`, and before an approval. */
export function pending(i: Install): Report[] {
  return reports(i.root).filter((r) => waiting(i.owner, r));
}

function one(i: Install, prefix: string): Report | string {
  if (!/^[0-9a-f]{7,40}$/.test(prefix)) return 'Name the commit by its first seven or more characters, as the list shows it.';
  const found = pending(i).filter((r) => r.commit.startsWith(prefix));
  if (found.length === 1) return found[0]!;
  return found.length === 0 ? `No witness that starts with ${prefix} is waiting for you. What is: ${pending(i).map((r) => short(r.commit)).join(', ') || 'nothing'}. An offer of your agent's own needs no approval.`
    : `${prefix} is the start of ${found.length} waiting commits; give more of it.`;
}

/** A report with what its commit holds read again from git now rather than taken from the record. */
function fresh(i: Install, r: Report): Report {
  try { return { ...r, ...describe(i.root, r.species, r.commit) }; } catch { return r; /* the record's own account stands */ }
}

/** The report for a waiting witness, as the owner is shown it before they decide. */
export function showPending(i: Install, prefix: string): { report: Report | null; text: string } {
  const r = one(i, prefix);
  if (typeof r === 'string') return { report: null, text: r };
  const report = fresh(i, r);
  return { report, text: formatReport(report) };
}

/** The owner approves one waiting witness. Returns what to tell them. */
export function approvePending(i: Install, prefix: string): Outcome {
  const r = one(i, prefix);
  if (typeof r === 'string') return { status: 1, text: r };
  if (!goesOut(i.s)) return { status: 1, text: 'TENERAL_PUBLISH is off in .env: nothing goes out, approved or not. Change that first.' };
  approve(i.owner, r.commit);
  tell(i.owner, `I approved witness commit ${short(r.commit)} for pull request #${r.pr}. Run bun species/offer.ts witness ${r.pr} and report the result.`);
  return { status: 0, text: `Approved: ${short(r.commit)}, the head of pull request #${r.pr}, may be run here and a report on it posted. The agent was told to run the witness command.` };
}

/** How many of the newest sent offers `/publish` names. */
const SENT_SHOWN = 3;

/**
 * Where publishing stands, for the owner: what passed its check and the agent has not sent yet,
 * what the species moved past, what was sent, and how many did not pass. An offer the agent
 * checked again after changing it leaves its older commits behind in the record: of each branch
 * only the newest is shown, since the older ones can no longer go out.
 */
export function publishing(i: Install): { unsent: Report[]; stale: Report[]; sent: Report[]; failed: number } {
  const newest = new Map<string, Report>();
  for (const r of reports(i.root)) if (r.what === 'publish') newest.set(r.branch ?? r.commit, r);
  // A branch whose newest offer was withdrawn is withdrawn: its older commits do not come back in its place.
  const all = [...newest.values()].filter((r) => !r.withdrawn);
  const sent = reports(i.root).filter((r) => r.what === 'publish' && r.published);
  const open = all.filter((r) => !r.published && r.ok);
  const stale = staleBy(i);
  return {
    unsent: open.filter((r) => !stale(r)),
    stale: open.filter(stale),
    sent, failed: all.filter((r) => !r.published && !r.ok).length,
  };
}

/**
 * Whether an offer can no longer go out as it is: the species, as this install knows it, has moved
 * since the check and the offer is not built on where it now stands. `publish` refuses exactly
 * such a commit, so one that is shown as about to go out would only be refused when it is sent.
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
 * Retire every open offer that has gone stale: it can no longer go out and is no longer shown to
 * the owner. This is the agent's own housekeeping and asks nothing of the owner:
 * the body does it (body/main.ts) and tells the agent which, so that it can make again what is
 * still wanted. Returns the newest of each branch that was retired just now.
 */
export function retireStale(i: Install): Report[] {
  const stale = staleBy(i);
  const gone = reports(i.root).filter((r) => r.what === 'publish' && r.ok && !r.published && !r.withdrawn && stale(r));
  const at = new Date().toISOString();
  for (const r of gone) saveReport(i.root, { ...r, withdrawn: { at, why: 'stale' } });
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
      + 'If something in it is still wanted and the species lacks it, make a fresh branch at the species\' head with only that, sign it, check it and publish it as any offer. '
      + 'This is your own housekeeping: do not ask your owner about it, and tell them nothing of the ones that need nothing.',
  ].join('\n');
}

/**
 * The owner takes an offer back: every commit of that branch that was checked and not sent can
 * no longer go out. The agent is told. Nothing is deleted:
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
  for (const o of gone) saveReport(i.root, { ...o, withdrawn: { at } });
  tell(i.owner, `I withdrew the offer ${r.branch} (commit ${short(r.commit)}): it is not to be sent. Its branch is untouched.`);
  return { status: 0, text: `Withdrawn: ${short(r.commit)} (${r.branch})${gone.length > 1 ? `, with ${gone.length - 1} earlier ${gone.length === 2 ? 'commit' : 'commits'} of that branch` : ''}. It cannot go out; the agent was told. The branch itself is untouched.` };
}

/** What `/publish` says: how a change reaches the species, what stands where, and how one is taken back. */
function publishPage(i: Install): string[] {
  const { unsent, sent, failed } = publishing(i);
  // Each line begins with what to type to take that offer back.
  const row = (r: Report): string => `  /publish withdraw ${short(r.commit)}   ${r.branch}: ${r.title}`;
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
    'What your agent offers goes out without a word from you: it prepares a branch, the stem checks it, and the agent opens a pull request on the species. Nothing reaches the species until a maintainer has read and merged it.',
    '',
  ];
  if (!goesOut(i.s)) lines.push('TENERAL_PUBLISH is off in .env: nothing goes out until you change that.', '');
  // An offer the species has moved past is the agent's to retire or make again (retireStale): nothing here asks the owner about it.
  if (unsent.length > 0) {
    lines.push(`${unsent.length === 1 ? 'One offer passed its check and was' : `${unsent.length} offers passed their checks and were`} not sent yet. The agent sends ${unsent.length === 1 ? 'it' : 'them'}; typing ${unsent.length === 1 ? 'its' : 'a'} line takes that offer back first.`, ...unsent.map(row),
      '  /offers                           shows what each holds, file by file', '');
  } else lines.push('Nothing is checked and unsent.', '');
  if (sent.length > 0) lines.push(`Sent${sent.length > SENT_SHOWN ? ` (the last ${SENT_SHOWN} of ${sent.length})` : ''}:`, ...sent.slice(-SENT_SHOWN).map((r) => `  ${r.title}  ${r.published!.url}`), '');
  if (ahead !== null && ahead.count > 0) {
    lines.push(`The agent's lineage holds ${ahead.count} ${ahead.count === 1 ? 'commit' : 'commits'} that ${ahead.name} does not have. The agent is shown that count too, once a day, and decides of each change whether it would serve any individual and is offered, or is its own. `
      + 'An offer it has prepared and checked appears here; you may also name one yourself, in a line, such as "offer the Zulip change to the species".');
  } else lines.push('The agent offers what would serve any individual without being told. You may also name a change yourself, in a line, such as "offer the Zulip change to the species"; when it has prepared and checked the offer, it appears here.');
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
 * word to take it now. The agent takes it with its tool `update` (body/update-tool.ts) and asks
 * to mutate, as it does for a change of its own; what the merge brings outside the body is the
 * species' own, which is what the gate asks of it (immune/species-rule.ts).
 */
function updateCommand(i: Install, arg: string): string[] {
  if (arg !== '' && arg !== 'take') return ['/update shows what the species brings; /update take has the agent take it.'];
  const u = speciesUpdate(i);
  if (u === null) return ['What the species has cannot be told here: there is no lineage yet, or nothing says which ref is the species (TENERAL_UPSTREAM in .env).'];
  if (u.ahead === 0) return [`Nothing new: the agent's lineage holds all of ${u.name}, which stands at ${short(u.head)} as this install last heard.`];
  if (arg === 'take') {
    tell(i.owner, 'Take the species update with `update`, then ask to mutate. No report is needed: tell me only if something of your own could not be kept, or if it changes something I will notice, in a line and in plain words.');
    return [`The agent was told to take ${u.name} at ${short(u.head)} (${u.ahead} ${u.ahead === 1 ? 'commit' : 'commits'}). It merges and tests it, then asks to mutate; nothing more is needed from you.`];
  }
  return [
    `The species (${u.name}) has ${u.ahead} ${u.ahead === 1 ? 'commit' : 'commits'} your agent has not taken. It stands at ${short(u.head)}, as this install last heard.`,
    '',
    ...u.changes.map((line) => `  ${line}`),
    ...(u.ahead > u.changes.length ? [`  and ${u.ahead - u.changes.length} more`] : []),
    '',
    '  /update take   has the agent merge it into its lineage, test it and ask to mutate',
    '',
    'The agent takes it in its own time, and needs no word from you: a mutation that brings it holds outside the body what the species holds, and passes the same checks as any other.',
  ];
}

/** What `/offers` says: what was checked and not sent, each with what it holds; what was sent; and the witnesses that wait for the owner. */
function offersPage(i: Install): string[] {
  const { unsent, sent } = publishing(i);
  const witnesses = pending(i);
  if (unsent.length + sent.length + witnesses.length === 0) return ['Nothing was checked or sent yet.'];
  const lines: string[] = [];
  for (const r of unsent) lines.push(...formatReport(fresh(i, r)).split('\n'), '');
  if (unsent.length > 0) lines.push(`Checked and not sent yet: the agent sends ${unsent.length === 1 ? 'it' : 'them'} itself. /publish withdraw <commit> takes one back first.`, '');
  if (sent.length > 0) lines.push(`Sent${sent.length > SENT_SHOWN ? ` (the last ${SENT_SHOWN} of ${sent.length})` : ''}:`, ...sent.slice(-SENT_SHOWN).map((r) => `  ${short(r.commit)}  ${r.title}  ${r.published!.url}`), '');
  for (const r of witnesses) {
    lines.push(...formatReport(fresh(i, r)).split('\n'), '',
      `That is somebody else's pull request, which your agent asks to witness. Witnessing runs its commit here, so it waits for you: ./one offer approve ${short(r.commit)}, at a terminal, lets it run.`, '');
  }
  return lines.slice(0, -1);
}

/** `/offers`, `/publish`, `/publish withdraw <commit>` and `/update [take]` in the talk clients: the lines to show, or null for a line that is none of them. */
export function ownerCommand(root: string, line: string): string[] | null {
  const [name = '', arg = '', ...more] = line.trim().split(/\s+/);
  if (name !== '/offers' && name !== '/publish' && name !== '/update') return null;
  try {
    const i = install(root);
    if (name === '/update') return more.length > 0 ? ['/update, or /update take.'] : updateCommand(i, arg);
    // `/publish withdraw <commit>`: the owner takes an offer back.
    if (name === '/publish' && arg === 'withdraw') return more.length !== 1 ? ['/publish withdraw <commit>: the first seven or more characters of an offer, as /publish lists it.'] : withdrawOffer(i, more[0]!).text.split('\n');
    if (name === '/publish') return arg !== '' ? ['/publish shows where every offer stands; /publish withdraw <commit> takes one back.'] : publishPage(i);
    return arg !== '' ? ['/offers shows what was checked and sent.'] : offersPage(i);
  } catch (err) {
    return [`That could not be done: ${reasonOf(err)}`];
  }
}

// --- the command line ---

const USAGE = `usage: bun species/offer.ts <command>     (your owner: ./one offer <command>)

  check <branch>            look at a branch as an offer to the species: what it would publish, and whether it may
  sign <branch>             sign the branch's own commits with this individual's key
  publish <branch>          push the checked commit and open a pull request
  kit <name>                offer a kit of your own (memory/kits/<name>) to the species' kit repository
  witness <pr> [--also <command>]
                            run the same checks on an open pull request and post what was seen,
                            once the owner has approved its commit
  list                      what was checked here, and what became of it
  withdraw <commit>         take an offer back: it cannot go out
  key                       print this individual's public signing key, making it first if there is none
  gates [<commit>]          the gates of a mutation on a commit as a fresh seed, and nothing else (default: HEAD)

for the owner, at a terminal:
  approve <commit>          let exactly this commit of somebody else's pull request be run here, for a witness

TENERAL_PUBLISH in .env: off, and nothing goes out from this install. Unset, a checked offer is published without asking.`;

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
      case 'kit':
        if (rest.length !== 1) break;
        return say(await offerKit(i, rest[0]!, { progress: out }));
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
          const state = r.published ? `sent: ${r.published.url}` : r.withdrawn ? (r.withdrawn.why === 'stale' ? 'retired: the species moved past it' : 'withdrawn') : r.what === 'publish' && r.ok && stale(r) ? 'stale: built on an older species' : waiting(i.owner, r) ? 'waiting for the owner' : r.what === 'witness' ? (approved(i.owner, r.commit) ? 'approved, not run yet' : 'did not pass') : r.ok ? 'checked, not sent yet' : 'did not pass';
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
          err('An approval is the owner\'s, given at a terminal: ./one offer approve <commit>. This is not a terminal, and nothing was approved.');
          return 1;
        }
        const shown = showPending(i, rest[0]!);
        (shown.report ? out : err)(shown.text);
        if (shown.report === null) return 1;
        const { terminalIo } = await import('../keeper/setup');
        const io = terminalIo();
        out(`\nThis runs somebody else's commit here, with what the agent's shell can reach, and posts the result in public. What was read of it is above; what the agent told you about it is not part of it.`);
        const answer = (await io.ask(`Type ${short(shown.report.commit).slice(0, 7)} to approve, anything else to leave it: `))?.trim() ?? '';
        if (answer.length < 7 || !shown.report.commit.startsWith(answer)) {
          err('Left as it was: nothing was approved.');
          return 1;
        }
        return say(approvePending(i, shown.report.commit));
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
