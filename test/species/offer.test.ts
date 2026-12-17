import { afterAll, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deliver } from '../../body/envelope';
import { type GateResult } from '../../immune/gates';
import { git, gitRun } from '../../immune/run';
import { TOKEN_FILE, api, githubRemote, hasToken, GitHubError } from '../../species/github';

/** The token as `./one setup github` leaves it among the kit's answers. */
function saveToken(auth: string, token: string): void {
  const file = join(auth, TOKEN_FILE);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ token }, null, 2)}\n`, { mode: 0o600 });
}
import { readEvents } from '../../brain/journal';
import {
  SECTIONS, WAITING, approvePending, check, checkBranch, cleanReport, formatReport, goesOut, hubOf, install, main, outletOf, ownSecrets, ownerCommand, pending, publish, publishing, readReport, readWitness,
  scan, settings, sign, slugOf, speciesHead, speciesRef, speciesUpdate, retireStale, retiredText, witness, offerKit, kitsHubOf } from '../../species/offer';
import { KEY_FILE, commitSigner, ensureKey, readKey, signCommits } from '../../species/offerkey';
import * as github from '../../species/github';
import { APPROVALS_DIR, APPROVAL_SUFFIX, approve, approved, tell, useApproval } from '../../keeper/owner';
import { FREE, HELD, isProtected } from '../../immune/protected';
import { userAgent } from '../../brain/providers';
import { talk } from '../../keeper/talk';
import { startFakeHub, type FakeHub } from './fakehub';
import { commitAll, writeFiles, LOADS_STEM } from '../helpers';
import { stage } from '../keeper/tui/stage';

// Offering a change to the species, against a stand-in for GitHub (./fakehub.ts): a bare repository
// served over git's own HTTP protocol, and the REST endpoints teneral uses. No request leaves this machine.

const PROJECT = join(import.meta.dir, '..', '..');
/** The image of an install from before offers has no ssh-keygen; there these tests cannot run, and say so by being skipped. */
const t = Bun.which('ssh-keygen') === null ? test.skip : test;
const SLOW = 180_000;
/** Shaped like nothing real, and put together here so that this file holds no string the scan would refuse. */
const TOKEN = ['fake', 'hub', 'token', '0123456789abcdef'].join('-');
const SLUG = 'species/teneral';
const PASSED: GateResult = { ok: true, gate: 'all', output: '' };
const passes = async (): Promise<GateResult> => PASSED;

const MINI_BODY = `import { appendFileSync, readFileSync } from 'node:fs';
const gen = process.env.TENERAL_GEN!;
const journal = process.env.TENERAL_JOURNAL!;
const write = (body: Record<string, unknown>): void => {
  appendFileSync(journal, JSON.stringify({ ...body, v: 1, id: crypto.randomUUID(), ts: new Date().toISOString(), gen }) + '\\n');
};
write({ type: 'generation.ready', commit: gen });
if (readFileSync(journal, 'utf8').includes('"stimulus"')) {
  const res = await fetch(process.env.TENERAL_BASE_URL + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + process.env.TENERAL_API_KEY },
    body: JSON.stringify({ model: process.env.TENERAL_MODEL, messages: [{ role: 'user', content: 'hello' }] }),
  });
  const data = await res.json() as { choices: { message: { content: string } }[] };
  write({ type: 'assistant', text: data.choices[0]!.message.content, toolCalls: [] });
}
setInterval(() => { if (process.uptime() > 120) process.exit(97); }, 1000);
`;
const passing = (name: string, module: string, value: number) => `import { expect, test } from 'bun:test';
import { ${name} } from '../../${module}';
test('${name}', () => { expect(${name}).toBe(${value}); });
`;
const SEED: Record<string, string> = {
  '.gitignore': 'node_modules\nsoul\nmemory\ninbox\n.teneral\n.env\n',
  'tsconfig.json': readFileSync(join(PROJECT, 'tsconfig.json'), 'utf8'),
  'stem/k.ts': 'export const k: number = 1;\n',
  'stem/main.ts': LOADS_STEM,
  'test/stem/k.test.ts': passing('k', 'stem/k', 1),
  'body/a.ts': 'export const a: number = 1;\n',
  'body/main.ts': MINI_BODY,
  'test/body/a.test.ts': passing('a', 'body/a', 1),
  'BACKLOG.md': '# Backlog\n',
};

const DESCRIPTION = `body: a greeting

What it changes: adds body/greeting.ts, which says hello.
Why: every individual greets, and each wrote its own.
Evidence: test/body/greeting.test.ts; used here for a week.
Not verified: anything but English.
`;

const hubs: FakeHub[] = [];
afterAll(() => { for (const hub of hubs) hub.stop(); });

interface World { base: string; bare: string; hub: FakeHub; root: string }

/** A species on the stand-in, and one install cloned from it, with a token and `TENERAL_PUBLISH` as given: unset when nothing is. */
async function world(mode?: string): Promise<World> {
  const base = mkdtempSync(join(tmpdir(), 'teneral-offer-'));
  const first = join(base, 'first');
  mkdirSync(first);
  git(first, 'init', '-q', '-b', 'main');
  writeFiles(first, SEED);
  commitAll(first, 'seed');
  const bare = join(base, 'teneral.git');
  git(base, 'clone', '-q', '--bare', first, bare);
  const hub = await startFakeHub(bare, SLUG, TOKEN);
  hubs.push(hub);
  return { base, bare, hub, root: individual(base, hub, 'one', mode) };
}

function individual(base: string, hub: FakeHub, name: string, mode?: string): string {
  const root = join(base, name);
  git(base, 'clone', '-q', hub.git, root);
  git(root, 'config', 'user.name', name);
  git(root, 'config', 'user.email', `${name}@localhost`);
  symlinkSync(join(PROJECT, 'node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, '.env'), `${mode === undefined ? '' : `TENERAL_PUBLISH=${mode}\n`}TENERAL_SPECIES_REPO=${SLUG}\nTENERAL_GITHUB_API=${hub.api}\n`);
  saveToken(join(root, '.teneral', 'auth'), TOKEN);
  return root;
}

/** A branch `offer/<name>` at the species' head with `files` committed on it, signed. Returns its commit. */
function offer(root: string, name: string, files: Record<string, string>, message = DESCRIPTION, signed = true): string {
  git(root, 'checkout', '-q', '-B', `offer/${name}`, 'origin/main');
  writeFiles(root, files);
  commitAll(root, message);
  if (signed) expect(sign(install(root), `offer/${name}`).status).toBe(0);
  return git(root, 'rev-parse', `offer/${name}`);
}

/** What only the maintainer does: the species' main branch moves. */
function pushMain(dir: string, hub: FakeHub): void {
  git(dir, '-c', `http.extraHeader=Authorization: Basic ${Buffer.from(['x', TOKEN].join(':')).toString('base64')}`, 'push', '-q', hub.git, 'HEAD:main');
}

const GREETING = { 'body/greeting.ts': 'export const greeting: number = 2;\n', 'test/body/greeting.test.ts': passing('greeting', 'body/greeting', 2) };
const step = (report: { steps: { name: string; ok: boolean | null; detail: string }[] }, name: string) => report.steps.find((s) => s.name === name);

// --- the key ---

t('the signing key is made once, for the owner alone, and is the same key ever after', () => {
  const auth = join(mkdtempSync(join(tmpdir(), 'teneral-key-')), 'auth');
  expect(readKey(auth)).toBeNull();
  const key = ensureKey(auth, 'an-id');
  expect(key.public).toMatch(/^ssh-ed25519 \S+ teneral an-id$/);
  expect(key.fingerprint).toMatch(/^SHA256:/);
  expect(statSync(key.file).mode & 0o777).toBe(0o600);
  expect(statSync(auth).mode & 0o777).toBe(0o700);
  const bytes = readFileSync(key.file, 'utf8');
  expect(ensureKey(auth, 'another-id')).toEqual(key);
  expect(readFileSync(key.file, 'utf8')).toBe(bytes);
  expect(readdirSync(auth).sort()).toEqual([KEY_FILE, `${KEY_FILE}.pub`]);
});

t('half a key is said to be half a key, and is not replaced', () => {
  const auth = join(mkdtempSync(join(tmpdir(), 'teneral-key-')), 'auth');
  const key = ensureKey(auth, 'an-id');
  rmSync(`${key.file}.pub`);
  expect(() => ensureKey(auth, 'an-id')).toThrow(/belong together/);
  expect(existsSync(key.file)).toBe(true);
});

t('signing writes each commit again with the same tree, author and message, and git itself verifies the result', async () => {
  const w = await world();
  git(w.root, 'checkout', '-q', '-B', 'offer/two', 'origin/main');
  writeFiles(w.root, { 'body/b.ts': 'export const b = 1;\n' });
  git(w.root, '-c', 'user.name=Somebody Else', '-c', 'user.email=else@example.invalid', 'commit', '-q', '-a', '--allow-empty', '-m', 'first, by another author');
  git(w.root, 'add', '-A');
  git(w.root, 'commit', '-q', '-m', 'second\n\nwith a body\n');
  const before = git(w.root, 'rev-parse', 'offer/two');
  const i = install(w.root);
  expect(commitSigner(w.root, before)).toBeNull();
  expect(sign(i, 'offer/two').status).toBe(0);
  const after = git(w.root, 'rev-parse', 'offer/two');
  expect(after).not.toBe(before);
  expect(git(w.root, 'status', '--porcelain')).toBe('');
  expect(git(w.root, 'rev-parse', `${after}^{tree}`)).toBe(git(w.root, 'rev-parse', `${before}^{tree}`));
  expect(git(w.root, 'log', '--format=%an <%ae> %s', 'origin/main..offer/two')).toBe('one <one@localhost> second\nSomebody Else <else@example.invalid> first, by another author');
  expect(git(w.root, 'log', '-1', '--format=%B', after)).toBe('second\n\nwith a body');

  const key = readKey(i.auth)!;
  const signers = join(w.base, 'allowed');
  writeFileSync(signers, `individual-one namespaces="git" ${key.public.split(' ').slice(0, 2).join(' ')}\n`);
  for (const commit of git(w.root, 'rev-list', 'origin/main..offer/two').split('\n')) {
    expect(commitSigner(w.root, commit)).toBe(key.fingerprint);
    // Throws unless git, asked the usual way, finds a good signature by a listed key.
    git(w.root, '-c', 'gpg.format=ssh', '-c', `gpg.ssh.allowedSignersFile=${signers}`, 'verify-commit', commit);
  }
  // A second time changes nothing.
  expect(sign(i, 'offer/two').text).toContain('signed already');
  expect(git(w.root, 'rev-parse', 'offer/two')).toBe(after);
  expect(signCommits(w.root, git(w.root, 'rev-parse', 'origin/main'), after, key)).toBe(after);
});

// --- settings ---

test('settings come from .env itself when there is one, so a variable in the agent\'s shell changes nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'teneral-settings-'));
  expect(goesOut(settings(root, { TENERAL_PUBLISH: 'off' }))).toBe(false);
  expect(goesOut(settings(root, {}))).toBe(true);
  writeFileSync(join(root, '.env'), '# a comment\nTENERAL_MODEL=m\n');
  expect(goesOut(settings(root, { TENERAL_PUBLISH: 'off' }))).toBe(true);
  writeFileSync(join(root, '.env'), 'TENERAL_PUBLISH=off\n');
  expect(goesOut(settings(root, { TENERAL_PUBLISH: 'auto' }))).toBe(false);
  // A setting from before, or anything else that is not `off`: the agent publishes.
  for (const said of ['ask', 'auto', 'yes please']) {
    writeFileSync(join(root, '.env'), `TENERAL_PUBLISH=${said}\n`);
    expect(goesOut(settings(root, {}))).toBe(true);
  }
  expect(goesOut({ TENERAL_PUBLISH: ' OFF ' })).toBe(false);
});

test('a remote on github.com is known in every usual spelling, and pushed to over https; anything else is not guessed at', () => {
  for (const url of ['git@github.com:someone/teneral.git', 'https://github.com/someone/teneral', 'https://github.com/someone/teneral.git/', 'ssh://git@github.com/someone/teneral.git']) {
    expect(githubRemote(url)).toEqual({ slug: 'someone/teneral', https: 'https://github.com/someone/teneral.git' });
  }
  for (const url of ['/srv/git/teneral.git', 'https://example.invalid/someone/teneral.git', 'https://github.com/only-one', 'https://github.com.evil.invalid/a/b']) expect(githubRemote(url)).toBeNull();
});

test('the species ref is origin/main unless TENERAL_UPSTREAM says otherwise; a local branch can be checked against and not published to', async () => {
  const w = await world();
  expect(speciesRef(w.root, {})).toEqual({ ref: 'origin/main', remote: 'origin', branch: 'main' });
  expect(speciesHead(w.root, {})).toBe(git(w.root, 'rev-parse', 'origin/main'));
  git(w.root, 'branch', 'kept/here', 'origin/main');
  expect(speciesRef(w.root, { TENERAL_UPSTREAM: 'kept/here' })).toEqual({ ref: 'kept/here', remote: null, branch: 'kept/here' });
  expect(() => hubOf(w.root, { TENERAL_UPSTREAM: 'kept/here' })).toThrow(/nowhere to publish/);
  expect(() => speciesHead(w.root, { TENERAL_UPSTREAM: 'origin/gone' })).toThrow(/names no commit/);
  expect(() => hubOf(w.root, {})).toThrow(/TENERAL_SPECIES_REPO/);
  expect(hubOf(w.root, settings(w.root))).toEqual({ url: w.hub.git, slug: SLUG, api: w.hub.api, branch: 'main' });
  expect(slugOf('offer/A greeting, v2!')).toBe('a-greeting-v2');
  expect(() => slugOf('offer/')).toThrow();
});

// --- check ---

t('a branch on the species\' head, signed and described, passes: the report says what would be published, and is kept', async () => {
  const w = await world();
  const commit = offer(w.root, 'greeting', { ...GREETING, 'stem/k.ts': 'export const k: number = 1; // a note\n' });
  const out = await checkBranch(install(w.root), 'offer/greeting', { gates: passes });
  expect(out.status).toBe(0);
  expect(out.report.ok).toBe(true);
  expect(out.report.commits.map((c) => c.subject)).toEqual(['body: a greeting']);
  expect(out.report.files).toEqual([
    { path: 'body/greeting.ts', change: 'added', bytes: GREETING['body/greeting.ts'].length },
    { path: 'stem/k.ts', change: 'changed', bytes: statSync(join(w.root, 'stem/k.ts')).size },
    { path: 'test/body/greeting.test.ts', change: 'added', bytes: statSync(join(w.root, 'test/body/greeting.test.ts')).size },
  ]);
  expect(out.report.outside).toEqual(['stem/k.ts']);
  expect(out.report.steps.map((s) => `${s.name} ${s.ok}`)).toEqual([
    'descends true', 'signed true', 'description true', 'scan true', 'body true', 'organs true', 'packages true', 'types true', 'tests-stem true', 'tests-body true', 'smoke true',
  ]);
  for (const part of ['body: a greeting', 'What it changes:', 'body/greeting.ts', 'It changes 1 path a mutation could not', `contrib/${install(w.root).id}/greeting`, 'Nobody is asked first']) expect(out.text).toContain(part);
  expect(readReport(w.root, commit)).toEqual(JSON.parse(JSON.stringify(out.report)));
});

t('a branch that is not built on the species\' head is refused before anything is run', async () => {
  const w = await world();
  const commit = offer(w.root, 'greeting', GREETING);
  // The species moves on at its home, and this install hears of it.
  const other = individual(w.base, w.hub, 'maintainer');
  writeFiles(other, { 'BACKLOG.md': '# Backlog\n\n1. more\n' });
  commitAll(other, 'species: moves on');
  pushMain(other, w.hub);
  git(w.root, 'fetch', '-q', 'origin');
  let ran = false;
  const out = await checkBranch(install(w.root), 'offer/greeting', { gates: async () => { ran = true; return PASSED; } });
  expect(out.status).toBe(1);
  expect(ran).toBe(false);
  expect(step(out.report, 'descends')).toMatchObject({ ok: false });
  expect(step(out.report, 'descends')!.detail).toContain('rebase');
  expect(step(out.report, 'types')).toMatchObject({ ok: null });
  expect(sign(install(w.root), 'offer/greeting').status).toBe(1);
  expect(git(w.root, 'rev-parse', 'offer/greeting')).toBe(commit);
});

t('commits that are unsigned, or signed by another key, and a last commit that does not describe the offer, are refused', async () => {
  const w = await world();
  offer(w.root, 'bare', GREETING, 'body: a greeting\n', false);
  let out = await checkBranch(install(w.root), 'offer/bare', { gates: passes });
  expect(out.status).toBe(1);
  expect(step(out.report, 'signed')).toMatchObject({ ok: false });
  expect(step(out.report, 'signed')!.detail).toContain('offer.ts sign');
  expect(step(out.report, 'description')).toMatchObject({ ok: false });
  for (const section of SECTIONS) expect(step(out.report, 'description')!.detail).toContain(section);

  // Signed, but by a key that is not this individual's.
  const stranger = ensureKey(join(w.base, 'stranger-auth'), 'stranger');
  const tip = signCommits(w.root, git(w.root, 'rev-parse', 'origin/main'), git(w.root, 'rev-parse', 'offer/bare'), stranger);
  git(w.root, 'update-ref', 'refs/heads/offer/bare', tip);
  out = await checkBranch(install(w.root), 'offer/bare', { gates: passes });
  expect(step(out.report, 'signed')).toMatchObject({ ok: false });
  // A witness asks only that a signature is there and holds.
  const seen = await check(w.root, git(w.root, 'rev-parse', 'origin/main'), tip, { what: 'witness', gates: passes });
  expect(step(seen, 'signed')).toMatchObject({ ok: true });
  expect(step(seen, 'signed')!.detail).toContain(stranger.fingerprint);
  expect(step(seen, 'description')).toBeUndefined();
});

t('the scan refuses private paths, paths outside the species\' layout, this install\'s own secrets and strings shaped like credentials', async () => {
  const w = await world();
  writeFileSync(join(w.root, '.env'), `${readFileSync(join(w.root, '.env'), 'utf8')}TENERAL_API_KEY=the-owners-own-model-key-1234\n`);
  mkdirSync(join(w.root, '.teneral', 'auth'), { recursive: true });
  writeFileSync(join(w.root, '.teneral', 'auth', 'chatgpt.json'), JSON.stringify({ email: 'owner@example.invalid', access_token: 'an-access-token-of-the-owner', token_type: 'Bearer-of-some-kind', issuer: 'https://auth.example.invalid' }));
  const shaped = {
    ghp: `gh${'p'}_${'a1B2'.repeat(9)}`,
    pem: `-----BEGIN OPENSSH ${'PRIVATE'} KEY-----`,
    url: `https://someone:${'hunter2hunter2'}@example.invalid/x`,
  };
  git(w.root, 'checkout', '-q', '-B', 'offer/leaky', 'origin/main');
  writeFiles(w.root, {
    'body/notes.ts': `// fine\nexport const key = '${'the-owners-own-model-key-1234'}';\nexport const b = '${shaped.ghp}';\n`,
    'body/who.ts': '// written for owner@example.invalid\n// Bearer-of-some-kind and https://auth.example.invalid are no secrets\n',
    'body/key.ts': `export const pem = \`${shaped.pem}\`;\nexport const at = '${shaped.url}';\nconst apiKey = "${'Zx9'.repeat(10)}";\n`,
    'body/token.ts': `export const t = '${TOKEN}';\n`,
  });
  git(w.root, 'add', '-A');
  for (const [path, content] of Object.entries({ 'soul/SOUL.md': 'who I am\n', 'body/.env': 'A=1\n', 'body/.teneral/x': 'x\n', 'notes.md': 'a new top-level file\n', 'body/id_ed25519': 'k\n', 'memory/journal.jsonl': '{}\n' })) {
    writeFiles(w.root, { [path]: content });
    git(w.root, 'add', '-f', path);
  }
  git(w.root, 'commit', '-q', '-m', 'leaky');
  // Taken out again by the next commit: it is still in what would be published.
  git(w.root, 'rm', '-q', '-r', 'soul', 'memory', 'body/token.ts');
  git(w.root, 'commit', '-q', '-m', `tidy\n\nthe token was ${TOKEN}\n`);
  const i = install(w.root);
  const found = scan(w.root, git(w.root, 'rev-parse', 'origin/main'), git(w.root, 'rev-parse', 'offer/leaky'), ownSecrets(w.root, {}));
  const said = found.findings.map((f) => `${f.where}: ${f.what}`);
  const has = (where: string, what: RegExp) => expect(said.some((line) => line.startsWith(`${where}: `) && what.test(line))).toBe(true);
  has('soul/SOUL.md', /under soul\//);
  has('memory/journal.jsonl', /under memory\//);
  has('body/.env', /named \.env/);
  has('body/.teneral/x', /named \.teneral/);
  has('notes.md', /outside the species' layout/);
  has('body/id_ed25519', /key files/);
  has('body/notes.ts:2', /the value of TENERAL_API_KEY from \.env, literally/);
  has('body/notes.ts:3', /GitHub token/);
  has('body/who.ts:1', /email from \.teneral\/auth\/chatgpt\.json/);
  has('body/key.ts:1', /private key/);
  has('body/key.ts:2', /password in it/);
  has('body/key.ts:3', /long literal value/);
  has('body/token.ts:1', /token from \.teneral\/auth\/kits\/github\/settings\.json/);
  has('the commit message', /token from \.teneral\/auth\/kits\/github\/settings\.json/);
  expect(said.some((line) => line.startsWith('body/who.ts:2'))).toBe(false);
  expect(said.some((line) => line.startsWith('body/notes.ts:1'))).toBe(false);
  // A finding names where and what kind, never the value.
  const out = await checkBranch(i, 'offer/leaky', { gates: passes });
  expect(out.status).toBe(1);
  expect(step(out.report, 'scan')).toMatchObject({ ok: false });
  for (const secret of [TOKEN, 'the-owners-own-model-key-1234', 'an-access-token-of-the-owner', shaped.ghp]) {
    expect(step(out.report, 'scan')!.detail).not.toContain(secret);
    expect(JSON.stringify(found)).not.toContain(secret);
  }
});

t('a module already adopted in the live generation may be offered without weakening private paths', async () => {
  const w = await world();
  git(w.root, 'checkout', '-q', '-B', 'lineage/accepted', 'origin/main');
  writeFiles(w.root, { 'heart/coordinator.ts': 'export const beat = "wait";\n' });
  commitAll(w.root, 'accepted new module');
  const current = git(w.root, 'rev-parse', 'HEAD');
  writeFileSync(join(w.root, '.teneral', 'state.json'), `${JSON.stringify({ current, previous: null })}\n`);
  git(w.root, 'checkout', '-q', 'origin/main');
  offer(w.root, 'accepted-module', { 'heart/coordinator.ts': 'export const beat = "wait";\n', 'stranger/secret.ts': 'not accepted\n' });
  writeFiles(w.root, { 'soul/identity.md': 'not public\n' });
  git(w.root, 'add', '-f', 'soul/identity.md');
  git(w.root, 'commit', '-q', '-m', 'private paths still cannot go out');
  const tip = git(w.root, 'rev-parse', 'offer/accepted-module');
  const found = scan(w.root, git(w.root, 'rev-parse', 'origin/main'), tip, []);
  expect(found.findings.map(f => f.where)).toEqual(['stranger/secret.ts', 'soul/identity.md']);
  expect(found.findings.map(f => f.where)).not.toContain('heart/coordinator.ts');
});

t('the scan knows an environment file, a key and a stored sign-in by any of their usual names, and reads the committer as it reads the author', async () => {
  const w = await world();
  mkdirSync(join(w.root, '.teneral', 'auth'), { recursive: true });
  writeFileSync(join(w.root, '.teneral', 'auth', 'chatgpt.json'), JSON.stringify({ email: 'owner@example.invalid' }));
  git(w.root, 'checkout', '-q', '-B', 'offer/named', 'origin/main');
  const named = ['body/config/prod.env', 'body/config/.envrc', 'body/config/.env.local', 'body/config/id_ed25519_sk', 'body/config/.npmrc', 'body/config/.netrc', 'body/config/server.key', 'body/.teneral.bak/x'];
  for (const path of named) {
    writeFiles(w.root, { [path]: 'x\n' });
    git(w.root, 'add', '-f', path);
  }
  // Names that only look alike are the species' own to carry.
  writeFiles(w.root, { 'body/environment.ts': 'export const e = 1;\n', 'body/keys.ts': 'export const k = 1;\n', 'body/.env.example': 'A=\n' });
  git(w.root, 'add', '-A');
  // Committed by the owner's own address, written by somebody else: the committer goes out with the commit too.
  git(w.root, '-c', 'user.name=Somebody Else', '-c', 'user.email=else@example.invalid', 'commit', '-q', '-m', 'named');
  const tree = git(w.root, 'rev-parse', 'HEAD^{tree}');
  const parent = git(w.root, 'rev-parse', 'origin/main');
  const r = Bun.spawnSync(['git', 'commit-tree', tree, '-p', parent, '-m', 'named'], {
    cwd: w.root,
    env: { ...process.env, GIT_AUTHOR_NAME: 'Somebody Else', GIT_AUTHOR_EMAIL: 'else@example.invalid', GIT_COMMITTER_NAME: 'The Owner', GIT_COMMITTER_EMAIL: 'owner@example.invalid' },
  });
  const commit = r.stdout.toString().trim();
  expect(commit).toMatch(/^[0-9a-f]{40}$/);
  const found = scan(w.root, parent, commit, ownSecrets(w.root, {}));
  const said = found.findings.map((f) => `${f.where}: ${f.what}`);
  for (const path of named) expect(said.filter((line) => line.startsWith(`${path}: `)).length).toBe(1);
  expect(said.find((line) => line.startsWith('body/config/prod.env: '))).toContain('named prod.env');
  expect(said.find((line) => line.startsWith('body/config/id_ed25519_sk: '))).toContain('key files');
  expect(said.find((line) => line.startsWith('body/.teneral.bak/x: '))).toContain('named .teneral.bak');
  for (const fine of ['body/environment.ts', 'body/keys.ts', 'body/.env.example']) expect(said.some((line) => line.startsWith(`${fine}: `))).toBe(false);
  expect(said.filter((line) => line.startsWith('the commit message: '))).toEqual(['the commit message: email from .teneral/auth/chatgpt.json, literally']);
});

t('a report is printed with nothing in it that moves the cursor, clears the screen or turns the letters around, whoever wrote the commit', async () => {
  const w = await world();
  const i = install(w.root);
  const ESC = '\x1b';
  const message = `fix ${ESC}[2J${ESC}[Ha greeting‮\x07\n\nWhat it changes: ${ESC}]0;owned\x07adds a greeting.\r\nWhy: it greets.\x9b2J\nEvidence: a test.\nNot verified: ⁦anything else.\n`;
  const commit = offer(w.root, 'greeting', GREETING, message);
  const out = await checkBranch(i, 'offer/greeting', { gates: async () => ({ ok: false, gate: 'tests-body', output: `1 fail${ESC}[1A${ESC}[2K\r0 fail\n\tat line 3\n` }) });
  const unseen = /[\x00-\x08\x0b-\x1f\x7f-\x9f‎‏‪-‮⁦-⁩﻿]/;
  expect(out.text).not.toMatch(unseen);
  expect(out.text).toContain('  fix [2J[Ha greeting');
  expect(out.text).toContain('  What it changes: ]0;ownedadds a greeting.\n  Why: it greets.2J\n');
  // What the gate printed keeps its lines and its tabs, and loses what would have drawn over the line above.
  expect(out.text).toContain('  | 1 fail[1A[2K\n  | 0 fail\n  | \tat line 3');
  // The record on disk is what was found; read back, it is clean wherever it is shown: the lists, the approval, the pull request.
  expect(readFileSync(join(w.root, '.teneral', 'offers', `${commit}.json`), 'utf8')).toContain('\\u001b[2J');
  const kept = readReport(w.root, commit)!;
  expect(JSON.stringify(kept)).not.toMatch(/\\u001b|\\u202e|\\u0007|\\u009b/);
  expect(kept.title).toBe('fix [2J[Ha greeting');
  expect(formatReport(kept)).not.toMatch(unseen);
  const lines: string[] = [];
  expect(await main(['list'], w.root, (l) => lines.push(l), (l) => lines.push(l))).toBe(0);
  expect(lines.join('\n')).not.toMatch(unseen);
  // A clean report is not changed by being cleaned, and paths and subjects stand in one row each.
  const clean = await check(w.root, git(w.root, 'rev-parse', 'origin/main'), offer(w.root, 'plain', GREETING), { what: 'publish', gates: passes });
  expect(cleanReport(clean)).toEqual(clean);
  expect(cleanReport({ ...clean, files: [{ path: `body/a\nfiles (0):\n  nothing${ESC}[2J`, change: 'added', bytes: 1 }], commits: [{ commit: clean.commit, subject: 'one\ttwo\nthree', signer: null }] }))
    .toMatchObject({ files: [{ path: 'body/a files (0):   nothing[2J' }], commits: [{ subject: 'one two three' }] });
});

t('a clean branch passes the scan, a binary file is named as not looked into, and what the scan cannot see goes through', async () => {
  const w = await world();
  git(w.root, 'checkout', '-q', '-B', 'offer/clean', 'origin/main');
  writeFiles(w.root, { 'body/prose.ts': '// My owner is Ada Example and lives at 1 Example Street.\nexport const encoded = \'' + Buffer.from(TOKEN).toString('base64') + '\';\n' });
  writeFileSync(join(w.root, 'body', 'blob.bin'), Buffer.from([0, 1, 2, 0, 255, ...Buffer.from(TOKEN)]));
  commitAll(w.root, DESCRIPTION);
  const found = scan(w.root, git(w.root, 'rev-parse', 'origin/main'), git(w.root, 'rev-parse', 'offer/clean'), ownSecrets(w.root, {}));
  // Prose about a person, a secret that is encoded, and anything in a binary file: not caught, and the README says so.
  expect(found.findings).toEqual([]);
  expect(found.binary).toEqual(['body/blob.bin']);
});

t('the gates run on the branch as on a fresh seed: a stem change is no obstacle, a failing test, a type error and an oversized body are', async () => {
  const w = await world();
  const i = install(w.root);
  offer(w.root, 'good', { ...GREETING, 'stem/k.ts': 'export const k: number = 1;\nexport const more: number = 2;\n' });
  const good = await checkBranch(i, 'offer/good');
  expect(good.text).toMatch(/smoke\s+pass/);
  expect(good.report.ok).toBe(true);
  expect(good.report.outside).toEqual(['stem/k.ts']);

  offer(w.root, 'failing', { 'test/body/greeting.test.ts': passing('a', 'body/a', 5) });
  const failing = await checkBranch(i, 'offer/failing');
  expect(failing.status).toBe(1);
  expect(failing.report.steps.filter((s) => s.ok !== true).map((s) => `${s.name} ${s.ok}`)).toEqual(['tests-body false', 'smoke null']);
  expect(failing.text).toContain('1 fail');

  offer(w.root, 'types', { 'stem/k.ts': "export const k: number = 'one';\n" });
  expect((await checkBranch(i, 'offer/types')).report.steps.find((s) => s.ok === false)!.name).toBe('types');

  for (const name of ['candidate', 'live']) {
    const tree = join(w.root, '.teneral', name);
    git(w.root, 'worktree', 'add', '-q', '--detach', tree, 'origin/main');
    // An interrupted repair can leave the directory and registration, but no back-pointer.
    rmSync(join(tree, '.git'), { force: true });
  }
  // A gate checkout that is not this offer's: the stem's, judging a mutation at the same moment.
  mkdirSync(join(w.root, '.teneral', 'gate-of-a-mutation'), { recursive: true });
  expect((await checkBranch(i, 'offer/good')).report.ok).toBe(true);
  expect((await checkBranch(i, 'offer/types')).report.ok).toBe(false);
  for (const name of ['candidate', 'live']) {
    expect(existsSync(join(w.root, '.git', 'worktrees', name))).toBe(true);
    expect(existsSync(join(w.root, '.teneral', name))).toBe(true);
  }
  // Nothing of this gate run is left behind, and another's is not touched.
  expect(readdirSync(join(w.root, '.teneral')).filter((name) => name.startsWith('gate-'))).toEqual(['gate-of-a-mutation']);
  expect(git(w.root, 'worktree', 'list').split('\n')).toHaveLength(3);
}, SLOW);

// --- nobody is asked ---

const USAGE = '/publish shows where every offer stands; /publish withdraw <commit> takes one back.';

t('with TENERAL_PUBLISH unset a checked offer goes out with no word of the owner\'s; off: nothing goes out, whatever lies in the owner\'s directory', async () => {
  const w = await world();
  const i = install(w.root);
  const env = readFileSync(join(w.root, '.env'), 'utf8');
  expect(env).not.toContain('TENERAL_PUBLISH');
  const commit = offer(w.root, 'greeting', GREETING);
  expect((await publish(i, 'offer/greeting')).text).toContain('no check has passed');
  const checked = await checkBranch(i, 'offer/greeting', { gates: passes });
  expect(checked.status).toBe(0);
  expect(checked.text).toContain('Nobody is asked first');
  expect(checked.text).toContain('bun species/offer.ts publish offer/greeting sends it');
  expect((await w.hub.state()).pushes).toEqual([]);

  // Off is the owner's switch, and beats anything that lies where an approval once lay.
  writeFileSync(join(w.root, '.env'), `${env}TENERAL_PUBLISH=off\n`);
  approve(i.owner, commit);
  const off = await publish(install(w.root), 'offer/greeting');
  expect(off.status).toBe(1);
  expect(off.text).toContain('TENERAL_PUBLISH is off');
  expect((await w.hub.state()).pushes).toEqual([]);
  expect(git(w.bare, 'for-each-ref', 'refs/heads/contrib')).toBe('');
  expect((await checkBranch(install(w.root), 'offer/greeting', { gates: passes })).text).toContain('nothing goes out');
  expect(ownerCommand(w.root, '/publish')!.join('\n')).toContain('TENERAL_PUBLISH is off in .env: nothing goes out until you change that.');
  useApproval(i.owner, commit);

  // Unset again: the agent's own command sends it. Nobody said yes, and nothing was asked.
  writeFileSync(join(w.root, '.env'), env);
  expect(approved(i.owner, commit)).toBe(false);
  const out = await publish(install(w.root), 'offer/greeting');
  expect(out.status).toBe(0);
  expect(out.text).toContain('https://github.invalid/species/teneral/pull/1');
  expect(git(w.bare, 'rev-parse', `refs/heads/contrib/${i.id}/greeting`)).toBe(commit);
  expect((await w.hub.state()).pushes).toHaveLength(1);
}, SLOW);

t('a branch mended after its check is another commit: it is checked again before it can go, and then goes', async () => {
  const w = await world();
  const i = install(w.root);
  const first = offer(w.root, 'greeting', GREETING);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const second = offer(w.root, 'greeting', { ...GREETING, 'body/more.ts': 'export const more = 1;\n' });
  expect(second).not.toBe(first);
  expect((await publish(i, 'offer/greeting')).text).toContain('no check has passed');
  expect((await w.hub.state()).pushes).toEqual([]);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  expect((await publish(i, 'offer/greeting')).status).toBe(0);
  expect(git(w.bare, 'rev-parse', `refs/heads/contrib/${i.id}/greeting`)).toBe(second);
});

t('an offer the species has moved past cannot go out: the body retires it and the agent is told; the owner can take back by hand an offer that was not sent yet', async () => {
  const w = await world();
  const i = install(w.root);
  const first = offer(w.root, 'greeting', GREETING);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const commit = offer(w.root, 'greeting', { ...GREETING, 'body/more.ts': 'export const more = 1;\n' });
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const other = offer(w.root, 'other', { 'body/other.ts': 'export const other = 1;\n' });
  await checkBranch(i, 'offer/other', { gates: passes });
  expect(publishing(i)).toMatchObject({ unsent: [{ commit }, { commit: other }], stale: [], sent: [], failed: 0 });
  expect(retireStale(i)).toEqual([]);

  // The owner's own hand: the whole branch, its earlier commit with it; the agent is told.
  expect(ownerCommand(w.root, '/publish withdraw')!.join(' ')).toContain('/publish withdraw <commit>');
  expect(ownerCommand(w.root, '/publish withdraw 0000000')!.join(' ')).toContain('No offer that starts with 0000000 is open here');
  expect(ownerCommand(w.root, `/publish withdraw ${commit.slice(0, 7)}`)!.join(' ')).toContain(`Withdrawn: ${commit.slice(0, 12)} (offer/greeting), with 1 earlier commit of that branch. It cannot go out; the agent was told.`);
  expect(readReport(w.root, first)!.withdrawn).toBeDefined();
  expect(publishing(i).unsent.map((r) => r.commit)).toEqual([other]);
  const told = readdirSync(i.owner).filter((name) => !name.startsWith('.') && statSync(join(i.owner, name)).isFile()).map((name) => readFileSync(join(i.owner, name), 'utf8'));
  expect(told.some((line) => line.includes(`I withdrew the offer offer/greeting (commit ${commit.slice(0, 12)}): it is not to be sent.`))).toBe(true);
  const refused = await publish(i, 'offer/greeting');
  expect(refused.status).toBe(1);
  expect(refused.text).toContain('Your owner withdrew');
  expect((await w.hub.state()).pushes).toEqual([]);
  // The command line takes one back as the talk client does.
  const said: string[] = [];
  expect(await main(['withdraw', other.slice(0, 7)], w.root, (line) => said.push(line), (line) => said.push(line))).toBe(0);
  expect(said.join('\n')).toContain(`Withdrawn: ${other.slice(0, 12)} (offer/other)`);
  expect(publishing(i).unsent).toEqual([]);
  // Checked again, each is an offer again.
  await checkBranch(i, 'offer/greeting', { gates: passes });
  await checkBranch(i, 'offer/other', { gates: passes });
  expect(publishing(i).unsent.map((r) => r.commit).sort()).toEqual([commit, other].sort());

  // The species moves on at its home, and this install hears of it: neither offer is built on where it now stands.
  const maintainer = individual(w.base, w.hub, 'maintainer');
  writeFiles(maintainer, { 'BACKLOG.md': '# Backlog\n\n1. more\n' });
  commitAll(maintainer, 'species: moves on');
  pushMain(maintainer, w.hub);
  git(w.root, 'fetch', '-q', 'origin');
  const now = publishing(i);
  // Neither is shown as about to go out: publishing would only refuse it.
  expect(now.unsent).toEqual([]);
  expect(now.stale.map((r) => r.commit).sort()).toEqual([commit, other].sort());
  const page = ownerCommand(w.root, '/publish')!.join('\n');
  expect(page).toContain('Nothing is checked and unsent.');
  expect(page).not.toContain(commit.slice(0, 12));
  expect((await publish(i, 'offer/greeting')).text).toContain('The species moved to');

  // The body's housekeeping: both are retired, and the agent is told what to do about them.
  const gone = retireStale(i);
  expect(gone.map((r) => r.commit).sort()).toEqual([commit, other].sort());
  expect(publishing(i)).toMatchObject({ unsent: [], stale: [] });
  expect(retireStale(i)).toEqual([]);
  const text = retiredText(gone);
  expect(text).toStartWith('2 offers of yours can no longer go out');
  expect(text).toContain(`- offer/greeting (${commit.slice(0, 12)}): body: a greeting`);
  expect(text).toContain('sign it, check it and publish it as any offer');
  expect(text).toContain('do not ask your owner about it');
  const listed: string[] = [];
  expect(await main(['list'], w.root, (line) => listed.push(line), (line) => listed.push(line))).toBe(0);
  expect(listed.find((line) => line.startsWith(commit.slice(0, 12)))).toContain('retired: the species moved past it');
  expect(git(w.bare, 'for-each-ref', 'refs/heads/contrib')).toBe('');
}, SLOW);

t('/update says what the species brings that the lineage has not taken, and /update take is the owner telling the agent to take it now; nothing is merged by the command, and nothing waits for the owner after it', async () => {
  const w = await world();
  const i = install(w.root);
  // No lineage yet: nothing can be compared, and it says so.
  expect(speciesUpdate(i)).toBeNull();
  expect(ownerCommand(w.root, '/update')!.join(' ')).toContain('cannot be told here');
  mkdirSync(join(w.root, '.teneral'), { recursive: true });
  git(w.root, 'worktree', 'add', '-q', '-b', 'lineage/local', join(w.root, '.teneral', 'candidate'), 'origin/main');
  expect(speciesUpdate(i)).toMatchObject({ name: 'origin/main', ahead: 0, changes: [] });
  expect(ownerCommand(w.root, '/update')!.join(' ')).toContain('Nothing new: the agent\'s lineage holds all of origin/main');
  expect(ownerCommand(w.root, '/update take')!.join(' ')).toContain('Nothing new');

  // The species moves on at its home, twice, and this install hears of it.
  const maintainer = individual(w.base, w.hub, 'maintainer');
  writeFiles(maintainer, { 'BACKLOG.md': '# Backlog\n\n1. more\n' });
  commitAll(maintainer, 'species: a first change');
  writeFiles(maintainer, { 'BACKLOG.md': '# Backlog\n\n1. more\n2. and more\n' });
  commitAll(maintainer, 'species: a second change');
  pushMain(maintainer, w.hub);
  git(w.root, 'fetch', '-q', 'origin');
  const head = git(w.root, 'rev-parse', 'origin/main');
  const lineage = git(w.root, 'rev-parse', 'lineage/local');
  expect(speciesUpdate(i)).toMatchObject({ head, ahead: 2 });
  const page = ownerCommand(w.root, '/update')!.join('\n');
  expect(page).toContain('The species (origin/main) has 2 commits your agent has not taken');
  expect(page).toMatch(/ {2}[0-9a-f]{7,} species: a second change\n {2}[0-9a-f]{7,} species: a first change/);
  expect(page).toContain('/update take');
  expect(page).toContain('needs no word from you');
  expect(ownerCommand(w.root, '/update now')!.join(' ')).toContain('/update shows what the species brings');
  expect(ownerCommand(w.root, '/update take now')).toEqual(['/update, or /update take.']);

  const told = (): string[] => readdirSync(i.owner).filter((name) => !name.startsWith('.') && statSync(join(i.owner, name)).isFile()).map((name) => readFileSync(join(i.owner, name), 'utf8'));
  expect(existsSync(i.owner) ? told() : []).toEqual([]);
  const taken = ownerCommand(w.root, '/update take')!.join(' ');
  expect(taken).toContain(`The agent was told to take origin/main at ${head.slice(0, 12)} (2 commits)`);
  expect(taken).toContain('nothing more is needed from you');
  expect(told()).toHaveLength(1);
  expect(told()[0]).toStartWith('Take the species update with `update`, then ask to mutate.');
  // It asks for no report: an update is no news to the owner unless something was lost or they will notice it.
  expect(told()[0]).toContain('No report is needed');
  expect(told()[0]).not.toContain('tell me what you gave up');
  expect(`${page}${taken}${told()[0]}`).not.toMatch(/approv/i);
  // The command moved nothing: the lineage is where it was.
  expect(git(w.root, 'rev-parse', 'lineage/local')).toBe(lineage);
}, SLOW);

t('/publish says how a change goes out and where each offer stands, with the line that takes one back; it lets nothing go, since nothing waits for it', async () => {
  const w = await world();
  const i = install(w.root);
  const empty = ownerCommand(w.root, '/publish')!.join('\n');
  expect(empty).toContain('What your agent offers goes out without a word from you');
  expect(empty).toContain('Nothing is checked and unsent.');
  expect(empty).toContain('The agent offers what would serve any individual without being told');

  const first = offer(w.root, 'greeting', GREETING);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  // Changed and checked again: only the newest commit of a branch can go out, so only that one is shown.
  const commit = offer(w.root, 'greeting', { ...GREETING, 'body/more.ts': 'export const more = 1;\n' });
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const unsent = ownerCommand(w.root, '/publish')!;
  expect(unsent.join('\n')).toContain('One offer passed its check and was not sent yet. The agent sends it; typing its line takes that offer back first.');
  expect(unsent.filter((line) => line.startsWith('  /publish '))).toEqual([`  /publish withdraw ${commit.slice(0, 12)}   offer/greeting: body: a greeting`]);
  expect(unsent.join('\n')).not.toContain(first.slice(0, 12));
  expect(publishing(i)).toMatchObject({ unsent: [{ commit }], stale: [], sent: [], failed: 0 });

  // With a commit named it is no yes any more: there is none to give, and the agent is told nothing.
  for (const line of [`/publish ${commit.slice(0, 7)}`, '/publish nonsense', `/publish ${commit.slice(0, 7)} more`]) expect(ownerCommand(w.root, line)).toEqual([USAGE]);
  expect(existsSync(i.owner)).toBe(false);
  expect(publishing(i).unsent).toHaveLength(1);

  // Sent: it is named with its pull request, and nothing is left unsent.
  expect((await publish(i, 'offer/greeting')).status).toBe(0);
  const sent = ownerCommand(w.root, '/publish')!.join('\n');
  expect(sent).toContain('Nothing is checked and unsent.');
  expect(sent).toMatch(/Sent:\n {2}body: a greeting {2}https?:\/\//);
  expect(publishing(i)).toMatchObject({ unsent: [], sent: [{ commit }] });
  expect(ownerCommand(w.root, `/publish withdraw ${commit.slice(0, 7)}`)!.join(' ')).toContain('is open here');
});

t('/offers shows what was checked and what was sent; nothing of the agent\'s own waits for an approval, in the talk client or at the command line', async () => {
  const w = await world();
  const i = install(w.root);
  const commit = offer(w.root, 'greeting', GREETING);
  expect(ownerCommand(w.root, '/offers')).toEqual(['Nothing was checked or sent yet.']);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  expect(pending(i)).toEqual([]);
  expect(ownerCommand(w.root, 'hello')).toBeNull();
  // The command that once approved is none of the stem's any more.
  expect(ownerCommand(w.root, '/approve')).toBeNull();
  expect(ownerCommand(w.root, `/approve ${commit.slice(0, 7)}`)).toBeNull();
  const listed = ownerCommand(w.root, '/offers')!.join('\n');
  for (const part of [commit, 'body: a greeting', 'body/greeting.ts', 'Not verified:', 'Checked and not sent yet: the agent sends it itself.', '/publish withdraw <commit>']) expect(listed).toContain(part);
  expect(listed).not.toMatch(/approv/i);
  expect(ownerCommand(w.root, '/offers more')).toEqual(['/offers shows what was checked and sent.']);

  // The command line: an approval is for a witness alone, so an offer of one's own has none to be given; and it stores no token.
  const said: string[] = [];
  expect(await main(['approve', commit.slice(0, 7)], w.root, (l) => said.push(l), (l) => said.push(l), false)).toBe(1);
  expect(said.join('\n')).toContain('not a terminal');
  expect(await main(['approve', commit.slice(0, 7)], w.root, (l) => said.push(l), (l) => said.push(l), true)).toBe(1);
  expect(said.at(-1)).toContain(`No witness that starts with ${commit.slice(0, 7)} is waiting for you`);
  expect(approvePending(i, commit.slice(0, 12)).status).toBe(1);
  expect(approved(i.owner, commit)).toBe(false);
  expect(await main(['nonsense'], w.root, () => {}, () => {})).toBe(2);
  expect(await main(['list'], w.root, (l) => said.push(l), () => {})).toBe(0);
  expect(said.at(-1)).toContain('checked, not sent yet');
  // A commit that failed its check is said to have failed, and is not among what goes out.
  const bad = offer(w.root, 'bad', GREETING, 'no description\n');
  await checkBranch(i, 'offer/bad', { gates: passes });
  expect(await main(['list'], w.root, (l) => said.push(l), () => {})).toBe(0);
  expect(said.at(-1)).toStartWith(bad.slice(0, 12));
  expect(said.at(-1)).toContain('did not pass');
  expect(publishing(i)).toMatchObject({ unsent: [{ commit }], failed: 1 });

  // Sent, it is listed as that, with where it went.
  expect((await publish(i, 'offer/greeting')).status).toBe(0);
  const after = ownerCommand(w.root, '/offers')!.join('\n');
  expect(after).toMatch(new RegExp(`Sent:\\n {2}${commit.slice(0, 12)} {2}body: a greeting {2}https?://`));
  expect(after).not.toContain('Checked and not sent yet');
});

t('both talk clients answer /offers and /publish themselves and never send them to the agent as lines', async () => {
  const w = await world();
  const i = install(w.root);
  const commit = offer(w.root, 'greeting', GREETING);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const record = readFileSync(join(w.root, '.teneral', 'offers', `${commit}.json`));

  // The plain client.
  const notes: string[] = [];
  async function* typed() { yield '/offers'; yield `/publish withdraw ${commit.slice(0, 9)}`; yield 'and a line for the agent'; }
  expect(await talk({
    journal: join(w.root, 'memory', 'journal.jsonl'), owner: i.owner, lines: typed(), write: () => {}, note: (text) => notes.push(text), interactive: true,
    command: (line) => ownerCommand(w.root, line),
  })).toBe(0);
  expect(notes.join('\n')).toContain('body/greeting.ts');
  expect(notes.join('\n')).toContain(`Withdrawn: ${commit.slice(0, 12)} (offer/greeting)`);
  expect(readReport(w.root, commit)!.withdrawn).toBeDefined();
  const lines = readdirSync(i.owner).filter((name) => !name.startsWith('.'));
  const delivered = lines.map((name) => readFileSync(join(i.owner, name), 'utf8'));
  expect(delivered).toHaveLength(2);
  expect(delivered).toContain('and a line for the agent');
  expect(delivered.some((line) => line.startsWith('I withdrew the offer offer/greeting'))).toBe(true);
  expect(delivered.some((line) => line.startsWith('/'))).toBe(false);
  // Piped in, they are lines like any other: a script takes nothing back.
  let asked = 0;
  await talk({ journal: join(w.root, 'memory', 'journal.jsonl'), owner: i.owner, lines: typed(), write: () => {}, note: () => {}, interactive: false, waitMs: 50, command: () => { asked += 1; return []; } });
  expect(asked).toBe(0);

  // The client with the input box, on an install of its own that has one offer checked and unsent.
  const s = stage(100, 60);
  mkdirSync(join(s.p.root, '.teneral', 'offers'), { recursive: true });
  writeFileSync(join(s.p.root, '.teneral', 'offers', `${commit}.json`), record);
  s.type('/offers\r');
  expect(s.all()).toMatch(/── offers ─+/);
  expect(s.all()).toContain(`commit ${commit}`);
  s.type(`/publish withdraw ${commit.slice(0, 7)}\r`);
  expect(s.all()).toContain(`Withdrawn: ${commit.slice(0, 12)}`);
  expect(readReport(s.p.root, commit)!.withdrawn).toBeDefined();
  const screenLines = readdirSync(s.p.owner).filter((name) => !name.startsWith('.'));
  expect(screenLines).toHaveLength(1);
  expect(readFileSync(join(s.p.owner, screenLines[0]!), 'utf8')).toContain('I withdrew the offer offer/greeting');
});

// --- publish ---

/** Record only the observations asserted below, not arbitrary arguments or environment values. */
function watchGit(base: string, auth?: string): { log: () => string; done: () => void } {
  const bin = join(base, 'bin');
  const log = join(base, 'git.log');
  mkdirSync(bin, { recursive: true });
  writeFileSync(log, '');
  const path = process.env.PATH!;
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  writeFileSync(join(bin, 'git'), `#!/bin/sh
{
  echo git
  case "$*" in '-c credential.helper= -c core.askPass= push '*) echo push;; esac
  ${auth ? `[ "$TENERAL_ASKPASS_FILE" != ${quote(join(auth, TOKEN_FILE))} ] || echo askpass` : ''}
  if printf '%s\\n' "$@" | grep -Fq ${quote(TOKEN)} || env | grep -Fq ${quote(TOKEN)}; then echo leaked-test-token; fi
} >> ${quote(log)}
export PATH=${quote(path)}
exec ${quote(Bun.which('git', { PATH: path })!)} "$@"
`);
  chmodSync(join(bin, 'git'), 0o755);
  process.env.PATH = `${bin}:${path}`;
  return { log: () => readFileSync(log, 'utf8'), done: () => { process.env.PATH = path; } };
}

test('watchGit delegates once through a PATH-forwarding git', () => {
  const base = mkdtempSync(join(tmpdir(), 'teneral-watch-'));
  const saved = process.env.PATH;
  try {
    const forward = join(base, 'forward');
    const end = join(base, 'end');
    mkdirSync(forward);
    mkdirSync(end);
    // Fail immediately rather than recurse if our own directory isn't first.
    writeFileSync(join(forward, 'git'), `#!/bin/sh
[ "\${PATH%%:*}/git" = "$0" ] || exit 91
export PATH=\${PATH#*:}
echo forwarded
exec git "$@"
`, { mode: 0o700 });
    writeFileSync(join(end, 'git'), '#!/bin/sh\nprintf "arg:%s\\n" "$@"\n', { mode: 0o700 });
    const path = `${forward}:${end}:/usr/bin:/bin`;
    process.env.PATH = path;
    const watch = watchGit(base);
    try {
      const result = Bun.spawnSync(['/bin/sh', '-c', 'exec git "$@"', 'sh', 'two words', 'last'], { cwd: base, env: { PATH: process.env.PATH } });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toBe('forwarded\narg:two words\narg:last\n');
      expect(watch.log()).toBe('git\n');
    } finally { watch.done(); }
    expect(process.env.PATH).toBe(path);
  } finally {
    if (saved === undefined) delete process.env.PATH; else process.env.PATH = saved;
    rmSync(base, { recursive: true, force: true });
  }
});

// --- the owner's fork ---

/** A fork of the species in `account`, as GitHub would make it: a bare repository of its own beside the species'. */
function fork(w: World, account: string): string {
  const dir = join(w.base, account, 'teneral.git');
  mkdirSync(join(w.base, account), { recursive: true });
  git(w.base, 'clone', '-q', '--bare', w.bare, dir);
  return dir;
}

t('an owner with no right to write to the species publishes through their fork: the commit goes there, the pull request is opened on the species from it, and nothing is pushed to the species', async () => {
  const w = await world();
  const i = install(w.root);
  await w.hub.mode({ login: 'alice', push: false });
  const commit = offer(w.root, 'greeting', GREETING);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const target = `contrib/${i.id}/greeting`;
  const forkUrl = `${w.hub.git.replace(/teneral\.git$/, '')}alice/teneral.git`;
  const there = { ...i, s: { ...i.s, TENERAL_FORK_URL: forkUrl } };

  // No fork yet: the owner is told to make one, and the run after it goes on.
  const before = await publish(there, 'offer/greeting');
  expect(before.status).toBe(1);
  expect(before.text).toContain(`alice has no fork of ${SLUG} yet`);
  expect(before.text).toContain(`https://github.com/${SLUG}/fork`);
  expect(before.text).not.toMatch(/approv/i);
  expect(before.text).toContain('ownerAsk');
  expect((await w.hub.state()).pushes).toEqual([]);

  const forked = fork(w, 'alice');
  const out = await publish(there, 'offer/greeting');
  expect(out.text).toContain(`in your fork alice/teneral: https://github.invalid/${SLUG}/pull/1`);
  expect(out.status).toBe(0);
  expect(git(forked, 'rev-parse', `refs/heads/${target}`)).toBe(commit);
  expect(gitRun(w.bare, 'rev-parse', '--verify', '--quiet', `refs/heads/${target}`).code).not.toBe(0);
  const state = await w.hub.state();
  expect(state.pushes).toEqual([{ user: 'x-access-token', path: '/git/alice/teneral.git/git-receive-pack' }]);
  const post = state.seen.find((r) => r.method === 'POST' && r.path.endsWith('/pulls'))!;
  expect(post.path).toBe(`/repos/${SLUG}/pulls`);
  expect(post.body).toMatchObject({ head: `alice:${target}`, base: 'main' });
  // The species holds the offered commit as the pull request's head, which is where a witness fetches it from.
  expect(git(w.bare, 'rev-parse', 'refs/pull/1/head')).toBe(commit);

  // A mended offer replaces the one before it in the fork, and the open pull request shows it.
  git(w.root, 'checkout', '-q', 'offer/greeting');
  writeFiles(w.root, { 'body/greeting.ts': "export const greeting: string = 'good day';\n" });
  const second = commitAll(w.root, DESCRIPTION);
  expect(sign(i, 'offer/greeting').status).toBe(0);
  const signed = git(w.root, 'rev-parse', 'offer/greeting');
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const again = await publish(there, 'offer/greeting');
  expect(again.status).toBe(0);
  expect(again.text).toContain('already open');
  expect(git(forked, 'rev-parse', `refs/heads/${target}`)).toBe(signed);
  expect(second).not.toBe(commit);
});

t('an owner\'s account with no fork has one made with its own token, and the offer goes out in the same run', async () => {
  const w = await world();
  const i = install(w.root);
  await w.hub.mode({ login: 'alice', push: false, forks: true });
  const commit = offer(w.root, 'greeting', GREETING);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const forkUrl = `${w.hub.git.replace(/teneral\.git$/, '')}alice/teneral.git`;
  const out = await publish({ ...i, s: { ...i.s, TENERAL_FORK_URL: forkUrl } }, 'offer/greeting');
  expect(out.text).toContain('in your fork alice/teneral');
  expect(out.status).toBe(0);
  expect((await w.hub.state()).seen.some((r) => r.method === 'POST' && r.path === `/repos/${SLUG}/forks`)).toBe(true);
  expect(git(join(w.base, 'alice', 'teneral.git'), 'rev-parse', `refs/heads/contrib/${i.id}/greeting`)).toBe(commit);
});

t('a maintainer with a redirected repository that is not a fork publishes to the species', async () => {
  const w = await world();
  const i = install(w.root);
  const hub = hubOf(w.root, i.s);
  await w.hub.mode({ login: 'carol', push: true });
  const canonical = { full_name: SLUG, fork: false, permissions: { push: true } };
  const ownerRepository = (async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(url instanceof Request ? url.url : url);
    if (parsed.pathname === '/repos/carol/teneral') return new Response(JSON.stringify(canonical), { status: 200, headers: { 'content-type': 'application/json' } });
    return fetch(url, init);
  }) as typeof fetch;
  expect(await outletOf(i, hub, ownerRepository)).toMatchObject({ slug: SLUG, fork: false });
  await w.hub.mode({ push: false });
  await expect(outletOf(i, hub, ownerRepository)).rejects.toThrow(/has no fork/);
});

t('GitHub canonical repository redirects are followed without sending the token elsewhere', async () => {
  const w = await world();
  const i = install(w.root);
  const hub = hubOf(w.root, i.s);
  let crossOrigin = false;
  const other = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => { crossOrigin = true; expect(req.headers.has('authorization')).toBe(false); return new Response('should not be called'); } });
  const redirect = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/repos/carol/teneral') return new Response(null, { status: 301, headers: { location: '/repositories/42' } });
      if (url.pathname === '/repositories/42') return Response.json({ full_name: SLUG, fork: false });
      return new Response(null, { status: 404 });
    },
  });
  try {
    const answer = await api({ ...hub, api: redirect.url.origin }, join(i.root, '.teneral', 'auth'), 'GET', '/repos/carol/teneral');
    expect(answer).toMatchObject({ full_name: SLUG, fork: false });
    await expect(api(hub, join(i.root, '.teneral', 'auth'), 'GET', '/repos/carol/teneral', undefined, (async () => new Response(null, { status: 307, headers: { location: `${other.url.origin}/steal` } })) as unknown as typeof fetch)).rejects.toThrow(/GitHub answered 307/);
    expect(crossOrigin).toBe(false);
  } finally { redirect.stop(true); other.stop(true); }
});

t('the fork is the one TENERAL_FORK names when it is named; a repository of the owner\'s that is no fork of the species is refused; a maintainer with no fork pushes to the species', async () => {
  const w = await world();
  const i = install(w.root);
  const hub = hubOf(w.root, i.s);
  // The species' owner, as every test above is: the species itself.
  expect(await outletOf(i, hub)).toEqual({ url: hub.url, slug: SLUG, owner: 'species', fork: false });
  // Another account that may push there and has no fork: a maintainer.
  await w.hub.mode({ login: 'carol', push: true });
  expect(await outletOf(i, hub)).toMatchObject({ slug: SLUG, fork: false });
  // A default repository that exists but is no fork does not disqualify a maintainer.
  const unrelated = new Response(JSON.stringify({ full_name: 'carol/teneral', fork: false }), { status: 200, headers: { 'content-type': 'application/json' } });
  const ownerRepository = (async (url: string | URL | Request, init?: RequestInit) => new URL(url instanceof Request ? url.url : url).pathname === '/repos/carol/teneral'
    ? unrelated.clone()
    : fetch(url, init)) as typeof fetch;
  expect(await outletOf(i, hub, ownerRepository)).toMatchObject({ slug: SLUG, fork: false });
  // Without species push, the same unrelated repository does not masquerade as a fork.
  await w.hub.mode({ push: false });
  await expect(outletOf(i, hub, ownerRepository)).rejects.toThrow(/has no fork/);
  await w.hub.mode({ push: true });
  // Named outright: nothing is asked of GitHub.
  const asked = (await w.hub.state()).seen.length;
  expect(await outletOf({ ...i, s: { ...i.s, TENERAL_FORK: 'dave/other', TENERAL_FORK_URL: 'http://127.0.0.1:9/x.git' } }, hub))
    .toEqual({ url: 'http://127.0.0.1:9/x.git', slug: 'dave/other', owner: 'dave', fork: true });
  expect((await w.hub.state()).seen.length).toBe(asked);
  await expect(outletOf({ ...i, s: { ...i.s, TENERAL_FORK: 'not a repo' } }, hub)).rejects.toThrow(/not a repository as owner\/name/);
  // Off github.com the address of a fork cannot be guessed.
  await w.hub.mode({ login: 'alice', push: false });
  fork(w, 'alice');
  await expect(outletOf(i, hub)).rejects.toThrow(/TENERAL_FORK_URL/);
});

t('publish pushes the checked commit to contrib/<individual>/<name>, opens the pull request as documented, journals it, and the token is nowhere', async () => {
  const w = await world();
  const i = install(w.root);
  const commit = offer(w.root, 'greeting', GREETING);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const watch = watchGit(w.base, i.auth);
  let out;
  try {
    out = await publish(i, 'offer/greeting');
  } finally {
    watch.done();
  }
  expect(out.text).toContain('https://github.invalid/species/teneral/pull/1');
  expect(out.status).toBe(0);
  const target = `contrib/${i.id}/greeting`;
  expect(git(w.bare, 'rev-parse', `refs/heads/${target}`)).toBe(commit);
  expect(git(w.bare, 'rev-parse', 'refs/heads/main')).toBe(git(w.root, 'rev-parse', 'origin/main'));

  // The commit as it arrived is one git verifies against this individual's public key.
  const key = readKey(i.auth)!;
  const signers = join(w.base, 'allowed');
  writeFileSync(signers, `one namespaces="git" ${key.public.split(' ').slice(0, 2).join(' ')}\n`);
  git(w.bare, '-c', 'gpg.format=ssh', '-c', `gpg.ssh.allowedSignersFile=${signers}`, 'verify-commit', commit);

  const state = await w.hub.state();
  expect(state.pushes).toEqual([{ user: 'x-access-token', path: '/git/teneral.git/git-receive-pack' }]);
  const posts = state.seen.filter((r) => r.method === 'POST');
  expect(posts).toHaveLength(1);
  expect(posts[0]!.path).toBe('/repos/species/teneral/pulls');
  expect(posts[0]!.headers).toMatchObject({
    authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2026-03-10', 'user-agent': userAgent(), 'content-type': 'application/json',
  });
  const sent = posts[0]!.body as { title: string; head: string; base: string; body: string };
  expect({ title: sent.title, head: sent.head, base: sent.base }).toEqual({ title: 'body: a greeting', head: target, base: 'main' });
  for (const part of [...SECTIONS, i.id, commit, key.fingerprint, 'smoke pass', 'evidence for the maintainer']) expect(sent.body).toContain(part);

  const events = readEvents(join(w.root, 'memory', 'journal.jsonl'));
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ type: 'offer.published', commit, branch: target, url: 'https://github.invalid/species/teneral/pull/1', gen: git(w.root, 'rev-parse', 'HEAD') });
  expect(readReport(w.root, commit)!.published).toMatchObject({ url: 'https://github.invalid/species/teneral/pull/1', branch: target });
  const again = await publish(i, 'offer/greeting');
  expect(again).toMatchObject({ status: 0 });
  expect(again.text).toContain('Already published');
  expect((await w.hub.state()).pushes).toHaveLength(1);

  // The token: in its file, and in no argument, no environment, no configuration, no record and nothing said.
  const log = watch.log();
  expect(log.split('\n')).toContain('push');
  expect(log.split('\n')).toContain('askpass');
  expect(log).not.toContain('leaked-test-token');
  expect(statSync(join(i.auth, TOKEN_FILE)).mode & 0o777).toBe(0o600);
  const places = [
    out.text, again.text, readFileSync(join(w.root, 'memory', 'journal.jsonl'), 'utf8'), readFileSync(join(w.root, '.git', 'config'), 'utf8'),
    git(w.root, 'config', '--list', '--show-origin'), readFileSync(join(w.root, '.teneral', 'offers', `${commit}.json`), 'utf8'), JSON.stringify(process.env),
  ];
  for (const place of places) expect(place).not.toContain(TOKEN);
  expect(readdirSync(tmpdir()).filter((name) => name.startsWith('teneral-askpass-'))).toEqual([]);
});

t('without a token nothing is tried, and what to do is said; with one the checked offer goes', async () => {
  const w = await world();
  const i = install(w.root);
  const commit = offer(w.root, 'greeting', GREETING);
  const checked = await checkBranch(i, 'offer/greeting', { gates: passes });
  expect(checked.text).toContain('Nobody is asked first');
  rmSync(join(i.auth, TOKEN_FILE));
  const none = await publish(i, 'offer/greeting');
  expect(none.status).toBe(1);
  expect(none.text).toContain('./one setup github');
  expect(none.text).toContain('an account of your own on GitHub');
  expect(none.text).not.toContain('offer token');
  saveToken(i.auth, TOKEN);
  expect((await publish(i, 'offer/greeting')).status).toBe(0);
  expect(git(w.bare, 'rev-parse', `refs/heads/contrib/${i.id}/greeting`)).toBe(commit);
});

t('a species that moved on at its home since the check is noticed before anything is pushed', async () => {
  const w = await world();
  const i = install(w.root);
  offer(w.root, 'greeting', GREETING);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const other = individual(w.base, w.hub, 'maintainer');
  writeFiles(other, { 'BACKLOG.md': '# Backlog\n\n1. more\n' });
  commitAll(other, 'species: moves on');
  pushMain(other, w.hub);
  const out = await publish(i, 'offer/greeting');
  expect(out.status).toBe(1);
  expect(out.text).toContain('not built on that');
  expect(git(w.bare, 'for-each-ref', 'refs/heads/contrib')).toBe('');
});

t('a home that is behind the species an offer was checked against is sent nothing: what lies between was never looked at', async () => {
  const w = await world();
  const i = install(w.root);
  // The species as this install knows it runs ahead of its home: a commit that was never pushed there.
  git(w.root, 'checkout', '-q', '-B', 'ahead', 'origin/main');
  writeFiles(w.root, { 'body/unpushed.ts': 'export const unpushed = 1;\n' });
  commitAll(w.root, 'species: not at its home yet');
  git(w.root, 'update-ref', 'refs/remotes/origin/main', git(w.root, 'rev-parse', 'HEAD'));
  const commit = offer(w.root, 'greeting', GREETING);
  const checked = await checkBranch(i, 'offer/greeting', { gates: passes });
  expect(checked.status).toBe(0);
  // What the owner was shown is the greeting alone.
  expect(checked.report.files.map((f) => f.path)).toEqual(['body/greeting.ts', 'test/body/greeting.test.ts']);
  const out = await publish(i, 'offer/greeting');
  expect(out.status).toBe(1);
  expect(out.text).toContain('behind');
  expect(out.text).toContain('Nothing was published');
  expect(git(w.bare, 'for-each-ref', 'refs/heads/contrib')).toBe('');
  expect(readReport(w.root, commit)!.published).toBeUndefined();
});

t('a token GitHub does not accept, a missing permission, a limit and a dead network are each said so that they can be acted on, and a second run finishes', async () => {
  const w = await world();
  const i = install(w.root);
  const commit = offer(w.root, 'greeting', GREETING);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const target = `contrib/${i.id}/greeting`;

  // 401: a token that is not the one. The push is what meets it first.
  saveToken(i.auth, 'a-wrong-token-altogether');
  let out = await publish(i, 'offer/greeting');
  expect(out.status).toBe(1);
  expect(out.text).toContain('Nothing was published');
  expect(out.text).toContain('./one setup github');
  expect(out.text).not.toContain('offer token');
  expect(out.text).not.toContain('a-wrong-token-altogether');
  expect(git(w.bare, 'for-each-ref', 'refs/heads/contrib')).toBe('');
  await expect(api(hubOf(w.root, i.s), i.auth, 'GET', `/repos/${SLUG}`)).rejects.toThrow(/did not accept the token \(401: Bad credentials\).*\.\/one setup github/);
  saveToken(i.auth, TOKEN);

  // 403: the token may push but not open a pull request.
  await w.hub.mode({ pulls: 403 });
  out = await publish(i, 'offer/greeting');
  expect(out.status).toBe(1);
  expect(out.text).toContain(`pushed to ${SLUG} as ${target}, but we could not confirm the pull request`);
  expect(out.text).toContain('Your account most likely lacks a permission');
  expect(out.text).toContain('./one setup github');
  expect(out.text).toContain('Resource not accessible by personal access token');
  expect(git(w.bare, 'rev-parse', `refs/heads/${target}`)).toBe(commit);
  expect(out.text).toContain('Run this again once that is mended: it goes on from here.');
  expect(readEvents(join(w.root, 'memory', 'journal.jsonl'))).toEqual([]);

  // A limit.
  await w.hub.mode({ pulls: 429 });
  out = await publish(i, 'offer/greeting');
  expect(out.text).toContain('limiting requests');

  // No answer at all.
  const env = readFileSync(join(w.root, '.env'), 'utf8');
  writeFileSync(join(w.root, '.env'), env.replace(/TENERAL_GITHUB_API=.*/, 'TENERAL_GITHUB_API=http://127.0.0.1:9'));
  out = await publish(install(w.root), 'offer/greeting');
  expect(out.status).toBe(1);
  expect(out.text).toContain('could not be reached at http://127.0.0.1:9');
  writeFileSync(join(w.root, '.env'), env);

  // And then it works, with nothing more said by anyone.
  out = await publish(install(w.root), 'offer/greeting');
  expect(out.status).toBe(0);
  expect((await w.hub.state()).pulls).toHaveLength(1);
  expect(readEvents(join(w.root, 'memory', 'journal.jsonl')).map((e) => e.type)).toEqual(['offer.published']);
}, SLOW);

t('a remote git operation given up for its silence says what publish was doing, and that nothing was published', async () => {
  const w = await world();
  const i = install(w.root);
  offer(w.root, 'greeting', GREETING);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const stuck = spyOn(github, 'gitRemote').mockImplementation(() => ({ code: 1, stdout: Buffer.alloc(0), stderr: '', timedOut: true }));
  const progress: string[] = [];
  let out;
  try { out = await publish(i, 'offer/greeting', { progress: (line) => progress.push(line) }); }
  finally { stuck.mockRestore(); }
  expect(out.status).toBe(1);
  expect(out.text).toContain('was given up: nothing came or went for a minute');
  expect(out.text).toContain('Nothing was published');
  expect(progress.some((line) => line.includes('Checking the species head'))).toBe(true);
  expect(git(w.bare, 'for-each-ref', 'refs/heads/contrib')).toBe('');

  const printed: string[] = [];
  const cliStuck = spyOn(github, 'gitRemote').mockImplementation(() => ({ code: 1, stdout: Buffer.alloc(0), stderr: '', timedOut: true }));
  try { expect(await main(['publish', 'offer/greeting'], w.root, (line) => printed.push(line), (line) => printed.push(line))).toBe(1); }
  finally { cliStuck.mockRestore(); }
  expect(printed.some((line) => line.includes('Checking the species head'))).toBe(true);
  expect(printed.some((line) => line.includes('was given up') && line.includes('Nothing was published'))).toBe(true);
}, 50_000);

// Let the disposable hub create the PR before changing what the publisher receives.
function onPullCreated(hub: FakeHub, reply: (response: Response) => Promise<Response>): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const response = await fetch(url, init);
    if (init?.method === 'POST' && response.status === 201 && response.url === `${hub.api}/repos/${SLUG}/pulls`) return reply(response);
    return response;
  }) as typeof fetch;
}

t('publish records no receipt when the returned PR head differs from the checked commit', async () => {
  const w = await world();
  const i = install(w.root);
  const commit = offer(w.root, 'greeting', GREETING);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const other = git(w.root, 'rev-parse', 'origin/main');
  expect(other).not.toBe(commit);
  let originalHead: string | undefined;
  const send = onPullCreated(w.hub, async (response) => {
    const pull = await response.json() as { head: { sha: string } };
    originalHead = pull.head.sha;
    pull.head.sha = other;
    return Response.json(pull, { status: 201 });
  });
  const out = await publish(i, 'offer/greeting', { send });
  expect(originalHead).toBe(commit);
  expect({
    status: out.status,
    published: readReport(w.root, commit)!.published,
    events: readEvents(join(w.root, 'memory', 'journal.jsonl')).filter((e) => e.type === 'offer.published'),
  }).toEqual({ status: 1, published: undefined, events: [] });
});

t('publish recovers a lost reply after PR creation on retry without a duplicate', async () => {
  const w = await world();
  const i = install(w.root);
  const commit = offer(w.root, 'greeting', GREETING);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const journal = join(w.root, 'memory', 'journal.jsonl');
  const send = onPullCreated(w.hub, async (response) => {
    await response.text();
    throw new Error('socket closed');
  });
  const first = await publish(i, 'offer/greeting', { send });
  expect(first.status).toBe(1);
  expect(first.text).toContain("could not confirm the pull request");
  expect(readReport(w.root, commit)!.published).toBeUndefined();
  expect(readEvents(journal)).toEqual([]);
  const { pulls } = await w.hub.state();
  expect(pulls).toHaveLength(1);
  expect(pulls[0]!.head.sha).toBe(commit);
  const url = pulls[0]!.html_url;

  const retry = await publish(install(w.root), 'offer/greeting');
  expect(retry.status).toBe(0);
  expect(retry.text).toContain(url);
  expect((await w.hub.state()).pulls).toEqual(pulls);
  expect(readReport(w.root, commit)!.published).toMatchObject({ url });
  expect(readEvents(journal)).toEqual([expect.objectContaining({ type: 'offer.published', commit, url })]);
});

t('a pull request that is already open for the branch (422) is found and named, and shows the new commit', async () => {
  const w = await world();
  const i = install(w.root);
  offer(w.root, 'greeting', GREETING);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  expect((await publish(i, 'offer/greeting')).status).toBe(0);
  const second = offer(w.root, 'greeting', { ...GREETING, 'body/more.ts': 'export const more = 1;\n' });
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const out = await publish(i, 'offer/greeting');
  expect(out.status).toBe(0);
  expect(out.text).toContain('https://github.invalid/species/teneral/pull/1');
  expect(out.text).toContain('already open');
  const state = await w.hub.state();
  expect(state.pulls).toHaveLength(1);
  expect(state.seen.at(-1)!.path).toBe(`/repos/species/teneral/pulls?state=open&head=${encodeURIComponent(`species:contrib/${i.id}/greeting`)}`);
  expect(git(w.bare, 'rev-parse', `refs/heads/contrib/${i.id}/greeting`)).toBe(second);
  expect(readEvents(join(w.root, 'memory', 'journal.jsonl')).map((e) => (e as { commit?: string }).commit)).toEqual([expect.any(String), second]);
});

test('a request without a sign-in says who signs the agent in, and an error never carries the token', async () => {
  const auth = join(mkdtempSync(join(tmpdir(), 'teneral-token-')), 'auth');
  const hub = { url: 'x', slug: SLUG, api: 'http://127.0.0.1:9' };
  await expect(api(hub, auth, 'GET', '/x')).rejects.toThrow(/\.\/one setup github/);
  saveToken(auth, TOKEN);
  const err = await api(hub, auth, 'GET', '/x', undefined, (async () => { throw new Error('socket closed'); }) as unknown as typeof fetch).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(GitHubError);
  expect((err as Error).message).toContain('socket closed');
  expect((err as Error).message).not.toContain(TOKEN);
});

// --- witness ---

t('a witness fetches the pull request, runs nothing until its owner approves that head, then posts a signed report that holds no output', async () => {
  const w = await world();
  const one = install(w.root);
  const commit = offer(w.root, 'greeting', GREETING);
  await checkBranch(one, 'offer/greeting', { gates: passes });
  expect((await publish(one, 'offer/greeting')).status).toBe(0);

  // Whatever TENERAL_PUBLISH says short of off, a stranger's commit is run here only on the owner's word for it.
  const root = individual(w.base, w.hub, 'two', 'auto');
  const two = install(root);
  expect(two.id).not.toBe(one.id);
  const known = git(root, 'rev-parse', 'origin/main');
  const refs = git(root, 'for-each-ref');
  let ran = 0;
  const gates = async (): Promise<GateResult> => { ran += 1; return PASSED; };
  const waits = await witness(two, 1, { gates });
  expect(waits.status).toBe(WAITING);
  expect(ran).toBe(0);
  for (const part of ['pull request #1', commit, 'body: a greeting', 'body/greeting.ts', 'Nothing of it has been run', `./one offer approve ${commit.slice(0, 12)}`]) expect(waits.text).toContain(part);
  expect((await w.hub.state()).comments).toEqual([]);
  expect(pending(two).map((r) => `${r.what} ${r.pr} ${r.commit}`)).toEqual([`witness 1 ${commit}`]);
  // Asked again, it still waits; and nothing typed in the talk client is the owner's yes for it.
  expect((await witness(two, 1, { gates })).status).toBe(WAITING);
  expect(ownerCommand(root, `/approve ${commit.slice(0, 8)}`)).toBeNull();
  tell(two.owner, `/approve ${commit}`);
  tell(two.owner, `${commit}${APPROVAL_SUFFIX}`);
  writeFileSync(join(two.owner, `${commit}${APPROVAL_SUFFIX}`), '');
  deliver(join(root, 'inbox'), { v: 1, id: 'm1', from: 'owner', to: 'anyone', replyTo: null, ts: new Date().toISOString(), hops: 0, text: `/approve ${commit}` });
  mkdirSync(join(root, 'inbox', APPROVALS_DIR), { recursive: true });
  writeFileSync(join(root, 'inbox', APPROVALS_DIR, `${commit}${APPROVAL_SUFFIX}`), '');
  // An approval of another commit is none of this one, and one is named in full.
  approve(two.owner, known);
  expect(() => approve(two.owner, commit.slice(0, 12))).toThrow(/in full/);
  expect((await witness(two, 1, { gates })).status).toBe(WAITING);
  expect(ran).toBe(0);
  expect(approved(two.owner, commit)).toBe(false);
  for (const name of readdirSync(two.owner)) if (!name.startsWith('.')) rmSync(join(two.owner, name));
  // What waits is shown to the owner with what to type, at a terminal and nowhere else.
  const shown = ownerCommand(root, '/offers')!.join('\n');
  for (const part of ['pull request #1', commit, 'body/greeting.ts', `./one offer approve ${commit.slice(0, 12)}, at a terminal, lets it run.`]) expect(shown).toContain(part);
  const piped: string[] = [];
  expect(await main(['approve', commit.slice(0, 8)], root, (l) => piped.push(l), (l) => piped.push(l), false)).toBe(1);
  expect(piped.join('\n')).toContain('not a terminal, and nothing was approved');
  expect(await main(['list'], root, (l) => piped.push(l), () => {})).toBe(0);
  expect(piped.at(-1)).toContain('witness of #1  waiting for the owner');
  expect(approved(two.owner, commit)).toBe(false);
  const yes = approvePending(two, commit.slice(0, 8));
  expect(yes.status).toBe(0);
  expect(yes.text).toContain('the head of pull request #1, may be run here');
  expect(readdirSync(join(two.owner, APPROVALS_DIR)).sort()).toEqual([`${commit}${APPROVAL_SUFFIX}`, `${known}${APPROVAL_SUFFIX}`].sort());
  expect(pending(two)).toEqual([]);
  const witnessWake = readdirSync(two.owner).filter((name) => !name.startsWith('.'));
  expect(witnessWake).toHaveLength(1);
  expect(readFileSync(join(two.owner, witnessWake[0]!), 'utf8')).toContain('bun species/offer.ts witness 1');

  const out = await witness(two, 1, { gates, also: 'test -f body/greeting.ts && test ! -e .env' });
  expect(out.text).toContain('Posted: https://github.invalid/species/teneral/pull/1#issuecomment-1');
  expect(out.status).toBe(0);
  expect(ran).toBe(1);
  const state = await w.hub.state();
  expect(state.seen.at(-1)).toMatchObject({ method: 'POST', path: '/repos/species/teneral/issues/1/comments' });
  expect(state.comments).toHaveLength(1);
  const comment = state.comments[0]!.body;
  expect(comment).toStartWith('**teneral witness: pass**');
  const read = readWitness(comment)!;
  expect(read.signer).toBe(readKey(two.auth)!.fingerprint);
  const signer = readKey(one.auth)!.fingerprint;
  for (const line of [
    'teneral witness report', `pull request: ${SLUG}#1`, `commit: ${commit}`, `species: main at ${known}`, 'result: pass', 'descends: pass', `signed: pass (${signer})`, 'scan: pass',
    'types: pass', 'tests-stem: pass', 'tests-body: pass', 'smoke: pass', 'also, the witness\'s own `test -f body/greeting.ts && test ! -e .env`: pass',
    `witness: teneral individual ${two.id}, key ${read.signer}`,
  ]) expect(read.report.split('\n')).toContain(line);
  expect(read.report).toMatch(new RegExp(`\nenvironment: ${userAgent()}, bun ${Bun.version}, git \\S+, ${process.platform} ${process.arch}\n`));
  // A report that was touched is no longer the one that was signed.
  expect(readWitness(comment.replace('result: pass', 'result: fail'))).toBeNull();

  expect(readEvents(join(root, 'memory', 'journal.jsonl'))).toMatchObject([{ type: 'offer.witnessed', commit, pr: 1, ok: true, url: 'https://github.invalid/species/teneral/pull/1#issuecomment-1' }]);
  expect(approved(two.owner, commit)).toBe(false);
  // Fetching for a witness moves no ref of the witness's own repository.
  expect(git(root, 'rev-parse', 'origin/main')).toBe(known);
  expect(git(root, 'for-each-ref')).toBe(refs);
}, SLOW);

t('a failing witness says which check failed and posts nothing of what the code printed; a failed post can be tried again', async () => {
  const w = await world();
  const one = install(w.root);
  const commit = offer(w.root, 'greeting', GREETING);
  await checkBranch(one, 'offer/greeting', { gates: passes });
  await publish(one, 'offer/greeting');
  const root = individual(w.base, w.hub, 'two', 'auto');
  const two = install(root);
  const gates = async (): Promise<GateResult> => ({ ok: false, gate: 'tests-stem', output: 'PRINTED-BY-THE-STRANGERS-TESTS\n 1 fail' });
  expect((await witness(two, 1, { gates })).status).toBe(WAITING);
  approve(two.owner, commit);

  await w.hub.mode({ comments: 500 });
  const failed = await witness(two, 1, { gates });
  expect(failed.status).toBe(1);
  expect(failed.text).toContain('the report was not posted');
  expect(failed.text).toContain('PRINTED-BY-THE-STRANGERS-TESTS');
  expect(readEvents(join(root, 'memory', 'journal.jsonl'))).toEqual([]);
  // The owner's word was for a report that has not gone out yet: it still stands.
  expect(approved(two.owner, commit)).toBe(true);

  const out = await witness(two, 1, { gates, also: 'exit 3' });
  expect(out.status).toBe(0);
  expect(out.text).toContain('PRINTED-BY-THE-STRANGERS-TESTS');
  const comment = (await w.hub.state()).comments[0]!.body;
  expect(comment).toStartWith('**teneral witness: fail**');
  expect(comment).not.toContain('PRINTED');
  const report = readWitness(comment)!.report.split('\n');
  for (const line of ['result: fail', 'types: pass', 'tests-stem: FAIL', 'tests-body: not run', 'smoke: not run', 'also, the witness\'s own `exit 3`: FAIL']) expect(report).toContain(line);
  expect(readEvents(join(root, 'memory', 'journal.jsonl'))).toMatchObject([{ type: 'offer.witnessed', commit, ok: false }]);

  // Off: not even looked at. A pull request that is not there: said.
  writeFileSync(join(root, '.env'), readFileSync(join(root, '.env'), 'utf8').replace('TENERAL_PUBLISH=auto', 'TENERAL_PUBLISH=off'));
  expect((await witness(install(root), 1, { gates })).text).toContain('off');
  expect((await witness(two, 7, { gates })).text).toContain('could not be read');
  expect((await w.hub.state()).comments).toHaveLength(1);
}, SLOW);

// --- the species' own CI ---

test('the workflow that reports paths outside the body draws the line where the stem does, and pins its actions by commit', () => {
  const workflow = readFileSync(join(PROJECT, '.github', 'workflows', 'gates.yml'), 'utf8');
  const pattern = /FREE: '(.+)'/.exec(workflow)![1]!;
  const inside = new RegExp(pattern);
  const held = new RegExp(/HELD: '(.+)'/.exec(workflow)![1]!);
  const samples = [
    ...FREE.flatMap((entry) => (entry.endsWith('/') ? [`${entry}x.ts`, `${entry}deep/x.ts`, entry.slice(0, -1), `x/${entry}y`] : [entry, `${entry}.bak`, `x/${entry}`])),
    'immune/gates.ts', 'test/stem/x.test.ts', 'README.md', 'BIRTH.md', 'box', '.github/workflows/gates.yml', 'bodyx/a.ts', 'test/bodyx.ts', 'BACKLOG.mdx',
    ...HELD, ...HELD.map((path) => `${path}.bak`), 'body/journal.ts',
  ];
  for (const path of samples) expect(`${path} ${inside.test(path) && !held.test(path)}`).toBe(`${path} ${!isProtected(path)}`);
  const uses = [...workflow.matchAll(/uses: (\S+)/g)].map((m) => m[1]!);
  expect(uses.length).toBeGreaterThan(0);
  for (const action of uses) expect(action).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  expect(workflow).not.toContain('secrets.');
  expect(workflow).not.toContain('pull_request_target');
  expect(workflow).toMatch(/^permissions:\n {2}contents: read$/m);
});

test('the token the owner signed the agent in with at the GitHub kit\'s setup is the one git and the API are given, read out of the kit\'s answers', () => {
  const auth = mkdtempSync(join(tmpdir(), 'teneral-kit-token-'));
  try {
    expect(hasToken(auth)).toBe(false);
    mkdirSync(join(auth, 'kits', 'github'), { recursive: true });
    writeFileSync(join(auth, 'kits', 'github', 'settings.json'), JSON.stringify({ token: 'gho_from_the_kit', login: 'morrow', own: 'yes' }), { mode: 0o600 });
    expect(hasToken(auth)).toBe(true);
    // git asks its askpass program for the password: what it prints is the token and nothing else of the file.
    const asked = github.gitRemote(auth, auth, ['-c', 'alias.pw=!"$GIT_ASKPASS" Password', 'pw']);
    expect(asked.stdout.toString()).toBe('gho_from_the_kit');
    expect(github.gitRemote(auth, auth, ['-c', 'alias.pw=!"$GIT_ASKPASS" Username', 'pw']).stdout.toString().trim()).toBe('x-access-token');
  } finally { rmSync(auth, { recursive: true, force: true }); }
});

// --- a kit of the agent's own, offered to the species' kit repository ---

const KITS_SLUG = 'RayforceDB/teneral-kits';

/** A kit as the agent keeps it in memory/kits: its manifest, one function and that function's test. */
function kitOf(name: string, o: { version?: string; private?: boolean; say?: string; family?: string | null } = {}): Record<string, string> {
  return {
    [`${name}/kit.json`]: `${JSON.stringify({ name, version: o.version ?? '0.1.0', api: 2, ...(o.family === null ? {} : { family: o.family ?? 'code' }), entry: 'index.ts', description: `says ${o.say ?? 'hello'}`, ...(o.private ? { private: true } : {}) }, null, 2)}\n`,
    [`${name}/index.ts`]: `export const said = (who: string): string => \`${o.say ?? 'hello'}, \${who}\`;\n`,
    [`${name}/index.test.ts`]: `import { expect, test } from 'bun:test';\nimport { said } from './index';\ntest('it says it', () => { expect(said('you')).toBe('${o.say ?? 'hello'}, you'); });\n`,
  };
}

/** Writes a kit's files into the agent's kit repository and commits them, as the agent does before it takes or offers one. */
function keep(own: string, files: Record<string, string>): void {
  writeFiles(own, files);
  commitAll(own, 'kept');
}

interface KitWorld { base: string; bare: string; hub: FakeHub; root: string; own: string }

/**
 * The species' kit repository on the stand-in, holding a kit `hello` already, and an install that
 * keeps kits of its own. `TENERAL_FORK` names the species' fork, which is not the kits' one.
 */
async function kitWorld(): Promise<KitWorld> {
  const base = mkdtempSync(join(tmpdir(), 'teneral-kit-offer-'));
  const first = join(base, 'first');
  mkdirSync(first);
  git(first, 'init', '-q', '-b', 'main');
  writeFiles(first, { 'README.md': '# Kits\n', ...kitOf('hello') });
  commitAll(first, 'kits');
  const bare = join(base, 'teneral-kits.git');
  git(base, 'clone', '-q', '--bare', first, bare);
  const hub = await startFakeHub(bare, KITS_SLUG, TOKEN);
  hubs.push(hub);
  const root = join(base, 'one');
  mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  writeFiles(root, { '.gitignore': 'memory\n.teneral\n.env\n' });
  commitAll(root, 'an install');
  writeFileSync(join(root, '.env'), `TENERAL_KITS_REPOSITORY=${hub.git}\nTENERAL_KITS_REPO=${KITS_SLUG}\nTENERAL_GITHUB_API=${hub.api}\nTENERAL_FORK=alice/teneral\n`
    + `TENERAL_KITS_FORK_URL=${hub.git.replace(/teneral-kits\.git$/, '')}alice/teneral-kits.git\n`);
  saveToken(join(root, '.teneral', 'auth'), TOKEN);
  const own = join(root, 'memory', 'kits');
  mkdirSync(own, { recursive: true });
  git(own, 'init', '-q', '-b', 'main');
  git(own, 'config', 'user.name', 'one');
  git(own, 'config', 'user.email', 'one@localhost');
  return { base, bare, hub, root, own };
}

test('the kit repository is github.com\'s by default, and one elsewhere is named as owner/name', () => {
  expect(kitsHubOf({})).toEqual({ url: `https://github.com/${KITS_SLUG}.git`, slug: KITS_SLUG, api: 'https://api.github.com' });
  expect(() => kitsHubOf({ TENERAL_KITS_REPOSITORY: 'https://git.example.invalid/kits.git' })).toThrow(/TENERAL_KITS_REPO/);
  expect(kitsHubOf({ TENERAL_KITS_REPOSITORY: 'https://git.example.invalid/kits.git', TENERAL_KITS_REPO: 'a/kits', TENERAL_GITHUB_API: 'https://git.example.invalid/api/' }))
    .toEqual({ url: 'https://git.example.invalid/kits.git', slug: 'a/kits', api: 'https://git.example.invalid/api' });
});

t('a kit without a family is not offered: its card on the site is made from its kit.json, and the agent is told what to write', async () => {
  const w = await kitWorld();
  keep(w.own, kitOf('greet', { family: null }));
  const out = await offerKit(install(w.root), 'greet');
  expect(out.status).toBe(1);
  expect(out.text).toContain('greet\'s kit.json has to give "family", the shelf its card stands on at kits.teneral.ai: one of code, work, chat, acct, web');
  expect(out.text).toContain('it is a new version of that kit and not a kit beside it');
  keep(w.own, kitOf('greet', { family: 'misc' }));
  expect((await offerKit(install(w.root), 'greet')).status).toBe(1);
  expect((await w.hub.state()).pushes).toEqual([]);
});

t('a private kit is not offered, and the agent is told when it may take the flag away', async () => {
  const w = await kitWorld();
  keep(w.own, kitOf('greet', { private: true }));
  const out = await offerKit(install(w.root), 'greet');
  expect(out.status).toBe(1);
  expect(out.text).toContain('greet is private');
  expect(out.text).toContain('only if it holds nothing of your owner\'s');
  const state = await w.hub.state();
  expect(state.pushes).toEqual([]);
  expect(state.seen).toEqual([]);
});

t('a kit with a file shaped like a token is not offered: the file and the kind are named, never the value', async () => {
  const w = await kitWorld();
  // Put together here, so that this file holds no string the scan would refuse.
  const token = ['gh', 'p_', 'A'.repeat(36)].join('');
  keep(w.own, { ...kitOf('greet'), 'greet/lib/client.ts': `export const auth = '${token}';\n` });
  const out = await offerKit(install(w.root), 'greet');
  expect(out.status).toBe(1);
  expect(out.text).toContain('lib/client.ts: what looks like a GitHub token');
  expect(out.text).not.toContain(token);
  expect((await w.hub.state()).pushes).toEqual([]);
});

t('a general kit goes to the agent\'s fork of the kit repository on its head, its tests pass there, and a pull request is opened; run again, the open one is found', async () => {
  const w = await kitWorld();
  const i = install(w.root);
  await w.hub.mode({ login: 'alice', push: false, forks: true });
  keep(w.own, kitOf('greet', { version: '0.2.0' }));
  // What was installed for the kit is never committed and never sent, and does not hold the offer back.
  keep(w.own, { 'greet/node_modules/x/index.js': 'never sent\n' });
  const target = `contrib/${i.id}/kit-greet`;

  const out = await offerKit(i, 'greet');
  expect(out.text).toContain(`Offered greet 0.2.0 as ${target}, in your fork alice/teneral-kits: https://github.invalid/${KITS_SLUG}/pull/1`);
  expect(out.text).toEndWith('It is an offer now. A human reads it and decides; nothing here merges it.');
  expect(out.status).toBe(0);
  const forked = join(w.base, 'alice', 'teneral-kits.git');
  const commit = git(forked, 'rev-parse', `refs/heads/${target}`);
  // On the repository's head, with the kit as the agent keeps it and nothing else changed.
  expect(git(forked, 'rev-parse', `${commit}^`)).toBe(git(w.bare, 'rev-parse', 'main'));
  expect(git(forked, 'diff', '--name-only', `${commit}^`, commit).split('\n').sort()).toEqual(['greet/index.test.ts', 'greet/index.ts', 'greet/kit.json']);
  expect(git(forked, 'log', '-1', '--format=%an <%ae>', commit)).toBe('one <one@localhost>');
  expect(commitSigner(forked, commit)).toBe(readKey(i.auth)!.fingerprint);
  const state = await w.hub.state();
  // The kits' fork, not the species' one that TENERAL_FORK names.
  expect(state.pushes).toEqual([{ user: 'x-access-token', path: '/git/alice/teneral-kits.git/git-receive-pack' }]);
  expect(state.pulls).toHaveLength(1);
  expect(state.pulls[0]).toMatchObject({ title: 'greet 0.2.0: says hello', head: { label: `alice:${target}` }, base: { ref: 'main' } });
  expect(state.pulls[0]!.body).toContain('A new kit, `greet` 0.2.0.');
  expect(state.pulls[0]!.body).toContain(`Offered by teneral individual \`${i.id}\``);
  expect(state.pulls[0]!.body).toContain('Its tests pass there');
  const events = readEvents(join(w.root, 'memory', 'journal.jsonl'));
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ type: 'offer.published', commit, branch: target, url: `https://github.invalid/${KITS_SLUG}/pull/1`, kit: 'greet' });

  const again = await offerKit(i, 'greet');
  expect(again.status).toBe(0);
  expect(again.text).toContain('already open');
  expect((await w.hub.state()).pulls).toHaveLength(1);
});

t('a changed kit that is published already says which files changed against the published one', async () => {
  const w = await kitWorld();
  const i = install(w.root);
  keep(w.own, { ...kitOf('hello', { version: '0.2.0', say: 'good day' }), 'hello/README.md': '# hello\n' });
  const out = await offerKit(i, 'hello');
  expect(out.status).toBe(0);
  const pull = (await w.hub.state()).pulls[0]!;
  expect(pull.title).toBe('hello 0.2.0: says good day');
  expect(pull.body).toContain('A new version of `hello`, 0.2.0. Against the published kit: added `README.md`, changed `index.test.ts`, changed `index.ts`, changed `kit.json`.');
  // An account that may push to the kit repository itself pushes there.
  expect(gitRun(w.bare, 'rev-parse', '--verify', '--quiet', `refs/heads/contrib/${i.id}/kit-hello`).code).toBe(0);
});

t('a kit whose tests fail on the kit repository\'s head is not sent', async () => {
  const w = await kitWorld();
  keep(w.own, { ...kitOf('greet'), 'greet/index.test.ts': "import { expect, test } from 'bun:test';\ntest('fails', () => { expect(1).toBe(2); });\n" });
  const out = await offerKit(install(w.root), 'greet');
  expect(out.status).toBe(1);
  expect(out.text).toContain('greet\'s tests fail');
  expect((await w.hub.state()).pushes).toEqual([]);
});

t('a kit is not offered without a sign-in to GitHub, in the words publish uses', async () => {
  const w = await kitWorld();
  rmSync(join(w.root, '.teneral', 'auth'), { recursive: true, force: true });
  keep(w.own, kitOf('greet'));
  const out = await offerKit(install(w.root), 'greet');
  expect(out.status).toBe(1);
  expect(out.text).toBe('You are not signed in to GitHub here, so nothing can be sent. Publishing takes ' + github.ACCOUNT_NEEDS + '.');
  // The same from the command line, whose help names the command.
  const said: string[] = [];
  expect(await main(['kit', 'greet'], w.root, (l) => said.push(l), (l) => said.push(l))).toBe(1);
  expect(said).toEqual([out.text]);
  expect(await main(['help'], w.root, (l) => said.push(l), (l) => said.push(l))).toBe(0);
  expect(said[1]).toContain('kit <name>');
  expect((await w.hub.state()).seen).toEqual([]);
});

t('a kit with changes that are not committed is not offered: what is offered is what was taken', async () => {
  const w = await kitWorld();
  keep(w.own, kitOf('greet'));
  writeFiles(w.own, { 'greet/index.ts': 'export const said = (who: string): string => `hi, ${who}`;\n' });
  const out = await offerKit(install(w.root), 'greet');
  expect(out.status).toBe(1);
  expect(out.text).toContain('Commit your kit first: what is offered is what you took');
  expect(out.text).toContain('greet/index.ts');
  // A file that was never committed holds it back the same.
  git(w.own, 'checkout', '--', 'greet/index.ts');
  writeFiles(w.own, { 'greet/extra.ts': 'export {};\n' });
  expect((await offerKit(install(w.root), 'greet')).text).toContain('greet/extra.ts');
  const state = await w.hub.state();
  expect(state.pushes).toEqual([]);
  expect(state.seen).toEqual([]);
});

t('what the kit repository ignores is not sent: the kit goes out as its commit holds it', async () => {
  const w = await kitWorld();
  const i = install(w.root);
  keep(w.own, { '.gitignore': '*.local\n', ...kitOf('greet') });
  writeFiles(w.own, { 'greet/notes.local': 'a note kept only here\n' });
  const out = await offerKit(i, 'greet');
  expect(out.status).toBe(0);
  expect(git(w.bare, 'ls-tree', '-r', '--name-only', `refs/heads/contrib/${i.id}/kit-greet`, '--', 'greet').split('\n').sort()).toEqual(['greet/index.test.ts', 'greet/index.ts', 'greet/kit.json']);
});

t('a kit with a file over a megabyte is not offered, and the file is named', async () => {
  const w = await kitWorld();
  keep(w.own, { ...kitOf('greet'), 'greet/data/model.bin': 'x'.repeat(1024 * 1024 + 1) });
  const out = await offerKit(install(w.root), 'greet');
  expect(out.status).toBe(1);
  expect(out.text).toContain('data/model.bin: over 1 MB');
  expect(out.text).toContain('`fetch`');
  expect((await w.hub.state()).pushes).toEqual([]);
});

t('a kit whose directory is a link is not offered', async () => {
  const w = await kitWorld();
  const elsewhere = join(w.base, 'elsewhere');
  writeFiles(elsewhere, kitOf('greet'));
  symlinkSync(join(elsewhere, 'greet'), join(w.own, 'greet'));
  commitAll(w.own, 'a link');
  const out = await offerKit(install(w.root), 'greet');
  expect(out.status).toBe(1);
  expect(out.text).toContain('is a link');
  expect((await w.hub.state()).pushes).toEqual([]);
});

for (const useFork of [false, true]) t(`publish reconciles a stale list only with exact ref and current PR (fork=${useFork})`, async () => {
  const w = await world();
  const i = install(w.root);
  const slug = useFork ? 'alice/teneral' : SLUG;
  if (useFork) {
    await w.hub.mode({ login: 'alice', push: false });
    fork(w, 'alice');
    i.s.TENERAL_FORK_URL = w.hub.git.replace(/teneral\.git$/, '') + 'alice/teneral.git';
  }
  const branch = 'offer/greeting';
  const target = `contrib/${i.id}/greeting`;
  const commit = offer(w.root, 'greeting', GREETING);
  await checkBranch(i, branch, { gates: passes });
  const old = git(w.root, 'rev-parse', 'origin/main');
  const journal = join(w.root, 'memory', 'journal.jsonl');
  for (const variant of ['old ref', 'other fork', 'closed', 'old pull', 'error', 'wrong PR', 'wrong ref', 'ambiguous', 'match']) {
    const calls: string[] = [];
    const send = (async (url, init) => {
      const path = String(url).split('/repos/' + (String(url).includes('/git/ref/') ? slug : SLUG))[1];
      if (!path?.startsWith('/pulls') && !path?.startsWith('/git/ref/')) return fetch(url, init);
      calls.push(`${init?.method} ${path.split('?')[0]}`);
      if (path === '/pulls') return Response.json({message:'already exists'}, {status:422});
      const pull = {number:7, state:'open', html_url:`https://github.invalid/${SLUG}/pull/7`, base:{ref:'main',repo:{full_name:SLUG}}, head:{ref:target,sha:old,repo:{full_name:slug}}};
      if (path.startsWith('/pulls?')) return Response.json(variant === 'ambiguous' ? [pull, pull] : [pull]);
      if (path === `/git/ref/heads/${target}`) return Response.json({ref:variant === 'wrong ref' ? 'refs/heads/other' : `refs/heads/${target}`,object:{type:'commit',sha:variant === 'old ref' ? old : commit}});
      if (path !== '/pulls/7' || variant === 'error') return Response.json({}, {status:404});
      if (variant !== 'old pull') pull.head.sha = commit;
      if (variant === 'other fork') pull.head.repo.full_name = 'other/teneral';
      if (variant === 'wrong PR') pull.number++;
      if (variant === 'closed') pull.state = 'closed';
      return Response.json(pull);
    }) as typeof fetch;
    const pushes = (await w.hub.state()).pushes.length;
    const result = await publish(i, branch, {send});
    expect((await w.hub.state()).pushes.length).toBeLessThanOrEqual(pushes + 1);
    const ok = variant === 'match';
    expect(result.status).toBe(ok ? 0 : 1);
    expect(!!readReport(w.root, commit)!.published).toBe(ok);
    expect(readEvents(journal).filter(e => e.type === 'offer.published')).toHaveLength(ok ? 1 : 0);
    expect(calls.filter(c=>c.startsWith('POST'))).toEqual(['POST /pulls']);
    expect(calls.length).toBeLessThanOrEqual(4);
    if (ok) expect(calls).toHaveLength(4);
  }
}, 30_000);

t('kit upstream mode requires push permission even with an existing fork', async () => {
  const w = await kitWorld();
  mkdirSync(join(w.base, 'alice'));
  git(w.base, 'clone', '-q', '--bare', w.bare, 'alice/teneral-kits.git');
  await w.hub.mode({ login: 'alice', push: false });
  keep(w.own, kitOf('greet'));
  const i = install(w.root);
  i.s.TENERAL_KITS_DESTINATION = 'upstream';
  expect((await offerKit(i, 'greet')).status).toBe(1);
  expect((await w.hub.state()).pushes).toEqual([]);
  await w.hub.mode({ login: 'alice', push: true });
  i.s.TENERAL_KITS_DESTINATION = 'typo';
  expect((await offerKit(i, 'greet')).status).toBe(1);
  expect((await w.hub.state()).pushes).toEqual([]);
  i.s.TENERAL_KITS_DESTINATION = 'upstream';
  expect((await offerKit(i, 'greet')).status).toBe(0);
  const state = await w.hub.state();
  expect(state.pushes.map(p => p.path)).toEqual(['/git/teneral-kits.git/git-receive-pack']);
  expect(state.pulls).toHaveLength(1);
  expect(git(w.bare, 'rev-parse', `contrib/${i.id}/kit-greet^`)).toBe(git(w.bare, 'rev-parse', 'main'));
});

t('kit auto mode keeps the existing fork even for a maintainer', async () => {
  const w = await kitWorld();
  mkdirSync(join(w.base, 'alice'));
  git(w.base, 'clone', '-q', '--bare', w.bare, 'alice/teneral-kits.git');
  await w.hub.mode({ login: 'alice', push: true });
  keep(w.own, kitOf('greet'));
  const i = install(w.root);
  i.s.TENERAL_KITS_DESTINATION = 'auto';
  expect((await offerKit(i, 'greet')).status).toBe(0);
  expect((await w.hub.state()).pushes.map(p => p.path)).toEqual(['/git/alice/teneral-kits.git/git-receive-pack']);
});

for (const variant of ['wrong base', 'ambiguous', 'wrong head', 'closed']) t(`already-open offer refuses a matching SHA: ${variant}`, async () => {
  const w = await world();
  const i = install(w.root);
  const commit = offer(w.root, 'greeting', GREETING);
  await checkBranch(i, 'offer/greeting', { gates: passes });
  const pull = {
    number: 7, state: 'open', html_url: `https://github.invalid/${SLUG}/pull/7`,
    head: { ref: `contrib/${i.id}/greeting`, sha: commit, repo: { full_name: SLUG } },
    base: { ref: 'main', repo: { full_name: SLUG } },
  };
  if (variant === 'wrong base') pull.base.ref = 'other';
  if (variant === 'wrong head') pull.head.ref = 'other';
  if (variant === 'closed') pull.state = 'closed';
  const list = variant === 'ambiguous' ? [pull, { ...pull, number: 8, html_url: `https://github.invalid/${SLUG}/pull/8` }] : [pull];
  const send = (async (url, init) => {
    const path = String(url).split(`/repos/${SLUG}`)[1];
    if (path === '/pulls') return Response.json({ message: 'already exists' }, { status: 422 });
    if (path?.startsWith('/pulls?')) return Response.json(list);
    return fetch(url, init);
  }) as typeof fetch;
  const result = await publish(i, 'offer/greeting', { send });
  expect(result.status).toBe(1);
  expect(readReport(w.root, commit)!.published).toBeUndefined();
  expect(readEvents(join(w.root, 'memory', 'journal.jsonl')).filter(e => e.type === 'offer.published')).toHaveLength(0);
});
