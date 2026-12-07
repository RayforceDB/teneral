import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { authDir } from '../brain/providers';
import { kitProfile, kitsTouched, readKitSettings, writeKitSettings } from '../body/kit-settings';
import { KIT_API, kitPrograms, readInstalled } from '../body/kits';
import { kitTool, primalOf, type Primal } from '../body/kit-tools';
import type { ToolContext } from '../body/tools';

// Setting up a kit: `./one setup <kit>`.
//
// A kit that needs something of the owner says what in its manifest, as steps (`setup` in
// kit.json). The setup shows them one after another, in the same way for every kit, and writes
// what was answered where the body reads it for that kit and nobody else does
// (body/kit-settings.ts). Nothing of a service or a program is known here: what is asked, how an
// answer is tried and what is said of it are all the kit's.
//
// The steps:
//   { "note": "..." }                              said to the owner
//   { "ask": "site", "label": "..." }              a line of text, kept under that name
//   { "secret": "api_key", "label": "..." }        the same, not shown as it is typed and never said back
//   { "choice": "mode", "label": "...", "options": [{ "value": "a", "label": "..." }] }
//   { "confirm": "groups", "label": "..." }        yes or no, kept as "yes" or "no"
//   { "run": ["codex", "login"], "label": "..." }  a program the kit brings, at the owner's terminal
//   { "check": "account", "says": "..." }          a function of the kit's own (its `module`), which tries what was answered
//
// A question may carry `hint`, `default`, `optional`, and `pattern` with `mismatch` (what to say
// of an answer that does not fit). A `run` may carry `env` (variables for the program; `{profile}`
// is the kit's own directory), `types` (the program reads the terminal), `how` (said before it)
// and `proof` (a path under the profile that is there once it worked; `dir/` for a directory that
// then holds something).
//
// A check is `checks.<name>` of the module the setup names, called with what was answered so far.
// It answers `{ ok: true, values?, forget?, said?, left? }`: values to keep in place of the answers, answers not to keep at all, what
// to say of them, and what is left for the owner to do elsewhere; or `{ ok: false, why, stop? }`,
// after which the questions since the last check are asked again, unless it says to stop.

const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

interface Question { name: string; label: string; hint?: string; default?: string; optional?: boolean; pattern?: string; mismatch?: string }
export type Step =
  | { kind: 'note'; text: string }
  | ({ kind: 'ask' | 'secret' } & Question)
  | ({ kind: 'choice'; options: { value: string; label: string }[] } & Question)
  | ({ kind: 'confirm'; must?: boolean; refused?: string } & Question)
  | { kind: 'run'; argv: string[]; label: string; how?: string; types: boolean; env: Record<string, string>; proof?: string }
  | { kind: 'check'; name: string; says: string };

export interface KitSetup { title: string; about: string; module?: string; steps: Step[] }

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value : undefined);

/** A manifest's `setup`, read strictly: null when the kit has none, and what is wrong with one that cannot be shown. */
export function setupOf(manifest: Record<string, unknown>): KitSetup | null | { problem: string } {
  const raw = manifest.setup;
  if (raw === undefined) return null;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { problem: '`setup` is not an object' };
  const s = raw as Record<string, unknown>;
  if (!Array.isArray(s.steps) || s.steps.length === 0) return { problem: '`setup` has no steps' };
  const module = text(s.module);
  if (module !== undefined && (module.startsWith('/') || module.split('/').includes('..'))) return { problem: '`setup.module` is not a file inside the kit' };
  const steps: Step[] = [];
  const names = new Set<string>();
  for (const [i, item] of s.steps.entries()) {
    const where = `step ${i + 1} of \`setup\``;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return { problem: `${where} is not an object` };
    const o = item as Record<string, unknown>;
    const kinds = (['note', 'ask', 'secret', 'choice', 'confirm', 'run', 'check'] as const).filter((kind) => o[kind] !== undefined);
    if (kinds.length !== 1) return { problem: `${where} is to be one of note, ask, secret, choice, confirm, run, check` };
    const kind = kinds[0]!;
    if (kind === 'note') { const said = text(o.note); if (said === undefined) return { problem: `${where} says nothing` }; steps.push({ kind, text: said }); continue; }
    if (kind === 'check') {
      const name = text(o.check);
      if (name === undefined || !FIELD.test(name)) return { problem: `${where} names no check` };
      if (module === undefined) return { problem: `${where} is a check, and \`setup.module\` names no file that holds it` };
      steps.push({ kind, name, says: text(o.says) ?? 'Trying it' });
      continue;
    }
    if (kind === 'run') {
      if (!Array.isArray(o.run) || o.run.length === 0 || o.run.some((part) => typeof part !== 'string' || part === '')) return { problem: `${where} names no program` };
      const label = text(o.label);
      if (label === undefined) return { problem: `${where} has no label` };
      const env = typeof o.env === 'object' && o.env !== null && !Array.isArray(o.env) ? Object.fromEntries(Object.entries(o.env).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};
      const proof = text(o.proof);
      if (proof !== undefined && (proof.startsWith('/') || proof.split('/').includes('..'))) return { problem: `${where} names a proof outside the kit's own directory` };
      steps.push({ kind, argv: o.run as string[], label, ...(text(o.how) === undefined ? {} : { how: text(o.how)! }), types: o.types === true, env, ...(proof === undefined ? {} : { proof }) });
      continue;
    }
    const name = text(o[kind]);
    const label = text(o.label);
    if (name === undefined || !FIELD.test(name)) return { problem: `${where} gives its answer no name of letters, digits and _` };
    if (names.has(name)) return { problem: `${where} asks for ${name} a second time` };
    names.add(name);
    if (label === undefined) return { problem: `${where} has no label` };
    const pattern = text(o.pattern);
    if (pattern !== undefined) { try { new RegExp(pattern); } catch { return { problem: `${where} has a pattern that is no regular expression` }; } }
    const question: Question = {
      name, label, ...(text(o.hint) === undefined ? {} : { hint: text(o.hint)! }), ...(typeof o.default === 'string' ? { default: o.default } : {}),
      ...(o.optional === true ? { optional: true } : {}), ...(pattern === undefined ? {} : { pattern }), ...(text(o.mismatch) === undefined ? {} : { mismatch: text(o.mismatch)! }),
    };
    if (kind === 'choice') {
      const options = Array.isArray(o.options) ? o.options.flatMap((option) => {
        const v = option as { value?: unknown; label?: unknown } | null;
        return typeof v?.value === 'string' && typeof v.label === 'string' ? [{ value: v.value, label: v.label }] : [];
      }) : [];
      if (options.length < 2) return { problem: `${where} offers fewer than two options` };
      steps.push({ kind, ...question, options });
    } else if (kind === 'confirm') steps.push({ kind, ...question, ...(o.must === true ? { must: true } : {}), ...(text(o.refused) === undefined ? {} : { refused: text(o.refused)! }) });
    else steps.push({ kind, ...question });
  }
  return { title: text(s.title) ?? String(manifest.name ?? ''), about: text(s.about) ?? '', ...(module === undefined ? {} : { module }), steps };
}

/** Whether a path under the kit's profile proves a program's step worked: the file is there, or the directory holds something. */
function proven(profile: string, proof: string): boolean {
  const path = join(profile, proof);
  if (!proof.endsWith('/')) return existsSync(path);
  try { return readdirSync(path).length > 0; } catch { return false; }
}

/**
 * How a kit stands with its owner: `none` for one that asks nothing, `ready` when every question that must be
 * answered is and every program's step is proven, `needed` otherwise.
 */
export function setupStatus(setup: KitSetup | null, stored: Record<string, string>, profile: string | null): 'none' | 'ready' | 'needed' {
  if (setup === null) return 'none';
  for (const step of setup.steps) {
    if ((step.kind === 'ask' || step.kind === 'secret' || step.kind === 'choice' || step.kind === 'confirm') && step.optional !== true && stored[step.name] === undefined) return 'needed';
    if (step.kind === 'run' && step.proof !== undefined && (profile === null || !proven(profile, step.proof))) return 'needed';
  }
  return 'ready';
}

/** What a check of the kit's answers. */
export type Checked = { ok: true; values?: Record<string, string>; forget?: string[]; said?: string[]; left?: string[] } | { ok: false; why: string; stop?: boolean };
/**
 * What a check is given besides the answers: `show` puts something before the owner while the check goes on (a code to
 * type elsewhere, with the lines that say where), and `signal` ends when the owner leaves, so that what the check
 * started does not outlive the setup.
 */
export interface CheckContext { fetch: typeof fetch; show: (lines: string[], code?: string) => void; signal: AbortSignal }
export type Check = (values: Record<string, string>, o: CheckContext) => Promise<Checked> | Checked;

/** How the steps are shown and answered: as lines of text (`plainUi`), or on the screens of keeper/tui/kit-setup.ts. A question answers null when the owner is gone or stops. */
export interface SetupUi {
  begin: (kit: string, setup: KitSetup, status: 'ready' | 'needed') => void | Promise<void>;
  note: (text: string) => void | Promise<void>;
  /** `current`: what is kept now, for a question that is not a secret. */
  ask: (step: Extract<Step, { kind: 'ask' | 'secret' }>, current: string | undefined) => Promise<string | null>;
  choice: (step: Extract<Step, { kind: 'choice' }>, current: string | undefined) => Promise<string | null>;
  confirm: (step: Extract<Step, { kind: 'confirm' }>, current: boolean | undefined) => Promise<boolean | null>;
  /** The last answer cannot be used; the question comes again. */
  problem: (why: string) => void | Promise<void>;
  /** A check is running; what it returns ends it. */
  busy: <T>(says: string, work: Promise<T>) => Promise<T>;
  /** What a running check puts before the owner: lines to read and, apart from them, a few characters to type elsewhere. */
  showing: (lines: string[], code?: string) => void;
  /** A check said no: whether to answer again. */
  again: (why: string) => Promise<boolean | null>;
  /** A program of the kit's is about to take the terminal: whether to run it. `done`: its step is proven already. */
  runs: (step: Extract<Step, { kind: 'run' }>, done: boolean) => Promise<boolean | null>;
  /** Runs it at the owner's terminal; its exit status. */
  run: (argv: string[], env: Record<string, string | undefined>, types: boolean) => Promise<number>;
  /** It ended: what was written and what is left, or why nothing was. */
  end: (o: { written: boolean; said: string[]; left: string[] }) => void | Promise<void>;
}

export interface KitSetupOptions {
  root: string;
  kit: string;
  ui: SetupUi;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  /** Ends when the owner leaves: a check is handed it. */
  signal?: AbortSignal;
  /** Loads the kit's module of checks. */
  load?: (file: string) => Promise<unknown>;
}

export const kitsOf = (root: string): string => join(root, '.teneral', 'kits');

/** The whole of one kit's setup. Exit status: 0 when what was answered is in place or nothing was to change, 1 when it could not be done. */
export async function setupKit(o: KitSetupOptions): Promise<number> {
  const { ui, root, kit } = o;
  const kitsDir = kitsOf(root);
  const end = async (written: boolean, said: string[], left: string[] = [], status = written ? 0 : 1): Promise<number> => { await ui.end({ written, said, left }); return status; };
  if (readInstalled(kitsDir)[kit] === undefined) return end(false, [`The agent has no kit named ${kit}. It takes one with its \`kit\` tool; \`./one setup\` lists what it has.`]);
  let manifest: Record<string, unknown>;
  try { manifest = JSON.parse(readFileSync(join(kitsDir, kit, 'kit.json'), 'utf8')) as Record<string, unknown>; } catch { return end(false, [`The kit ${kit} has no manifest that can be read.`]); }
  const setup = setupOf(manifest);
  if (setup === null) return end(false, [`The kit ${kit} asks nothing of you: there is nothing to set up.`], [], 0);
  if ('problem' in setup) return end(false, [`The kit ${kit} cannot be set up: ${setup.problem}.`]);
  const auth = authDir(root);
  const profile = kitProfile(auth, kit);
  const stored = readKitSettings(auth, kit);
  await ui.begin(kit, setup, setupStatus(setup, stored, profile) === 'ready' ? 'ready' : 'needed');
  let checks: Record<string, Check> = {};
  if (setup.module !== undefined) {
    try {
      const module = await (o.load ?? ((file: string) => import(file)))(join(kitsDir, kit, setup.module)) as { checks?: unknown };
      if (typeof module?.checks === 'object' && module.checks !== null) checks = module.checks as Record<string, Check>;
    } catch (err) { return end(false, [`The kit's own part of its setup could not be loaded: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}.`]); }
  }
  const values: Record<string, string> = {};
  const said: string[] = [];
  const left: string[] = [];
  /** A note's or a question's words with what was answered or found so far in them: `{login}`. Never a secret the owner typed. */
  const typedSecrets = new Set(setup.steps.flatMap((step) => (step.kind === 'secret' ? [step.name] : [])));
  const worded = (label: string): string => label.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (whole, name: string) => (typedSecrets.has(name) ? whole : values[name] ?? stored[name] ?? whole));
  /** The first step asked again when a check says no: the one after the check before it. */
  let since = 0;
  for (let i = 0; i < setup.steps.length; i++) {
    const step = setup.steps[i]!;
    if (step.kind === 'note') { await ui.note(worded(step.text)); continue; }
    if (step.kind === 'ask' || step.kind === 'secret') {
      for (;;) {
        // What was answered in this run comes back as it was; what is kept from before, only when it is no secret.
        const answer = await ui.ask({ ...step, label: worded(step.label) }, step.kind === 'secret' ? undefined : values[step.name] ?? stored[step.name] ?? step.default);
        if (answer === null) return end(false, ['Left as it was: nothing was changed.'], [], 0);
        const typed = answer.trim();
        // Nothing typed keeps what is there: an answer of before, or the secret that is kept.
        const kept = typed !== '' ? typed : values[step.name] ?? stored[step.name] ?? step.default ?? '';
        if (kept === '') { if (step.optional === true) { delete values[step.name]; break; } await ui.problem('This one is needed.'); continue; }
        if (step.pattern !== undefined && !new RegExp(step.pattern).test(kept)) { await ui.problem(step.mismatch ?? 'That does not look right.'); continue; }
        values[step.name] = kept;
        break;
      }
      continue;
    }
    if (step.kind === 'choice') {
      const answer = await ui.choice(step, values[step.name] ?? stored[step.name] ?? step.default);
      if (answer === null) return end(false, ['Left as it was: nothing was changed.'], [], 0);
      values[step.name] = answer;
      continue;
    }
    if (step.kind === 'confirm') {
      const before = values[step.name] ?? stored[step.name] ?? step.default;
      const answer = await ui.confirm({ ...step, label: worded(step.label) }, before === undefined ? undefined : before === 'yes');
      if (answer === null) return end(false, ['Left as it was: nothing was changed.'], [], 0);
      // A question that only yes goes on from: with no, nothing is kept.
      if (!answer && step.must === true) return end(false, [worded(step.refused ?? 'Without that it is not set up.'), 'Nothing was changed.']);
      values[step.name] = answer ? 'yes' : 'no';
      continue;
    }
    if (step.kind === 'run') {
      const done = step.proof !== undefined && proven(profile, step.proof);
      const go = await ui.runs(step, done);
      if (go === null) return end(false, ['Left as it was: nothing was changed.'], [], 0);
      if (!go) { if (!done) left.push(`${step.label}: left for later. \`./one setup ${kit}\` does it.`); continue; }
      const found = kitPrograms(kitsDir);
      const program = found.bins.map((dir) => join(dir, step.argv[0]!)).find((file) => existsSync(file));
      if (program === undefined) return end(false, [`The kit ${kit} names the program ${step.argv[0]} and does not bring it.`]);
      mkdirSync(profile, { recursive: true, mode: 0o700 });
      const fill = (word: string): string => word.replaceAll('{profile}', profile).replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (whole, name: string) => values[name] ?? stored[name] ?? whole);
      const env = { ...(o.env ?? process.env), ...found.vars, ...Object.fromEntries(Object.entries(step.env).map(([name, value]) => [name, fill(value)])) };
      const status = await ui.run([program, ...step.argv.slice(1).map(fill)], env, step.types);
      if (status !== 0 || (step.proof !== undefined && !proven(profile, step.proof))) return end(false, [`${step.label}: it did not work (the program ended with status ${status}). Nothing else was changed; \`./one setup ${kit}\` tries again.`]);
      said.push(`${step.label}: done.`);
      continue;
    }
    if (step.kind !== 'check') continue;
    const check = checks[step.name];
    if (typeof check !== 'function') return end(false, [`The kit ${kit} names a check, ${step.name}, that its own part of the setup does not hold.`]);
    let result: Checked;
    try { result = await ui.busy(step.says, Promise.resolve(check({ ...stored, ...values }, { fetch: o.fetch ?? fetch, show: (lines, code) => ui.showing(lines, code), signal: o.signal ?? new AbortController().signal }))); }
    catch (err) { result = { ok: false, why: (err instanceof Error ? err.message : String(err)).slice(0, 300) }; }
    if (result.ok) {
      Object.assign(values, result.values ?? {});
      // What was asked only to get there (a one-time code, an address pasted back) is not kept.
      for (const name of result.forget ?? []) delete values[name];
      said.push(...(result.said ?? []));
      left.push(...(result.left ?? []));
      since = i + 1;
      continue;
    }
    if (result.stop === true) return end(false, [result.why, 'Nothing was changed.']);
    const retry = await ui.again(result.why);
    if (retry !== true) return end(false, ['Nothing was changed.'], [], retry === null ? 0 : 1);
    i = since - 1;
  }
  // Only what this setup asks is kept: an answer to a question the kit no longer asks goes.
  writeKitSettings(auth, kit, values);
  kitsTouched(kitsDir);
  return end(true, [...said, 'A running agent takes it up before its next turn; no restart is needed.'], left);
}

/** The steps as lines of text. */
export function plainUi(io: { say: (text: string) => void; ask: (question: string, o?: { hidden?: boolean }) => Promise<string | null> }, run: SetupUi['run']): SetupUi {
  return {
    begin: (kit, setup, status) => {
      io.say(`\n${setup.title}${setup.about === '' ? '' : `. ${setup.about}`}`);
      if (status === 'ready') io.say(`It is set up already: what you answer here replaces that. Enter keeps what is there.`);
      io.say('');
    },
    note: (said) => { io.say(said); },
    ask: async (step, current) => {
      const shown = step.kind === 'secret' ? ' (not shown as you type)' : current === undefined ? '' : ` [${current}]`;
      return io.ask(`${step.label}${step.hint === undefined ? '' : ` (${step.hint})`}${shown}: `, step.kind === 'secret' ? { hidden: true } : undefined);
    },
    choice: async (step, current) => {
      io.say(step.label);
      step.options.forEach((option, n) => io.say(`  ${n + 1}  ${option.label}${option.value === current ? '   (now)' : ''}`));
      for (;;) {
        const answer = await io.ask(`Which one? 1 to ${step.options.length}${current === undefined ? '' : ', or Enter to keep'}: `);
        if (answer === null) return null;
        const typed = answer.trim().toLowerCase();
        if (typed === '' && current !== undefined) return current;
        const found = step.options[Number(typed) - 1] ?? step.options.find((option) => option.value.toLowerCase() === typed);
        if (found !== undefined) return found.value;
        io.say(`Type a number from 1 to ${step.options.length}.`);
      }
    },
    confirm: async (step, current) => {
      const answer = await io.ask(`${step.label} ${current === true ? '[Y/n]' : current === false ? '[y/N]' : '[y/n]'} `);
      if (answer === null) return null;
      const typed = answer.trim().toLowerCase();
      return typed === '' ? current ?? false : typed.startsWith('y');
    },
    problem: (why) => { io.say(why); },
    busy: async (says, work) => { io.say(`${says}...`); return work; },
    showing: (lines, code) => { for (const line of lines) io.say(line); if (code !== undefined) io.say(`\n    ${code}\n`); },
    again: async (why) => {
      io.say(`It did not work: ${why}`);
      const answer = await io.ask('Try again? Enter for yes, n to leave: ');
      return answer === null ? null : !answer.trim().toLowerCase().startsWith('n');
    },
    runs: async (step, done) => {
      const answer = await io.ask(done ? `${step.label}: done before. Do it again? [y/N] ` : `${step.label}: do it now? [Y/n] `);
      if (answer === null) return null;
      const yes = answer.trim() === '' ? !done : /^y/i.test(answer.trim());
      if (yes && step.how !== undefined) io.say(step.how);
      return yes;
    },
    run,
    end: ({ said, left }) => {
      io.say('');
      for (const line of said) io.say(line);
      if (left.length > 0) { io.say('\nWhat is left, and is done elsewhere:'); for (const line of left) io.say(`  - ${line}`); }
    },
  };
}

/** What every agent of this species has, as the checkout this setup runs from pins it. */
export function primalHere(): Primal | null {
  try { return primalOf(readFileSync(join(import.meta.dir, '..', 'species', 'primal.json'), 'utf8')); } catch { return null; }
}

/** Takes a kit for this install, as the agent's own `kit` tool would; returns what was said of it. Throws when it could not be taken. */
export const takeKit = (root: string, kit: string): Promise<string> => {
  const repository = kitsRepository(root);
  return kitTool(kitsOf(root), { ...(repository === undefined ? {} : { repository }), primal: primalHere() }).run({ action: 'take', name: kit }, {} as ToolContext);
};

/**
 * Where this install's kits come from when not from the species' own place: what the agent's body is told by
 * `TENERAL_KITS_REPOSITORY`. The setup is not given the owner's .env as the body is (./one), so it reads the
 * line there itself: a kit taken at the terminal comes from where the agent would have taken it.
 */
export function kitsRepository(root: string, env: Record<string, string | undefined> = process.env): string | undefined {
  if (env.TENERAL_KITS_REPOSITORY) return env.TENERAL_KITS_REPOSITORY;
  let text: string;
  try { text = readFileSync(join(root, '.env'), 'utf8'); } catch { return undefined; }
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?TENERAL_KITS_REPOSITORY\s*=(.*)$/.exec(line);
    const value = m?.[1]!.trim().replace(/^(['"])(.*)\1$/, '$2');
    if (value) return value;
  }
  return undefined;
}

/** A kit's program at the owner's terminal: it writes there itself. */
export const runAtTerminal: SetupUi['run'] = async (argv, env, types) => Bun.spawn(argv, { env, stdin: types ? 'inherit' : 'ignore', stdout: 'inherit', stderr: 'inherit' }).exited;

/** Whether a kit that is here was written for the body of this checkout: one written for another is not loaded. */
export function fitsBody(root: string, kit: string): boolean {
  try { return (JSON.parse(readFileSync(join(kitsOf(root), kit, 'kit.json'), 'utf8')) as { api?: unknown }).api === KIT_API; } catch { return false; }
}

/** Whether the kit is here and loads, after offering to take one that is not here, or again one written for an earlier body. */
export async function ensureKit(o: { root: string; kit: string; io: Parameters<typeof plainUi>[0]; take?: typeof takeKit }): Promise<boolean> {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(o.kit)) { o.io.say(`${o.kit} is not the name of a kit.`); return false; }
  const here = readInstalled(kitsOf(o.root))[o.kit] !== undefined;
  const stale = here && !fitsBody(o.root, o.kit);
  if (here && !stale) return true;
  const answer = await o.io.ask(stale
    ? `The kit \`${o.kit}\` is here as it was written for an earlier body, and this one does not load it. Take it again as it is published now? What you set up for it stays. [Y/n] `
    : `Your agent has not taken the kit \`${o.kit}\`. It takes kits itself when its work needs them; this downloads it now. Take it? [Y/n] `);
  if (answer === null || !(answer.trim() === '' || /^y/i.test(answer.trim()))) { o.io.say('Left as it was.'); return false; }
  try { o.io.say(await (o.take ?? takeKit)(o.root, o.kit)); } catch (err) { o.io.say(`The kit was not taken: ${err instanceof Error ? err.message : String(err)}`); return false; }
  return readInstalled(kitsOf(o.root))[o.kit] !== undefined && fitsBody(o.root, o.kit);
}

/**
 * `./one setup <kit>` and `./one setup kits`, as lines of text. A kit that is not here is offered to be taken:
 * the agent takes kits itself when its work needs them, and the owner who came to set one up wants it now.
 */
export async function setupKitsPlain(o: { root: string; kit?: string; io: Parameters<typeof plainUi>[0]; take?: typeof takeKit; fetch?: typeof fetch; run?: SetupUi['run'] }): Promise<number> {
  const { io } = o;
  const ui = plainUi(io, o.run ?? runAtTerminal);
  const one = async (kit: string): Promise<number> => {
    const here = await ensureKit({ root: o.root, kit, io, ...(o.take === undefined ? {} : { take: o.take }) });
    return here ? setupKit({ root: o.root, kit, ui, ...(o.fetch === undefined ? {} : { fetch: o.fetch }) }) : 1;
  };
  if (o.kit !== undefined) return one(o.kit);
  for (;;) {
    const kits = Object.keys(readInstalled(kitsOf(o.root))).sort();
    const auth = authDir(o.root);
    io.say(kits.length === 0 ? '\nYour agent has taken no kit yet.' : '\nYour agent\'s kits:');
    for (const kit of kits) {
      let setup: ReturnType<typeof setupOf> = null;
      try { setup = setupOf(JSON.parse(readFileSync(join(kitsOf(o.root), kit, 'kit.json'), 'utf8')) as Record<string, unknown>); } catch { /* shown as asking nothing */ }
      const status = setup !== null && 'problem' in setup ? 'cannot be set up' : !fitsBody(o.root, kit) ? 'written for an earlier body: name it here to take it again' : { none: 'asks nothing', ready: 'set up', needed: 'needs you' }[setupStatus(setup, readKitSettings(auth, kit), kitProfile(auth, kit))];
      io.say(`  ${kit.padEnd(12)} ${status}`);
    }
    const answer = await io.ask('Which one to set up? Its name, or the name of a kit to take; Enter leaves: ');
    if (answer === null || answer.trim() === '') return 0;
    await one(answer.trim());
  }
}
